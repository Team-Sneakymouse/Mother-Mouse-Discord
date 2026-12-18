import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";

import { commandIdFor, createStreamControlClient, type StreamBar, type StreamControlClient, type StreamControlConfig } from "../src/StreamControl.ts";

/**
 * The bot's Control API client against the real psql-hooks Control API v1 (createStreamControl) on a disposable
 * PostgreSQL 16 cluster, all on 127.0.0.1 with made-up tokens. Nothing is read from DATABASE_URL or PG*.
 *
 * Runs only when both are set:
 *   STREAM_E2E_PG_BIN  a folder with initdb, pg_ctl and postgres (PostgreSQL 16)
 *   STREAM_E2E_HOOKS   a psql-hooks checkout with node_modules and harness/control-server.ts, which serves its
 *                      Control API v1 under /internal/stream/v1 on loopback from HARNESS_* variables (last run
 *                      against 0188f39: createApp with only STREAM_CONTROL on)
 */
const bin = process.env.STREAM_E2E_PG_BIN;
const hooks = process.env.STREAM_E2E_HOOKS;

const DISCORD_BARS = "synthetic-discord-bars-0123456789abcd";
const DISCORD_TIMERS = "synthetic-discord-timers-0123456789ab";
const CONTROLLER = "synthetic-controller-token-0123456789";
const RAWB_ONLY = "synthetic-rawb-only-token-0123456789ab";
const credentials = [
	// The bot's two credentials: one reads the bar, the other reads and moves the timer.
	{ name: "discord-bars", token: DISCORD_BARS, channels: ["msdvil"], operations: ["bars:read"] },
	{ name: "discord-timers", token: DISCORD_TIMERS, channels: ["msdvil"], operations: ["timers:read", "timers:write"] },
	{ name: "controller", token: CONTROLLER, channels: ["msdvil", "rawb"], operations: ["bars:read", "bars:write"] },
	{ name: "rawb-only", token: RAWB_ONLY, channels: ["rawb"], operations: ["bars:read", "timers:read", "timers:write"] },
];

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG|^DATABASE_URL$/i.test(key)));
const freePort = async () => {
	const server = net.createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	await new Promise((resolve) => server.close(resolve));
	return port;
};
const until = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!bin || !hooks)("the Control API client against psql-hooks on PostgreSQL 16", () => {
	let folder = "";
	let data = "";
	let pgPort = 0;
	let hooksPort = 0;
	let admin: SQL;
	let harness: ChildProcess | null = null;
	const adminPassword = randomBytes(24).toString("hex");
	const runtimePassword = randomBytes(24).toString("hex");
	const clients: StreamControlClient[] = [];
	const servers: http.Server[] = [];

	function tool(name: string, args: string[]): Promise<void> {
		const file = join(bin!, process.platform === "win32" ? `${name}.exe` : name);
		return new Promise((resolve, reject) => {
			const child = spawn(file, args, { env: cleanEnv(), stdio: "ignore", windowsHide: true });
			child.on("error", reject);
			child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} ${args[0]} exited with ${code}`))));
		});
	}

	async function startHarness() {
		const child = spawn("node", [join(hooks!, "node_modules", "tsx", "dist", "cli.mjs"), "harness/control-server.ts"], {
			cwd: hooks,
			env: {
				...cleanEnv(),
				HARNESS_PG_PORT: String(pgPort),
				HARNESS_PG_USER: "stream_runtime",
				HARNESS_PG_PASSWORD: runtimePassword,
				HARNESS_PORT: String(hooksPort),
				HARNESS_CREDENTIALS: JSON.stringify(credentials),
				HARNESS_POLL_MS: "50",
				HARNESS_HEARTBEAT_MS: "300",
				HARNESS_MAX_STREAM_MS: "1500",
			},
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let errors = "";
		child.stderr!.on("data", (chunk) => (errors += chunk));
		await new Promise<void>((resolve, reject) => {
			child.stdout!.on("data", (chunk) => String(chunk).includes("ready") && resolve());
			child.on("exit", (code) => reject(new Error(`harness exited with ${code}: ${errors}`)));
		});
		harness = child;
	}
	async function stopHarness() {
		const child = harness;
		harness = null;
		if (!child || child.exitCode !== null) return;
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill();
		await exited;
	}

	const config = (over: Partial<StreamControlConfig> = {}, port = hooksPort): StreamControlConfig => ({
		baseUrl: new URL(`http://127.0.0.1:${port}/internal/stream/v1/`),
		barToken: DISCORD_BARS,
		timerToken: DISCORD_TIMERS,
		barChannel: "msdvil",
		timerId: null,
		...over,
	});
	const client = (over: Partial<StreamControlConfig> = {}, port = hooksPort) => {
		const made = createStreamControlClient(config(over, port), { limits: { retryBaseMs: 50, maxReconnectMs: 300, idleTimeoutMs: 2000 } });
		clients.push(made);
		return made;
	};
	const barCommand = async (channel: string, body: unknown) => {
		const response = await fetch(`http://127.0.0.1:${hooksPort}/internal/stream/v1/bars/${channel}/commands/${randomUUID()}`, {
			method: "PUT",
			headers: { Authorization: `Bearer ${CONTROLLER}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.status).toBe(200);
		return ((await response.json()) as { bar: StreamBar }).bar;
	};
	const timerRow = async (channel = "msdvil") =>
		(
			await admin.unsafe(
				`SELECT timer_id::text AS id, goal_at, max_goal_at, version::int AS version FROM stream.timers WHERE channel = $1 ORDER BY timer_id LIMIT 1`,
				[channel],
			)
		)[0] as { id: string; goal_at: Date; max_goal_at: Date; version: number };

	beforeAll(async () => {
		folder = mkdtempSync(join(tmpdir(), "mmd-stream-control-"));
		data = join(folder, "data");
		pgPort = await freePort();
		hooksPort = await freePort();
		writeFileSync(join(folder, "pw"), adminPassword);
		await tool("initdb", ["-D", data, "-U", "stream_admin", `--pwfile=${join(folder, "pw")}`, "-A", "scram-sha-256", "-E", "UTF8", "--locale=C"]);
		await tool("pg_ctl", ["start", "-D", data, "-w", "-t", "60", "-l", join(folder, "server.log"), "-o", `-p ${pgPort} -h 127.0.0.1`]);
		admin = new SQL({ hostname: "127.0.0.1", port: pgPort, username: "stream_admin", password: adminPassword, database: "postgres", max: 1 });

		const sql = (name: string) => readFileSync(join(hooks!, "sql", `${name}.sql`), "utf8");
		await admin.unsafe(sql("stream-receipts"));
		await admin.unsafe(sql("stream-state"));
		await admin.unsafe(`CREATE ROLE stream_runtime LOGIN PASSWORD '${runtimePassword}'`);
		await admin.unsafe(sql("stream-receipts-grants"));
		await admin.unsafe(sql("stream-state-grants"));
		await admin.unsafe(`
			INSERT INTO stream.channels (channel, live_since) VALUES ('msdvil', now()), ('rawb', now());
			INSERT INTO stream.bars (channel, enabled, kinds, style, label, amount_cents, goal_cents) VALUES
				('msdvil', true, '{dono}', 'bar', 'Road to the goal', 0, 10000), ('rawb', true, '{bits}', 'bar', 'Rawb', 0, 5000);
			INSERT INTO stream.timers (channel, kinds, display, behavior, goal_at, max_goal_at) VALUES
				('msdvil', '{dono}', 'left', 'stop', now() + interval '1 hour', now() + interval '80 minutes'),
				('rawb', '{bits}', 'left', 'stop', now() + interval '1 hour', NULL);`);
		await startHarness();
	}, 180_000);

	afterAll(async () => {
		for (const made of clients) made.close();
		for (const server of servers) server.closeAllConnections?.(), server.close();
		await stopHarness().catch(() => {});
		await admin?.close().catch(() => {});
		if (data) await tool("pg_ctl", ["stop", "-D", data, "-m", "fast", "-w", "-t", "60"]).catch(() => {});
		if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
	}, 120_000);

	test("follows the bar through changes, stream ends and a server restart, never repeating or going back", async () => {
		const seen: StreamBar[] = [];
		const logs: string[] = [];
		client().followBar({ onBar: (bar) => seen.push(bar), log: (message) => logs.push(message) });
		await until(() => seen.length === 1);
		expect(seen[0]).toEqual({ channel: "msdvil", enabled: true, text: "Road to the goal", amount: 0, goal: 10000, version: 1 });

		// Changes in quick succession, and one to a bar this token may not read.
		let last = seen[0]!;
		for (let index = 1; index <= 5; index++) last = await barCommand("msdvil", { type: "set_amount", amount: index * 100, expectedVersion: last.version });
		await barCommand("rawb", { type: "edit", fields: { text: "Not ours" } });
		await until(() => seen.at(-1)!.version === last.version);
		expect(seen.at(-1)).toEqual(last);

		// The server ends each stream after 1.5 s; the snapshot after reconnecting repeats nothing.
		const before = seen.length;
		await wait(3500);
		expect(seen.length).toBe(before);

		// The service goes away; the bar changes meanwhile; the follower comes back with the current state.
		await stopHarness();
		await admin.unsafe(`UPDATE stream.bars SET label = 'Changed while away', version = version + 1 WHERE channel = 'msdvil'`);
		await wait(500);
		await startHarness();
		await until(() => seen.at(-1)!.text === "Changed while away");

		const versions = seen.map((bar) => bar.version);
		expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b));
		expect(seen.every((bar) => bar.channel === "msdvil")).toBe(true);
		expect(logs.some((message) => message.includes("unreachable") || message.includes("dropped"))).toBe(true);
	}, 60_000);

	test("moves the timer as the buttons did, once per click however often the command is sent", async () => {
		const discord = client();
		const start = await timerRow();
		const click = commandIdFor("timer", `${Date.now()}1`);
		const first = await discord.adjustTimer("msdvil", 600, click);
		expect(first.kind).toBe("adjusted");
		const again = await discord.adjustTimer("msdvil", 600, click);
		// Sent again under its id, the command changes nothing and gets the same answer.
		expect(again.kind === "adjusted" && again.after).toEqual(first.kind === "adjusted" && first.after);
		const moved = await timerRow();
		expect(moved.goal_at.getTime() - start.goal_at.getTime()).toBe(600_000);
		expect(moved.version).toBe(start.version + 1);
		expect((await admin.unsafe(`SELECT count(*)::int AS n FROM stream.adjustments WHERE command_id = $1`, [click]))[0].n).toBe(1);

		// Past the maximum stops at the maximum; before now stops at now.
		const capped = await discord.adjustTimer("msdvil", 30 * 60, commandIdFor("timer", `${Date.now()}2`));
		expect(capped.kind === "adjusted" && Date.parse(capped.after.goalAt)).toBe(moved.max_goal_at.getTime());
		const floored = await discord.adjustTimer("msdvil", -24 * 3600, commandIdFor("timer", `${Date.now()}3`));
		expect(floored.kind === "adjusted" && Math.abs(Date.parse(floored.after.goalAt) - Date.now()) < 10_000).toBe(true);
	}, 30_000);

	test("an answer lost after the command was applied is retried under the same id and applied once", async () => {
		// A proxy that forwards the first command but drops its answer, as a broken connection would.
		let commands = 0;
		const proxy = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const upstream = await fetch(`http://127.0.0.1:${hooksPort}${req.url}`, {
				method: req.method,
				headers: { Authorization: req.headers.authorization ?? "", "Content-Type": "application/json" },
				...(chunks.length > 0 && { body: Buffer.concat(chunks) }),
			});
			const body = await upstream.text();
			if (req.method === "PUT" && ++commands === 1) return req.socket.destroy();
			res.writeHead(upstream.status, { "Content-Type": "application/json" });
			res.end(body);
		});
		servers.push(proxy);
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		const proxied = client({}, (proxy.address() as net.AddressInfo).port);

		const start = await timerRow();
		const click = commandIdFor("timer", `${Date.now()}4`);
		const result = await proxied.adjustTimer("msdvil", -60, click);
		expect(result.kind).toBe("adjusted");
		expect(commands).toBe(2);
		const after = await timerRow();
		expect(after.version).toBe(start.version + 1);
		expect((await admin.unsafe(`SELECT count(*)::int AS n FROM stream.adjustments WHERE command_id = $1`, [click]))[0].n).toBe(1);
	}, 30_000);

	test("the server's scopes hold, and several timers are not guessed between", async () => {
		expect(await client({ timerToken: RAWB_ONLY }).adjustTimer("msdvil", 60, commandIdFor("timer", `${Date.now()}5`))).toEqual({ kind: "no_timer" });
		const wrong = await client({ timerToken: "synthetic-unknown-token-0123456789abcd" }).adjustTimer("msdvil", 60, commandIdFor("timer", `${Date.now()}6`));
		expect(wrong).toEqual({ kind: "failed", detail: "timers answered 401" });
		const unscoped = await client({ timerToken: CONTROLLER }).adjustTimer("msdvil", 60, commandIdFor("timer", `${Date.now()}7`));
		expect(unscoped).toEqual({ kind: "failed", detail: "timers answered 403" });
		// The bar's credential cannot touch timers.
		const barCredential = await client({ timerToken: DISCORD_BARS }).adjustTimer("msdvil", 60, commandIdFor("timer", `${Date.now()}11`));
		expect(barCredential).toEqual({ kind: "failed", detail: "timers answered 403" });

		const rawbTimer = await timerRow("rawb");
		const pinnedElsewhere = await client({ timerId: rawbTimer.id }).adjustTimer("msdvil", 60, commandIdFor("timer", `${Date.now()}8`));
		expect(pinnedElsewhere).toEqual({ kind: "no_timer" });

		await admin.unsafe(
			`INSERT INTO stream.timers (channel, kinds, display, behavior, goal_at) VALUES ('msdvil', '{dono}', 'right', 'stop', now() + interval '1 hour')`,
		);
		const ids = (await admin.unsafe(`SELECT timer_id::text AS id FROM stream.timers WHERE channel = 'msdvil' ORDER BY timer_id`)).map(
			(row: { id: string }) => row.id,
		);
		expect(await client().adjustTimer("msdvil", 60, commandIdFor("timer", `${Date.now()}9`))).toEqual({ kind: "ambiguous", timerIds: ids });
		const pinned = await client({ timerId: ids[1] }).adjustTimer("msdvil", 60, commandIdFor("timer", `${Date.now()}10`));
		expect(pinned.kind === "adjusted" && pinned.after.timerId).toBe(ids[1]);

		// A bar stream for an unknown token, or for the timer credential, is refused and not retried in a loop.
		const logs: string[] = [];
		client({ barToken: CONTROLLER.replace("controller", "nobody-xx") }).followBar({ onBar: () => {}, log: (message) => logs.push(message) });
		await until(() => logs.length > 0);
		expect(logs[0]).toContain("401");
		const timerLogs: string[] = [];
		client({ barToken: DISCORD_TIMERS }).followBar({ onBar: () => {}, log: (message) => timerLogs.push(message) });
		await until(() => timerLogs.length > 0);
		expect(timerLogs[0]).toContain("403");
	}, 30_000);
});
