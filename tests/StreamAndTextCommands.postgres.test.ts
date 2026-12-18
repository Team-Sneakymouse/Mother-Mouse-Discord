import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";

import DonationBarPosting from "../src/DonationBarPosting.ts";
import { type StreamBar, type StreamControlClient, streamControlFromEnv } from "../src/StreamControl.ts";
import StreamManager from "../src/StreamManager.ts";
import TextCommands from "../src/TextCommands.ts";
import { type PostgresTextCommands, postgresTextCommandsFromEnv } from "../src/utils/TextCommandsPostgres.ts";

/**
 * The bot's two PostgreSQL opt-ins, each alone and both together: STREAM_CONTROL_* (donation bar and /timer
 * through the psql-hooks Control API) and TEXT_COMMANDS_DATABASE_URL (the shared text commands). They are wired as
 * src/bot.ts wires them, on a fake Discord client and a fake PocketBase that record what is asked of them.
 *
 * One disposable PostgreSQL 16 cluster on 127.0.0.1 holds the psql-hooks stream schema and the drafted
 * chat_commands schema, each read by its own role. psql-hooks runs as its createApp with STREAM_CONTROL on
 * (harness/control-server.ts), behind a loopback proxy that records each request and can lose answers.
 * Made-up tokens and passwords only; nothing reads DATABASE_URL or PG*.
 *
 * Runs only when all are set:
 *   STREAM_E2E_PG_BIN           a folder with initdb, pg_ctl and postgres (PostgreSQL 16)
 *   STREAM_E2E_HOOKS            a psql-hooks checkout with node_modules and harness/control-server.ts
 *   CHAT_COMMANDS_TEST_SQL_DIR  a folder with chat-commands.sql and chat-commands-grants.sql
 */
const bin = process.env.STREAM_E2E_PG_BIN;
const hooks = process.env.STREAM_E2E_HOOKS;
const sqlDir = process.env.CHAT_COMMANDS_TEST_SQL_DIR;

const BAR_TOKEN = "synthetic-discord-bars-0123456789abcd";
const TIMER_TOKEN = "synthetic-discord-timers-0123456789ab";
const CONTROLLER = "synthetic-controller-token-0123456789";
const credentials = [
	{ name: "discord-bars", token: BAR_TOKEN, channels: ["msdvil"], operations: ["bars:read"] },
	{ name: "discord-timers", token: TIMER_TOKEN, channels: ["msdvil"], operations: ["timers:read", "timers:write"] },
	{ name: "controller", token: CONTROLLER, channels: ["msdvil"], operations: ["bars:read", "bars:write"] },
];

