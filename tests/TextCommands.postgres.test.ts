import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";

import { type PostgresTextCommands, postgresTextCommandsFromEnv } from "../src/utils/TextCommandsPostgres.ts";
import { fakeDiscord, fakePocketBase, GUILD_A, GUILD_B, GUILD_C, GUILDS, MESSAGES, RECORDS, withFixedRandom } from "./fakeTextCommands.ts";

/**
 * The PostgreSQL text commands against a disposable PostgreSQL 16 cluster on 127.0.0.1, with made-up data and
 * passwords, read as a role that holds only the drafted Discord grant. Nothing reads DATABASE_URL or PG*.
 * Runs only when both are set:
 *   CHAT_COMMANDS_TEST_PG_BIN  a folder with initdb, pg_ctl and postgres (PostgreSQL 16)
 *   CHAT_COMMANDS_TEST_SQL_DIR a folder with chat-commands.sql and chat-commands-grants.sql
 */
const bin = process.env.CHAT_COMMANDS_TEST_PG_BIN;
const sqlDir = process.env.CHAT_COMMANDS_TEST_SQL_DIR;

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG|^DATABASE_URL$/i.test(key)));

describe.skipIf(!bin || !sqlDir)("text commands from PostgreSQL 16", () => {
	let folder = "";
	let data = "";
	let port = 0;
	let admin: SQL;
	let store: PostgresTextCommands;
	const adminPassword = randomBytes(24).toString("hex");
	const readerPassword = randomBytes(24).toString("hex");
	const url = (user: string, password: string) => `postgres://${user}:${password}@127.0.0.1:${port}/postgres`;
	const connectAdmin = () => new SQL({ url: url("cluster_admin", adminPassword), max: 1 });

	function tool(name: string, args: string[]): Promise<void> {
		return new Promise((resolve, reject) => {
			const child = spawn(join(bin!, process.platform === "win32" ? `${name}.exe` : name), args, { env: cleanEnv(), stdio: "ignore", windowsHide: true });
			child.on("error", reject);
			child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} ${args[0]} exited with ${code}`))));
		});
	}
	const start = () => tool("pg_ctl", ["start", "-D", data, "-w", "-t", "60", "-l", join(folder, "server.log"), "-o", `-p ${port} -h 127.0.0.1`]);

	beforeAll(async () => {
		folder = mkdtempSync(join(tmpdir(), "mmd-commands-pg-"));
		data = join(folder, "data");
		const free = net.createServer();
		await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
		port = (free.address() as net.AddressInfo).port;
		await new Promise((resolve) => free.close(resolve));
		writeFileSync(join(folder, "pw"), adminPassword);
		await tool("initdb", ["-D", data, "-U", "cluster_admin", `--pwfile=${join(folder, "pw")}`, "-A", "scram-sha-256", "-E", "UTF8", "--locale=C"]);
		await start();
		admin = connectAdmin();

		await admin.unsafe(readFileSync(join(sqlDir!, "chat-commands.sql"), "utf8"));
		await admin.unsafe(`CREATE ROLE discord_commands_reader LOGIN PASSWORD '${readerPassword}'`);
		await admin.unsafe(`CREATE ROLE twitch_commands_reader LOGIN PASSWORD '${randomBytes(16).toString("hex")}'`);
		await admin.unsafe(readFileSync(join(sqlDir!, "chat-commands-grants.sql"), "utf8"));
		// The same synthetic rows the PocketBase fake holds: one response row per record, one target per exact value.
		for (const record of RECORDS) {
			await admin.unsafe("INSERT INTO chat_commands.responses (command, response, only_replies, legacy_id) VALUES ($1, $2, $3, $4)", [
				record.command,
				record.response,
				record.only_replies,
				record.id,
			]);
			for (const [platform, targets] of [
				["discord", record.discord_server],
				["twitch", record.twitch_channel],
			] as const) {
				for (const target of targets) {
					await admin.unsafe(
						"INSERT INTO chat_commands.targets (response_id, command, platform, target) SELECT response_id, command, $1, $2 FROM chat_commands.responses WHERE legacy_id = $3",
						[platform, target, record.id],
					);
				}
			}
		}
		store = postgresTextCommandsFromEnv({ TEXT_COMMANDS_DATABASE_URL: url("discord_commands_reader", readerPassword) })!;
	}, 180_000);

	afterAll(async () => {
		await store?.close().catch(() => {});
		await admin?.close().catch(() => {});
		if (data) await tool("pg_ctl", ["stop", "-D", data, "-m", "fast", "-w", "-t", "60"]).catch(() => {});
		if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
	}, 120_000);

	async function conversation(discord: ReturnType<typeof fakeDiscord>) {
		await withFixedRandom(async () => {
			for (const guild of GUILDS) for (const text of MESSAGES) await discord.send(guild, text, `9000000000000000${GUILDS.indexOf(guild)}`);
		});
		return discord.replies;
	}

	test("PostgreSQL answers every message as PocketBase did, for the same rows", async () => {
		const fromPocketBase = await conversation(fakeDiscord(fakePocketBase(RECORDS)));
		const fromPostgres = await conversation(fakeDiscord(fakePocketBase([]), store.lookup));
		expect(fromPostgres).toEqual(fromPocketBase);
		expect(fromPostgres.map((reply) => reply.content)).toEqual([
			"Join us, Member!",
			"Join us, Member!",
			"Guild A rules",
			"Join us, Member!",
			"Join us, Member!",
			"Rules are in <#90000000000000001>, please",
			"Member rolls 3 for the dice now a",
		]);
	}, 60_000);

	test("a server gets only its own commands: no Twitch rows, no partial server ids", async () => {
		for (const guild of ["39135533024175720", "3913553302417572050", "%", ""]) expect(await store.lookup(guild, "!discord")).toBeNull();
		expect(await store.lookup(GUILD_A, "!lurk")).toBeNull();
		expect(await store.lookup(GUILD_C, "!discord")).toBeNull();
		expect(await store.lookup(GUILD_B, "!rules")).toEqual({ response: "Rules are in ${channel}, ${1}" });
	});

	test("an edit is answered from the next message on, and a lost server only costs the messages while it is gone", async () => {
		const discord = fakeDiscord(null, store.lookup);
		await admin.unsafe("UPDATE chat_commands.responses SET response = 'Edited for ${user}' WHERE legacy_id = 'synthcmd0000001'");
		await discord.send(GUILD_B, "!discord");
		expect(discord.replies.at(-1)!.content).toBe("Edited for Member");

		await admin.close();
		await tool("pg_ctl", ["stop", "-D", data, "-m", "immediate", "-w", "-t", "60"]);
		await expect(discord.send(GUILD_B, "!discord")).rejects.toThrow();
		await start();
		admin = connectAdmin();
		let answered = false;
		for (let attempt = 0; attempt < 20 && !answered; attempt++) {
			answered = await discord.send(GUILD_B, "!discord").then(
				() => true,
				() => false,
			);
			if (!answered) await new Promise((resolve) => setTimeout(resolve, 250));
		}
		expect(answered).toBe(true);
		expect(discord.replies.length).toBe(2);
	}, 60_000);

	test("a reader that cannot sign in or read sends nothing", async () => {
		const wrong = postgresTextCommandsFromEnv({ TEXT_COMMANDS_DATABASE_URL: url("discord_commands_reader", "wrong-password") })!;
		const discord = fakeDiscord(null, wrong.lookup);
		await expect(discord.send(GUILD_A, "!discord")).rejects.toThrow(/password authentication failed/);
		await wrong.close();

		await admin.unsafe("REVOKE SELECT ON chat_commands.discord_lookup FROM discord_commands_reader");
		try {
			const reader = fakeDiscord(null, store.lookup);
			await expect(reader.send(GUILD_A, "!discord")).rejects.toThrow(/permission denied/);
			expect(reader.replies).toEqual([]);
		} finally {
			await admin.unsafe("GRANT SELECT ON chat_commands.discord_lookup TO discord_commands_reader");
		}
		expect(discord.replies).toEqual([]);
	}, 30_000);
});
