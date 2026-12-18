import assert from "node:assert/strict";
import { test } from "node:test";

import { postgresTextCommandsFromEnv } from "../src/utils/TextCommandsPostgres.ts";
import { fakeDiscord, fakePocketBase, GUILD_A, GUILD_B, RECORDS } from "./fakeTextCommands.ts";

const lookupFrom = (records: typeof RECORDS) => async (guildId: string, command: string) =>
	records.find((r) => r.discord_server.includes(guildId) && r.command === command) ?? null;

test("PocketBase is asked in the same filter form as before, and only when no other lookup is given", async () => {
	const pocketbase = fakePocketBase(RECORDS);
	const discord = fakeDiscord(pocketbase);
	await discord.send(GUILD_A, "hey !DISCORD");
	assert.deepEqual(pocketbase.filters, [`discord_server~"${GUILD_A}"&&command="!discord"`]);
	assert.deepEqual(discord.replies, [{ channelId: "900000000000000001", content: "Join us, Member!", allowedMentions: { repliedUser: false } }]);

	const untouched = fakePocketBase(RECORDS);
	const viaLookup = fakeDiscord(untouched, lookupFrom(RECORDS));
	await viaLookup.send(GUILD_A, "!discord");
	assert.deepEqual(untouched.filters, []);
	assert.equal(viaLookup.replies.length, 1);
});

test("a server gets its own response; Discord ignores only_replies; ${channel} is the channel mention", async () => {
	const discord = fakeDiscord(null, lookupFrom(RECORDS));
	await discord.send(GUILD_A, "!rules");
	await discord.send(GUILD_B, "!rules now", "900000000000000002");
	assert.deepEqual(
		discord.replies.map((reply) => reply.content),
		["Guild A rules", "Rules are in <#900000000000000002>, now"],
	);
});

test("direct messages, missing commands and messages without one send nothing", async () => {
	const asked: string[][] = [];
	const discord = fakeDiscord(null, async (guildId, command) => (asked.push([guildId, command]), null));
	await discord.send(null, "!discord");
	await discord.send(GUILD_A, "!missing");
	await discord.send(GUILD_A, "nothing to see");
	assert.deepEqual(asked, [[GUILD_A, "!missing"]]);
	assert.deepEqual(discord.replies, []);
});

test("a store that cannot be read sends nothing; the failure reaches the client's error handling", async () => {
	const discord = fakeDiscord(null, async () => Promise.reject(new Error("connection refused")));
	await assert.rejects(discord.send(GUILD_A, "!discord"), /connection refused/);
	assert.deepEqual(discord.replies, []);
});

test("PostgreSQL text commands are off unless TEXT_COMMANDS_DATABASE_URL is set", async () => {
	assert.equal(postgresTextCommandsFromEnv({}), undefined);
	assert.equal(postgresTextCommandsFromEnv({ TEXT_COMMANDS_DATABASE_URL: " " }), undefined);
	const store = postgresTextCommandsFromEnv({ TEXT_COMMANDS_DATABASE_URL: "postgres://reader:x@127.0.0.1:1/postgres" })!;
	assert.equal(typeof store.lookup, "function");
	await store.close();
});
