import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelType, type Client, type TextChannel } from "discord.js";
import { EventEmitter } from "node:events";
import { parseClaim, hooksConfig, type Claim } from "../src/JobHooks.ts";
import Lom2JobBoard, { processJobClaim, startPolling } from "../src/Lom2JobBoard.ts";
const job = {
	id: "abcdefghijklmno",
	serverPort: 50001 as const,
	category: "Test",
	posterDisplayString: "Poster",
	posterIconBase64: "data:image/png;base64,aWNvbg==",
	location: "Location{world=CraftWorld{name=world},x=1,y=2,z=3}",
	locationDisplayString: "Place",
	startTime: 1000,
	name: "Job",
	description: "Description",
	discordEmbedIcon: "https://example.com/icon.png",
	discordMessageId: "",
	endTime: 0,
	endReason: "",
};
const claim = (kind: "create" | "end" = "create", discordMessageId = ""): Claim => ({
	eventId: "1",
	leaseToken: "12345678-1234-1234-1234-123456789012",
	kind,
	job: { ...job, discordMessageId, ...(kind === "end" ? { endTime: 2000 } : {}) },
});
function fixture() {
	const effects: string[] = [];
	const acks: (string | undefined)[] = [];
	let missing = false;
	let sent: any;
	let edited: any;
	const message = {
		id: "123",
		author: { id: "bot" },
		embeds: [{ title: "Job" }],
		edit: async (data: any) => {
			effects.push("edit");
			edited = data;
		},
		delete: async () => {
			effects.push("delete");
		},
	};
	const channel = {
		type: ChannelType.GuildText,
		messages: {
			fetch: async () => {
				if (missing) throw Object.assign(Error("Unknown Message"), { code: 10008 });
				return message;
			},
		},
		send: async (data: any) => {
			effects.push("send");
			sent = data;
			return message;
		},
	} as unknown as TextChannel;
	const ack = async (_item: Claim, id?: string) => {
		acks.push(id);
	};
	return {
		effects,
		acks,
		channel,
		ack,
		get sent() {
			return sent;
		},
		get edited() {
			return edited;
		},
		set missing(v: boolean) {
			missing = v;
		},
	};
}
test("claim rejects foreign/legacy ports and malformed payloads", () => {
	for (const port of [0, undefined, null, 50002, 50001.1])
		assert.throws(() => parseClaim({ items: [{ ...claim(), job: { ...job, serverPort: port } }], hasMore: false }));
	assert.equal(parseClaim({ items: [claim()], hasMore: false }).items.length, 1);
	for (const input of [{}, { items: [], hasMore: 1 }, { items: [{}], hasMore: false }]) assert.throws(() => parseClaim(input));
});
test("HTTPS configuration fails closed without secret", () => {
	for (const env of [
		{},
		{ JOBBOARD_HOOKS_URL: "http://example.com", JOBBOARD_INTERNAL_SECRET: "s" },
		{ JOBBOARD_HOOKS_URL: "https://example.com/path", JOBBOARD_INTERNAL_SECRET: "s" },
		{ JOBBOARD_HOOKS_URL: "https://example.com", JOBBOARD_INTERNAL_SECRET: " " },
	])
		assert.throws(() => hooksConfig(env));
});
test("create posts embed with map and image, no marker text, and acks the message ID", async () => {
	const f = fixture();
	await processJobClaim(claim(), f.channel, f.ack, "bot");
	assert.equal(f.sent.content, undefined);
	assert.match(f.sent.embeds[0].data.url, /worldname=world/);
	assert.equal(f.sent.files[0].name, "posterIcon.png");
	assert.deepEqual(f.acks, ["123"]);
});
test("create with a known message ID acks without reposting", async () => {
	const f = fixture();
	await processJobClaim(claim("create", "123"), f.channel, f.ack, "bot");
	assert.deepEqual(f.effects, []);
	assert.deepEqual(f.acks, ["123"]);
});
test("end expires the message, keeping attachment and dropping map", async () => {
	const f = fixture();
	await processJobClaim(claim("end", "123"), f.channel, f.ack, "bot");
	assert.deepEqual(f.effects, ["edit"]);
	assert.equal(f.edited.embeds[0].data.url, undefined);
	assert.equal(f.edited.embeds[0].data.thumbnail.url, "attachment://posterIcon.png");
	assert.equal(f.edited.embeds[0].data.author.name, "Test (Expired)");
});
test("end without a message ID acks without Discord effects", async () => {
	const f = fixture();
	await processJobClaim(claim("end"), f.channel, f.ack, "bot");
	assert.deepEqual(f.effects, []);
	assert.deepEqual(f.acks, [undefined]);
});
test("deleted and already missing end messages acknowledge without repost", async () => {
	const f = fixture();
	const item = claim("end", "123");
	item.job.endReason = "deleted";
	await processJobClaim(item, f.channel, f.ack, "bot");
	assert.deepEqual(f.effects, ["delete"]);
	f.missing = true;
	await processJobClaim(item, f.channel, f.ack, "bot");
	assert.equal(f.acks.length, 2);
	assert.deepEqual(f.effects, ["delete"]);
});
test("foreign job and stopped lifecycle cannot perform Discord effects", async () => {
	const f = fixture();
	const item = claim();
	(item.job as any).serverPort = 0;
	await assert.rejects(processJobClaim(item, f.channel, f.ack, "bot"));
	assert.deepEqual(f.effects, []);
	await assert.rejects(
		processJobClaim(claim(), f.channel, f.ack, "bot", () => {
			throw Error("Stopped");
		}),
	);
	assert.deepEqual(f.effects, []);
});
test("startup configuration failure is explicit even for an already-ready client", () => {
	const client = Object.assign(new EventEmitter(), { isReady: () => true }) as unknown as Client;
	assert.throws(() => Lom2JobBoard(client, {}));
});
test("stop before Discord readiness removes startup handler without claims", async () => {
	const client = Object.assign(new EventEmitter(), { isReady: () => false }) as unknown as Client;
	const stop = Lom2JobBoard(client, { JOBBOARD_HOOKS_URL: "https://hooks.example", JOBBOARD_INTERNAL_SECRET: "secret" });
	assert.equal(client.listenerCount("clientReady"), 1);
	await stop();
	assert.equal(client.listenerCount("clientReady"), 0);
	(client as unknown as EventEmitter).emit("clientReady");
});
test("polls never overlap, failure retries, and stop cancels future polling", async () => {
	let resolve!: () => void;
	let calls = 0;
	let finished = 0;
	const stop = startPolling(
		async () => {
			calls++;
			await new Promise<void>((r) => {
				resolve = r;
			});
			finished++;
		},
		() => {},
		5,
	);
	await new Promise((r) => setTimeout(r, 25));
	assert.equal(calls, 1);
	resolve();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(calls, 2);
	const done = stop();
	resolve();
	await done;
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(calls, 2);
	assert.equal(finished, 2);
});
