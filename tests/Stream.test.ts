import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SQL } from "bun";
import { type AttachmentBuilder, type Client, Collection, PermissionsBitField } from "discord.js";
import DonationBarPosting from "../src/DonationBarPosting.ts";
import StreamManager from "../src/StreamManager.ts";
import TextCommands from "../src/TextCommands.ts";

// The schema stream belongs to psql-hooks. Set STREAM_SQL to its sql/stream folder and STREAM_TEST_DATABASE_URL to a
// disposable PostgreSQL database (its stream and mmt schemas are dropped), as a superuser. Beforehand it needs the table
// sneakyvariables.owner_values and the login mothermouse, with the superuser's password. ffmpeg must be installed.
const url = process.env.STREAM_TEST_DATABASE_URL;
const sqlFolder = process.env.STREAM_SQL;
const options = { skip: !url || !sqlFolder, timeout: 60_000 };

/** Every field explicitly: Bun would otherwise fill gaps from PG* variables, e.g. from a local .env. */
function connect(settings: { username?: string; max?: number }): SQL {
	const target = new URL(url!);
	return new SQL({
		hostname: target.hostname,
		port: Number(target.port || 5432),
		username: decodeURIComponent(target.username),
		password: decodeURIComponent(target.password),
		database: target.pathname.slice(1),
		...settings,
	});
}

/** Runs with a fresh schema, a superuser connection and the bot's own. */
async function withStream(run: (admin: SQL, bot: SQL) => Promise<void>) {
	const admin = connect({ max: 1 }); // schema.sql has its own transaction, which Bun only allows on a single connection
	const bot = connect({ username: "mothermouse" });
	try {
		await admin.unsafe("drop schema if exists stream cascade; drop schema if exists mmt cascade");
		await admin.unsafe(readFileSync(join(sqlFolder!, "schema.sql"), "utf8"));
		await run(admin, bot);
	} finally {
		await bot.close();
		await admin.close();
	}
}

/** Emits the event and waits for its asynchronous listeners. */
async function emit(client: EventEmitter, event: string, argument: unknown) {
	await Promise.all(client.listeners(event).map((listener) => listener(argument)));
}

async function until(what: string, condition: () => boolean | Promise<boolean>) {
	const deadline = Date.now() + 20_000;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
		await Bun.sleep(20);
	}
}

/** A Discord client whose donation bar channel records the posted images. The first post fails. */
function fakeBarClient() {
	const sent: Buffer[] = [];
	const edits: Buffer[] = [];
	const messages = new Collection<string, unknown>();
	let reads = 0;
	let failures = 1;
	const image = (options: { files: AttachmentBuilder[] }) => options.files[0].attachment as Buffer;
	const channel = {
		isDMBased: () => false,
		isTextBased: () => true,
		messages: {
			fetch: async () => {
				reads++;
				return messages;
			},
		},
		send: async (options: { files: AttachmentBuilder[] }) => {
			if (failures-- > 0) throw new Error("Discord is down");
			messages.set("1", {
				author: { id: "bot" },
				content: "",
				embeds: [],
				attachments: new Collection([["1", { contentType: "image/webp" }]]),
				createdTimestamp: 1,
				edit: async (options: { files: AttachmentBuilder[] }) => edits.push(image(options)),
			});
			sent.push(image(options));
		},
	};
	const client = Object.assign(new EventEmitter(), {
		user: { id: "bot" },
		channels: { cache: new Map([["806994887773519913", channel]]) },
	});
	return { client, sent, edits, reads: () => reads };
}

test("The donation bar image follows stream.bars, also after a lost connection", options, async () => {
	await withStream(async (admin, bot) => {
		await admin`insert into stream.bars (channel, types, text, amount, goal) values ('msdvil', '{dono}', 'New PC', 1000, 10000)`;
		await admin`insert into stream.timers (id, channel, types, goal) values ('t', 'msdvil', '{dono}', now() + interval '1 hour')`;
		const { client, sent, edits, reads } = fakeBarClient();
		DonationBarPosting(client as unknown as Client, bot);
		client.emit("clientReady");
		await until("first post, on the second try", () => sent.length === 1);

		await admin`select stream.record_donation(null, 'msdvil', 5000, 'dono')`;
		await until("edit after a donation", () => edits.length === 1);
		assert.notDeepEqual(edits[0], sent[0]);

		// The channel's messages are read before anything is rendered.
		const readsBefore = reads();
		await admin`select stream.adjust_timer('t', 10)`;
		await Bun.sleep(1000);
		assert.equal(reads(), readsBefore);

		// The connection limit doesn't apply to superusers: it keeps the bot out while the bar changes.
		const database = new URL(url!).pathname.slice(1);
		const terminateBot = async () =>
			(await admin`select pg_terminate_backend(pid) from pg_stat_activity where usename = 'mothermouse' and datname = current_database()`).length;
		await admin.unsafe(`alter database "${database}" connection limit 0`);
		try {
			assert.ok((await terminateBot()) > 0);
			await until("disconnect", async () => (await terminateBot()) === 0);
			await admin`select stream.edit_bar('msdvil', p_amount => 9000)`;
		} finally {
			await admin.unsafe(`alter database "${database}" connection limit -1`);
		}
		await until("edit after reconnecting", () => edits.length === 2);
		assert.notDeepEqual(edits[1], edits[0]);
		assert.equal(sent.length, 1);
	});
});