const BOT = "800000000000000001";
const GUILD_A = "391355330241757205";
const GUILD_B = "787222656926744586";

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG|^DATABASE_URL$/i.test(key)));
const freePort = async () => {
	const server = net.createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	await new Promise((resolve) => server.close(resolve));
	return port;
};
const until = async (check: () => boolean | Promise<boolean>, ms = 20_000) => {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Collection<K, V> extends Map<K, V> {
	first() {
		return this.values().next().value;
	}
}

/** A Discord client with one text channel for the bar; messages and button clicks are handed to the listeners. */
function fakeDiscord() {
	const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
	const messages = new Collection<string, unknown>();
	const posts: { kind: "send" | "edit"; nonce?: string }[] = [];
	const replies: { guildId: string; content: string }[] = [];
	const state = { ready: false, failSends: 0 };
	const channel = {
		isDMBased: () => false,
		isTextBased: () => true,
		messages: { fetch: async () => new Collection(messages) },
		async send(options: { files: { name: string }[]; nonce?: string }) {
			if (state.failSends > 0) {
				state.failSends--;
				throw new Error("synthetic Discord outage");
			}
			const id = String(messages.size + 1);
			const message = {
				id,
				author: { id: BOT },
				content: "",
				embeds: [],
				createdTimestamp: Date.now(),
				attachments: new Collection([["1", { contentType: "image/webp", name: options.files[0]!.name }]]),
				edit: async () => void posts.push({ kind: "edit" }),
			};
			messages.set(id, message);
			posts.push({ kind: "send", nonce: options.nonce });
			return message;
		},
	};
	Object.assign(client, {
		isReady: () => state.ready,
		user: { id: BOT },
		channels: { cache: { get: () => channel }, fetch: async () => channel },
	});
	const deliver = async (event: string, payload: unknown) => {
		for (const listener of client.listeners(event)) await listener(payload);
	};
	let clicks = 0;
	return {
		client,
		state,
		posts,
		replies,
		ready() {
			state.ready = true;
			client.emit("clientReady");
		},
		say(guildId: string, content: string) {
			return deliver("messageCreate", {
				guild: { id: guildId },
				content,
				author: { displayName: "Member" },
				channel: { id: "900000000000000001" },
				reply: (options: { content: string }) => replies.push({ guildId, content: options.content }),
			});
		},
		/** Clicks the "+ 10 mins" button as an administrator; resolves with the bot's reply. */
		async click() {
			let reply = "";
			await deliver("interactionCreate", {
				id: `${Date.now()}${++clicks}`,
				customId: "stream_timer_add_10",
				isChatInputCommand: () => false,
				isButton: () => true,
				memberPermissions: { has: () => true },
				deferReply: async () => {},
				editReply: async (content: string) => {
					reply = content;
				},
				reply: async () => {},
			});
			return reply;
		},
	};
}

/** A PocketBase that answers every collection the three modules use, and records each call. */
function fakePocketBase() {
	const calls: string[] = [];
	const timerGoal = new Date(Date.now() + 3600_000).toISOString();
	return {
		calls,
		collection(name: string) {
			return {
				async getFirstListItem(filter: string) {
					calls.push(`${name}.getFirstListItem`);
					if (name === "overlay_timers") return { id: "synthtimer00001", goal: timerGoal, maxGoal: new Date(Date.now() + 7200_000).toISOString() };
					const match = /^discord_server~"([^"]*)"&&command="([^"]*)"$/.exec(filter);
					if (name === "commands" && match?.[1] === GUILD_A && match[2] === "!discord") return { response: "pocketbase: hi ${user}" };
					throw Object.assign(new Error("not found"), { status: 404 });
				},
				async getOne() {
					calls.push(`${name}.getOne`);
					return { id: "synthbar0000001", amount: 100, goal: 1000, text: "PocketBase bar", enabled: true, channel: "msdvil", types: [] };
				},
				async subscribe() {
					calls.push(`${name}.subscribe`);
				},
				async update() {
					calls.push(`${name}.update`);
				},
			};
		},
	};
}

describe.skipIf(!bin || !hooks || !sqlDir)("the stream control and text command opt-ins on PostgreSQL 16 and psql-hooks createApp", () => {
	let folder = "";
	let data = "";
	let pgPort = 0;
	let hooksPort = 0;
	let admin: SQL;
	let harness: ChildProcess | null = null;
	let proxy: http.Server;
	let proxyPort = 0;
	const adminPassword = randomBytes(24).toString("hex");
	const runtimePassword = randomBytes(24).toString("hex");
	const readerPassword = randomBytes(24).toString("hex");
	/** Each request through the proxy: what it asked, with which token, and the status the bot saw. */
	const seen: { method: string; path: string; token: string; status: number }[] = [];
	/** Statuses to answer the next PUTs with, after forwarding them: a gateway that lost the answer. */
	const lostAnswers: number[] = [];
	let opened: { control?: StreamControlClient; texts?: PostgresTextCommands }[] = [];

	const dbUrl = (user: string, password: string) => `postgres://${user}:${password}@127.0.0.1:${pgPort}/postgres`;
	const STREAM_ENV = () => ({
		STREAM_CONTROL_URL: `http://127.0.0.1:${proxyPort}/internal/stream/v1`,
		STREAM_CONTROL_BAR_TOKEN: BAR_TOKEN,
		STREAM_CONTROL_TIMER_TOKEN: TIMER_TOKEN,
		STREAM_CONTROL_BAR_CHANNEL: "msdvil",
	});
	const TEXT_ENV = () => ({ TEXT_COMMANDS_DATABASE_URL: dbUrl("discord_commands_reader", readerPassword) });

	/** The three modules on fakes, opted in as src/bot.ts does it for `env`. */
	function bot(env: Record<string, string>) {
		const discord = fakeDiscord();
		const pocketbase = fakePocketBase();
		const texts = postgresTextCommandsFromEnv(env);
		TextCommands(discord.client as any, pocketbase as any, texts?.lookup);
		const control = streamControlFromEnv(env);
		DonationBarPosting(discord.client as any, pocketbase as any, control);
		StreamManager(discord.client as any, pocketbase as any, control);
		opened.push({ control, texts });
		return { ...discord, pocketbase, control, texts };
	}

	function tool(name: string, args: string[]): Promise<void> {
		const file = join(bin!, process.platform === "win32" ? `${name}.exe` : name);
		return new Promise((resolve, reject) => {
			const child = spawn(file, args, { env: cleanEnv(), stdio: "ignore", windowsHide: true });
			child.on("error", reject);
			child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} ${args[0]} exited with ${code}`))));
		});
	}
	const timer = async () =>
		(await admin.unsafe(`SELECT timer_id::text AS id, goal_at, version::int AS version FROM stream.timers WHERE channel = 'msdvil'`))[0] as {
			id: string;
			goal_at: Date;
			version: number;
		};
	const adjustments = async (commandId: string) =>
		(await admin.unsafe(`SELECT count(*)::int AS n FROM stream.adjustments WHERE command_id = $1`, [commandId]))[0].n as number;
	const barCommand = async (body: unknown) => {
		const response = await fetch(`http://127.0.0.1:${hooksPort}/internal/stream/v1/bars/msdvil/commands/${randomUUID()}`, {
			method: "PUT",
			headers: { Authorization: `Bearer ${CONTROLLER}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.status).toBe(200);
		return ((await response.json()) as { bar: StreamBar }).bar;
	};
	const currentBar = async () => (await admin.unsafe(`SELECT version::int AS version FROM stream.bars WHERE channel = 'msdvil'`))[0].version as number;

	beforeAll(async () => {
		folder = mkdtempSync(join(tmpdir(), "mmd-opt-ins-"));
		data = join(folder, "data");
		pgPort = await freePort();
		hooksPort = await freePort();
		writeFileSync(join(folder, "pw"), adminPassword);
		await tool("initdb", ["-D", data, "-U", "cluster_admin", `--pwfile=${join(folder, "pw")}`, "-A", "scram-sha-256", "-E", "UTF8", "--locale=C"]);
		await tool("pg_ctl", ["start", "-D", data, "-w", "-t", "60", "-l", join(folder, "server.log"), "-o", `-p ${pgPort} -h 127.0.0.1`]);
		admin = new SQL({ url: dbUrl("cluster_admin", adminPassword), max: 1 });

		// The psql-hooks stream schema and its runtime role, as its sql/ folder sets them up.
		const hooksSql = (name: string) => readFileSync(join(hooks!, "sql", `${name}.sql`), "utf8");
		await admin.unsafe(hooksSql("stream-receipts"));
		await admin.unsafe(hooksSql("stream-state"));
		await admin.unsafe(`CREATE ROLE stream_runtime LOGIN PASSWORD '${runtimePassword}'`);
		await admin.unsafe(hooksSql("stream-receipts-grants"));
		await admin.unsafe(hooksSql("stream-state-grants"));
		await admin.unsafe(`
			INSERT INTO stream.channels (channel, live_since) VALUES ('msdvil', now());
			INSERT INTO stream.bars (channel, enabled, kinds, style, label, amount_cents, goal_cents) VALUES ('msdvil', true, '{dono}', 'bar', 'Road to the goal', 0, 10000);
			INSERT INTO stream.timers (channel, kinds, display, behavior, goal_at, max_goal_at) VALUES
				('msdvil', '{dono}', 'left', 'stop', now() + interval '1 hour', now() + interval '1 day');`);

		// The drafted shared commands, read by the Discord reader role only.
		await admin.unsafe(readFileSync(join(sqlDir!, "chat-commands.sql"), "utf8"));
		await admin.unsafe(`CREATE ROLE discord_commands_reader LOGIN PASSWORD '${readerPassword}'`);
		await admin.unsafe(`CREATE ROLE twitch_commands_reader LOGIN PASSWORD '${randomBytes(16).toString("hex")}'`);
		await admin.unsafe(readFileSync(join(sqlDir!, "chat-commands-grants.sql"), "utf8"));
		await admin.unsafe(`
			INSERT INTO chat_commands.responses (command, response, legacy_id) VALUES ('!discord', 'postgres: hi \${user}', 'synthcmd0000001'), ('!rules', 'postgres: rules', 'synthcmd0000002');
			INSERT INTO chat_commands.targets (response_id, command, platform, target)
				SELECT response_id, command, 'discord', '${GUILD_A}' FROM chat_commands.responses WHERE legacy_id = 'synthcmd0000001'
				UNION ALL SELECT response_id, command, 'discord', '${GUILD_B}' FROM chat_commands.responses WHERE legacy_id = 'synthcmd0000002';`);

		harness = spawn("node", [join(hooks!, "node_modules", "tsx", "dist", "cli.mjs"), "harness/control-server.ts"], {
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
				HARNESS_MAX_STREAM_MS: "5000",
			},
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let errors = "";
		harness.stderr!.on("data", (chunk) => (errors += chunk));
		await new Promise<void>((resolve, reject) => {
			harness!.stdout!.on("data", (chunk) => String(chunk).includes("ready") && resolve());
			harness!.on("exit", (code) => reject(new Error(`harness exited with ${code}: ${errors}`)));
		});

		proxy = http.createServer((req, res) => {
			const lost = req.method === "PUT" ? lostAnswers.shift() : undefined;
			const upstream = http.request({ host: "127.0.0.1", port: hooksPort, path: req.url, method: req.method, headers: req.headers }, (answer) => {
				const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
				seen.push({ method: req.method!, path: req.url!, token, status: lost ?? answer.statusCode! });
				if (lost !== undefined) {
					answer.resume();
					res.writeHead(lost, { "Content-Type": "application/json" });
					res.end(`{"error":"gateway"}`);
					return;
				}
				res.writeHead(answer.statusCode!, answer.headers);
				answer.pipe(res);
			});
			upstream.on("error", () => res.destroy());
			res.on("close", () => upstream.destroy());
			req.pipe(upstream);
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		proxyPort = (proxy.address() as net.AddressInfo).port;
	}, 180_000);

	afterEach(async () => {
		for (const { control, texts } of opened) {
			control?.close();
			await texts?.close();
		}
		opened = [];
		seen.length = 0;
		lostAnswers.length = 0;
	});

	afterAll(async () => {
		proxy?.closeAllConnections?.();
		proxy?.close();
		if (harness && harness.exitCode === null) {
			const exited = new Promise((resolve) => harness!.once("exit", resolve));
			harness.kill();
			await exited;
		}
		await admin?.close().catch(() => {});
		if (data) await tool("pg_ctl", ["stop", "-D", data, "-m", "fast", "-w", "-t", "60"]).catch(() => {});
		if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
	}, 120_000);

	test("psql-hooks serves the control routes from createApp with only STREAM_CONTROL on", async () => {
		const health = await (await fetch(`http://127.0.0.1:${hooksPort}/health`)).json();
		expect(health).toEqual({ ok: true, service: "psql-hooks", hooks: ["phone", "lom"], stream: { receipts: false, control: true, credits: false } });
	});

	test("with neither set, the text commands, the bar and the timer stay on PocketBase", async () => {
		const discord = bot({});
		expect(discord.control).toBeUndefined();
		expect(discord.texts).toBeUndefined();
		discord.ready();
		await discord.say(GUILD_A, "!discord");
		expect(discord.replies).toEqual([{ guildId: GUILD_A, content: "pocketbase: hi Member" }]);
		await until(() => discord.posts.length === 1, 60_000);
		expect(discord.posts).toEqual([{ kind: "send", nonce: undefined }]);
		expect(await discord.click()).toStartWith("Timer adjusted by **10 minutes**");
		expect(discord.pocketbase.calls.toSorted()).toEqual([
			"commands.getFirstListItem",
			"donationbars.getOne",
			"donationbars.subscribe",
			"overlay_timers.getFirstListItem",
			"overlay_timers.update",
		]);
		expect(seen).toEqual([]);
	}, 90_000);

	test("TEXT_COMMANDS_DATABASE_URL alone moves only the text commands, to exact Discord targets", async () => {
		const discord = bot(TEXT_ENV());
		expect(discord.control).toBeUndefined();
		discord.ready();
		await discord.say(GUILD_A, "!discord");
		await discord.say(GUILD_A, "!rules"); // a command of guild B only
		await discord.say("39135533024175720", "!discord"); // part of guild A's id
		expect(discord.replies).toEqual([{ guildId: GUILD_A, content: "postgres: hi Member" }]);
		await until(() => discord.posts.length === 1, 60_000);
		expect(await discord.click()).toStartWith("Timer adjusted by **10 minutes**");
		expect(discord.pocketbase.calls.filter((call) => call.startsWith("commands."))).toEqual([]);
		expect(discord.pocketbase.calls).toContain("overlay_timers.update");
		expect(seen).toEqual([]);
	}, 90_000);

	test("STREAM_CONTROL_* alone moves only the bar and the timer, each with its own token", async () => {
		const start = await timer();
		const discord = bot(STREAM_ENV());
		expect(discord.texts).toBeUndefined();
		discord.ready();
		const version = await currentBar();
		await until(() => discord.posts.length === 1, 60_000);
		expect(discord.posts).toEqual([{ kind: "send", nonce: `bar:${version}` }]);
		await discord.say(GUILD_A, "!discord");
		expect(discord.replies).toEqual([{ guildId: GUILD_A, content: "pocketbase: hi Member" }]);
		expect(await discord.click()).toStartWith("Timer adjusted by **10 minutes**");
		expect((await timer()).goal_at.getTime() - start.goal_at.getTime()).toBe(600_000);
		expect(discord.pocketbase.calls).toEqual(["commands.getFirstListItem"]);
		// The bar's token only ever asked for bars, the timer's only for timers.
		expect(seen.length).toBeGreaterThan(0);
		for (const request of seen) expect(request.token).toBe(request.path.includes("/bars") ? BAR_TOKEN : TIMER_TOKEN);
		expect(seen.every((request) => request.status === 200)).toBe(true);
	}, 90_000);

	test("both together: a failed post is retried, lost timer answers are retried under one id, text commands keep answering", async () => {
		const start = await timer();
		const discord = bot({ ...STREAM_ENV(), ...TEXT_ENV() });
		discord.state.failSends = 1;
		discord.ready();
		// The first post fails; it is tried again and posted once.
		await until(() => discord.posts.length === 1, 60_000);
		expect(discord.posts[0]!.kind).toBe("send");
		await discord.say(GUILD_A, "!discord");
		expect(discord.replies).toEqual([{ guildId: GUILD_A, content: "postgres: hi Member" }]);

		// A change edits the posted image instead of posting another.
		await barCommand({ type: "set_amount", amount: 2500, expectedVersion: await currentBar() });
		await until(() => discord.posts.length === 2, 60_000);
		expect(discord.posts[1]).toEqual({ kind: "edit" });

		// The gateway forwards the command twice and loses both answers (502, then 504); the third try gets it.
		lostAnswers.push(502, 504);
		expect(await discord.click()).toStartWith("Timer adjusted by **10 minutes**");
		const puts = seen.filter((request) => request.method === "PUT");
		expect(puts.map((request) => request.status)).toEqual([502, 504, 200]);
		expect(new Set(puts.map((request) => request.path)).size).toBe(1);
		const commandId = puts[0]!.path.split("/").at(-1)!;
		expect(await adjustments(commandId)).toBe(1);
		const after = await timer();
		expect(after.goal_at.getTime() - start.goal_at.getTime()).toBe(600_000);
		expect(after.version).toBe(start.version + 1);

		await discord.say(GUILD_B, "!rules");
		expect(discord.replies.at(-1)).toEqual({ guildId: GUILD_B, content: "postgres: rules" });
		expect(discord.pocketbase.calls).toEqual([]);
		for (const request of seen) expect(request.token).toBe(request.path.includes("/bars") ? BAR_TOKEN : TIMER_TOKEN);
	}, 120_000);

	test("each reader is held to its own grants: no access across the stream and command roles or tokens", async () => {
		const reader = new SQL({ url: dbUrl("discord_commands_reader", readerPassword), max: 1 });
		const runtime = new SQL({ url: dbUrl("stream_runtime", runtimePassword), max: 1 });
		try {
			await expect(reader.unsafe("SELECT * FROM stream.bars")).rejects.toThrow(/permission denied/);
			await expect(reader.unsafe("SELECT * FROM chat_commands.twitch_lookup")).rejects.toThrow(/permission denied/);
			await expect(reader.unsafe("SELECT * FROM chat_commands.responses")).rejects.toThrow(/permission denied/);
			await expect(runtime.unsafe("SELECT * FROM chat_commands.discord_lookup")).rejects.toThrow(/permission denied/);
		} finally {
			await reader.close();
			await runtime.close();
		}

		// The text commands opted in with the stream role's login: the lookup fails, nothing is sent, PocketBase is not asked.
		const misconfigured = bot({ TEXT_COMMANDS_DATABASE_URL: dbUrl("stream_runtime", runtimePassword) });
		await expect(misconfigured.say(GUILD_A, "!discord")).rejects.toThrow(/permission denied/);
		await wait(200);
		expect(misconfigured.replies).toEqual([]);
		expect(misconfigured.pocketbase.calls).toEqual([]);

		// The tokens swapped: the bar stream is refused and nothing posted; the timer is not moved.
		const start = await timer();
		const swapped = bot({ ...STREAM_ENV(), STREAM_CONTROL_BAR_TOKEN: TIMER_TOKEN, STREAM_CONTROL_TIMER_TOKEN: BAR_TOKEN });
		swapped.ready();
		expect(await swapped.click()).toBe("The timer could not be adjusted. Try again.");
		await until(() => seen.some((request) => request.path.endsWith("/bars/events")));
		await wait(1000);
		expect(swapped.posts).toEqual([]);
		expect(seen.map((request) => `${request.method} ${request.path.replace(/\/commands\/.*/, "")} ${request.status}`)).toEqual(
			expect.arrayContaining(["GET /internal/stream/v1/bars/events 403", "GET /internal/stream/v1/timers 403"]),
		);
		expect(seen.some((request) => request.method === "PUT")).toBe(false);
		expect((await timer()).version).toBe(start.version);
		expect(swapped.pocketbase.calls).toEqual([]);
	}, 60_000);
});