test("The timer buttons adjust msdvil's timer within its limits", options, async () => {
	await withStream(async (admin, bot) => {
		const client = new EventEmitter();
		StreamManager(client as unknown as Client, bot);

		/** Presses a button and returns the replies. */
		const press = async (button: string, permissions = PermissionsBitField.Flags.Administrator) => {
			const replies: string[] = [];
			let deferred = false;
			await emit(client, "interactionCreate", {
				isChatInputCommand: () => false,
				isButton: () => true,
				customId: `stream_timer_${button}`,
				memberPermissions: new PermissionsBitField(permissions),
				reply: async ({ content }: { content: string }) => replies.push(content),
				deferReply: async () => {
					await Bun.sleep(10);
					deferred = true;
				},
				editReply: async (content: string) => {
					assert.ok(deferred);
					replies.push(content);
				},
			});
			return replies;
		};
		const setTimer = (goal: Date, maxGoal: Date | null) => admin`update stream.timers set goal = ${goal}, max_goal = ${maxGoal} where id = 't'`;
		const goal = async () => (await admin<Array<{ goal: Date }>>`select goal from stream.timers where id = 't'`)[0].goal;
		const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);
		const reply = (minutes: number, goal: Date, note = "") => [
			`Timer adjusted by **${minutes} minutes**. New goal: <t:${Math.floor(goal.getTime() / 1000)}:R>${note}`,
		];

		assert.deepEqual(await press("add_10"), ["No timer found for this channel."]);

		await admin`insert into stream.timers (id, channel, types, goal) values ('t', 'msdvil', '{}', now()), ('a', 'rawb', '{}', now())`;
		for (const maxGoal of [inMinutes(600), null]) {
			for (const [button, minutes] of [
				["add_10", 10],
				["add_30", 30],
				["subtract_1", -1],
				["subtract_30", -30],
			] as const) {
				const start = inMinutes(120);
				await setTimer(start, maxGoal);
				const expected = new Date(start.getTime() + minutes * 60_000);
				assert.deepEqual(await press(button), reply(minutes, expected));
				assert.deepEqual(await goal(), expected);
			}
		}

		const maxGoal = inMinutes(65);
		await setTimer(inMinutes(60), maxGoal);
		assert.deepEqual(await press("add_10"), reply(10, maxGoal, " (capped to maximum allowed goal)"));
		assert.deepEqual(await goal(), maxGoal);

		await setTimer(inMinutes(5), null);
		const replies = await press("subtract_30");
		const now = await goal();
		assert.ok(Math.abs(now.getTime() - Date.now()) < 10_000);
		assert.deepEqual(replies, reply(-30, now, " (cannot set goal before now)"));

		assert.deepEqual(await press("add_10", PermissionsBitField.Flags.ManageMessages), ["You don't have permission to use this button."]);
		assert.deepEqual(await goal(), now);

		await admin`drop function stream.adjust_timer`;
		assert.deepEqual(await press("add_10"), ["The timer could not be changed. Try again later."]);
	});
});

test("Text commands answer with the server's own response", options, async () => {
	await withStream(async (admin, bot) => {
		await admin`insert into stream.commands (command, response, discord_servers) values
			('!discord', 'First', '{1}'), ('!discord', 'Second', '{2}'), ('!hi', 'Hi \${user}', '{1,2}')`;
		const client = new EventEmitter();
		TextCommands(client as unknown as Client, bot);

		const replies = async (guild: string, content: string) => {
			const sent: string[] = [];
			await emit(client, "messageCreate", {
				guild: { id: guild },
				content,
				author: { displayName: "Someone" },
				channel: { id: "3" },
				reply: async ({ content }: { content: string }) => sent.push(content),
			});
			return sent;
		};

		assert.deepEqual(await replies("1", "!discord"), ["First"]);
		assert.deepEqual(await replies("2", "!discord"), ["Second"]);
		assert.deepEqual(await replies("3", "!discord"), []);
		assert.deepEqual(await replies("1", "!Hi"), ["Hi Someone"]);
		assert.deepEqual(await replies("2", "!hi"), ["Hi Someone"]);
		assert.deepEqual(await replies("3", "!hi"), []);

		await admin`drop table stream.commands`;
		assert.deepEqual(await replies("1", "!hi"), []);
	});
});
