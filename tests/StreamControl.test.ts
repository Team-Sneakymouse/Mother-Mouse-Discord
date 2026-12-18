import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";

import { Collection } from "discord.js";

import DonationBarPosting, { donationBarRecordOf, latestWins, postDonationBarImage } from "../src/DonationBarPosting.ts";
import {
	commandIdFor,
	createStreamControlClient,
	type StreamBar,
	type StreamControlClient,
	type StreamControlConfig,
	type StreamControlLimits,
	type StreamTimer,
	streamControlConfigFrom,
} from "../src/StreamControl.ts";
import StreamManager, { timerReply } from "../src/StreamManager.ts";

// Everything here is synthetic and stays on 127.0.0.1.
const BAR_TOKEN = "synthetic-discord-bars-0123456789abcd";
const TIMER_TOKEN = "synthetic-discord-timers-0123456789ab";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FAST = { requestTimeoutMs: 1000, idleTimeoutMs: 400, retryBaseMs: 10, maxReconnectMs: 50, refusedReconnectMs: 300 };

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

async function loopback(handler: Handler): Promise<{ url: string; requests: { method: string; url: string; auth?: string }[] }> {
	const requests: { method: string; url: string; auth?: string }[] = [];
	const sockets = new Set<import("node:net").Socket>();
	const server = http.createServer((req, res) => {
		requests.push({ method: req.method!, url: req.url!, auth: req.headers.authorization });
		handler(req, res);
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(
		() =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	);
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/stream/v1/`, requests };
}

function client(url: string, over: Partial<StreamControlConfig> = {}, limits: Partial<StreamControlLimits> = FAST): StreamControlClient {
	const control = createStreamControlClient(
		{ baseUrl: new URL(url), barToken: BAR_TOKEN, timerToken: TIMER_TOKEN, barChannel: "msdvil", timerId: null, ...over },
		{ limits, random: () => 0.5 },
	);
	cleanup.push(() => control.close());
	return control;
}

const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
	res.writeHead(status, { "Content-Type": "application/json", ...headers });
	res.end(JSON.stringify(body));
};
const timer = (over: Partial<StreamTimer> = {}): StreamTimer => ({
	timerId: "7",
	channel: "msdvil",
	display: "left",
	behavior: "stop",
	goalAt: "2030-01-01T00:00:00.000000Z",
	maxGoalAt: "2030-01-01T02:00:00.000000Z",
	version: 1,
	...over,
});
const bar = (version: number, over: Partial<StreamBar> = {}): StreamBar => ({
	channel: "msdvil",
	enabled: true,
	text: "Goal",
	amount: version * 100,
	goal: 10_000,
	version,
	...over,
});
const sse = (res: http.ServerResponse) => res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
const event = (res: http.ServerResponse, name: string, data: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
const until = async (check: () => boolean, ms = 3000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------------------------------ config

test("the Control API stays off unless STREAM_CONTROL_URL is set, and a partial setup is refused", () => {
	const url = "https://hooks.example/internal/stream/v1";
	const full = { STREAM_CONTROL_URL: url, STREAM_CONTROL_BAR_TOKEN: BAR_TOKEN, STREAM_CONTROL_TIMER_TOKEN: TIMER_TOKEN, STREAM_CONTROL_BAR_CHANNEL: "msdvil" };
	const without = (name: keyof typeof full) => Object.fromEntries(Object.entries(full).filter(([key]) => key !== name));

	assert.equal(streamControlConfigFrom({}), null);
	assert.equal(streamControlConfigFrom({ STREAM_CONTROL_URL: "  " }), null);
	assert.throws(() => streamControlConfigFrom(without("STREAM_CONTROL_URL")), /without STREAM_CONTROL_URL/);
	assert.throws(() => streamControlConfigFrom(without("STREAM_CONTROL_BAR_TOKEN")), /STREAM_CONTROL_BAR_TOKEN/);
	assert.throws(() => streamControlConfigFrom(without("STREAM_CONTROL_TIMER_TOKEN")), /STREAM_CONTROL_TIMER_TOKEN/);
	assert.throws(() => streamControlConfigFrom({ ...full, STREAM_CONTROL_BAR_TOKEN: "short" }), /STREAM_CONTROL_BAR_TOKEN/);
	// One credential for both would let the bar's reader move timers.
	assert.throws(() => streamControlConfigFrom({ ...full, STREAM_CONTROL_TIMER_TOKEN: BAR_TOKEN }), /separate credentials/);
	// No guess about which channel the old bar record meant.
	assert.throws(() => streamControlConfigFrom(without("STREAM_CONTROL_BAR_CHANNEL")), /STREAM_CONTROL_BAR_CHANNEL/);
	assert.throws(() => streamControlConfigFrom({ ...full, STREAM_CONTROL_BAR_CHANNEL: "MSDVIL" }), /STREAM_CONTROL_BAR_CHANNEL/);

	for (const bad of [
		"http://hooks.example/v1",
		"http://10.0.0.5/v1",
		"ftp://hooks.example/v1",
		"https://user:pw@hooks.example/v1",
		"https://hooks.example/v1?token=x",
		"not a url",
	]) {
		assert.throws(() => streamControlConfigFrom({ ...full, STREAM_CONTROL_URL: bad }), /STREAM_CONTROL_URL/, bad);
	}
	assert.throws(() => streamControlConfigFrom({ ...full, STREAM_CONTROL_TIMER_ID: "abc" }), /TIMER_ID/);

	const config = streamControlConfigFrom(full)!;
	assert.equal(config.baseUrl.href, "https://hooks.example/internal/stream/v1/");
	assert.equal(config.barChannel, "msdvil");
	assert.equal(config.barToken, BAR_TOKEN);
	assert.equal(config.timerToken, TIMER_TOKEN);
	assert.equal(config.timerId, null);
	assert.equal(streamControlConfigFrom({ ...full, STREAM_CONTROL_URL: "http://127.0.0.1:8080/v1" })!.baseUrl.protocol, "http:");
});

test("a click's command id is a UUID that is the same on every try of that click", () => {
	const id = commandIdFor("timer", "1234567890123456789");
	assert.match(id, UUID);
	assert.equal(commandIdFor("timer", "1234567890123456789"), id);
	assert.notEqual(commandIdFor("timer", "1234567890123456790"), id);
});

// ------------------------------------------------------------------------------------------ timers

test("a timer command lost to a 502, a 503, a 504 or a dropped connection is sent again under the same id", async () => {
	let puts = 0;
	const server = await loopback((req, res) => {
		if (req.method === "GET") return json(res, 200, { timers: [timer(), timer({ timerId: "8", channel: "rawb" })] });
		puts++;
		if (puts === 1) return json(res, 503, { error: "unavailable" }, { "Retry-After": "0" });
		if (puts === 2) return req.socket.destroy();
		if (puts === 3) return json(res, 502, {});
		if (puts === 4) return json(res, 504, {});
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			assert.deepEqual(JSON.parse(body), { type: "add_seconds", seconds: 600 });
			json(res, 200, { status: "applied", timer: timer({ goalAt: "2030-01-01T00:10:00.000000Z", version: 2 }) });
		});
	});
	const id = commandIdFor("timer", "42");
	const result = await client(server.url, {}, { ...FAST, commandAttempts: 5 }).adjustTimer("msdvil", 600, id);

	assert.equal(result.kind, "adjusted");
	const commands = server.requests.filter((request) => request.method === "PUT");
	assert.deepEqual(
		commands.map((request) => request.url),
		Array(5).fill(`/internal/stream/v1/timers/7/commands/${id}`),
	);
	// Timers are read and moved with the timer credential only, never with the bar's.
	assert.ok(server.requests.every((request) => request.auth === `Bearer ${TIMER_TOKEN}` && !request.url.includes(TIMER_TOKEN)));
	// The timer list is read once; the retries only repeat the command.
	assert.equal(server.requests.filter((request) => request.method === "GET").length, 1);
});

test("final answers are not retried, and a 503 is retried only a bounded number of times", async () => {
	for (const [status, kind] of [
		[401, "failed"],
		[403, "failed"],
		[404, "no_timer"],
		[409, "failed"],
		[422, "failed"],
	] as const) {
		const server = await loopback((req, res) =>
			req.method === "GET" ? json(res, 200, { timers: [timer()] }) : json(res, status, { error: "x", reason: "command_id_reused" }),
		);
		assert.equal((await client(server.url).adjustTimer("msdvil", 60, commandIdFor("timer", "1"))).kind, kind, String(status));
		assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1, String(status));
	}
	for (const status of [502, 503, 504]) {
		const busy = await loopback((req, res) => (req.method === "GET" ? json(res, 200, { timers: [timer()] }) : json(res, status, {})));
		const result = await client(busy.url).adjustTimer("msdvil", 60, commandIdFor("timer", "2"));
		assert.deepEqual(result, { kind: "failed", detail: `service unavailable (${status})` });
		assert.equal(busy.requests.filter((request) => request.method === "PUT").length, 3, String(status));
	}
	const listDown = await loopback((req, res) => json(res, 504, {}));
	assert.deepEqual(await client(listDown.url).adjustTimer("msdvil", 60, commandIdFor("timer", "2")), { kind: "failed", detail: "service unavailable (504)" });
	assert.equal(listDown.requests.length, 3);
});

test("an answer about another timer or channel is not taken as this command's", async () => {
	for (const shown of [timer({ timerId: "9" }), timer({ channel: "rawb" })]) {
		const server = await loopback((req, res) =>
			req.method === "GET" ? json(res, 200, { timers: [timer()] }) : json(res, 200, { status: "applied", timer: shown }),
		);
		const result = await client(server.url).adjustTimer("msdvil", 60, commandIdFor("timer", "3"));
		assert.equal(result.kind, "failed");
		assert.match((result as { detail: string }).detail, /not 7 of msdvil/);
	}
});

test("the timer is the channel's only timer, or the pinned one; several unpinned are not guessed between", async () => {
	const server = await loopback((req, res) => {
		if (req.method === "GET") return json(res, 200, { timers: [timer(), timer({ timerId: "9" }), timer({ timerId: "8", channel: "rawb" })] });
		json(res, 200, { status: "applied", timer: timer({ timerId: req.url!.split("/")[5] }) });
	});
	assert.deepEqual(await client(server.url).adjustTimer("msdvil", 60, commandIdFor("timer", "3")), { kind: "ambiguous", timerIds: ["7", "9"] });
	const pinned = await client(server.url, { timerId: "9" }).adjustTimer("msdvil", 60, commandIdFor("timer", "4"));
	assert.equal(pinned.kind === "adjusted" && pinned.after.timerId, "9");
	// A pinned timer of another channel is not this channel's timer.
	assert.deepEqual(await client(server.url, { timerId: "8" }).adjustTimer("msdvil", 60, commandIdFor("timer", "5")), { kind: "no_timer" });
	const none = await loopback((req, res) => json(res, 200, { timers: [] }));
	assert.deepEqual(await client(none.url).adjustTimer("msdvil", 60, commandIdFor("timer", "6")), { kind: "no_timer" });
});

test("redirects are refused, so the token never follows one", async () => {
	const elsewhere = await loopback((req, res) => json(res, 200, { timers: [timer()] }));
	const server = await loopback((req, res) => {
		res.writeHead(307, { Location: `${elsewhere.url}timers` });
		res.end();
	});
	const result = await client(server.url).adjustTimer("msdvil", 60, commandIdFor("timer", "7"));
	assert.deepEqual(result, { kind: "failed", detail: "redirect refused (307)" });
	assert.equal(elsewhere.requests.length, 0);
});

test("answers have a size limit and requests a time limit", async () => {
	const huge = await loopback((req, res) => json(res, 200, { timers: [timer()], padding: "x".repeat(100_000) }));
	assert.deepEqual(await client(huge.url).adjustTimer("msdvil", 60, commandIdFor("timer", "8")), { kind: "failed", detail: "answer larger than 65536 bytes" });

	const silent = await loopback(() => {}); // never answers
	const started = Date.now();
	const result = await client(silent.url, {}, { ...FAST, requestTimeoutMs: 200 }).adjustTimer("msdvil", 60, commandIdFor("timer", "9"));
	assert.equal(result.kind, "failed");
	assert.equal(silent.requests.length, 3);
	assert.ok(Date.now() - started < 2000);
});

test("the reply says what the PocketBase path said, including why the goal is not what was asked", () => {
	const now = new Date("2030-01-01T00:00:00Z");
	const before = timer({ goalAt: "2030-01-01T01:00:00Z", maxGoalAt: "2030-01-01T01:20:00Z" });
	const after = (goalAt: string) => ({ kind: "adjusted" as const, before, after: { ...before, goalAt, version: 2 } });
	assert.equal(timerReply(10, after("2030-01-01T01:10:00Z"), now), "Timer adjusted by **10 minutes**. New goal: <t:1893460200:R>");
	assert.equal(
		timerReply(30, after("2030-01-01T01:20:00Z"), now),
		"Timer adjusted by **30 minutes**. New goal: <t:1893460800:R> (capped to maximum allowed goal)",
	);
	const late = { kind: "adjusted" as const, before: { ...before, goalAt: "2030-01-01T00:10:00Z" }, after: { ...before, goalAt: "2030-01-01T00:00:00Z" } };
	assert.equal(timerReply(-30, late, now), "Timer adjusted by **-30 minutes**. New goal: <t:1893456000:R> (cannot set goal before now)");
	assert.equal(timerReply(10, { kind: "no_timer" }, now), "No timer found for this channel.");
});

test("a button click goes to the Control API with the click's command id, and admins only", async () => {
	const calls: unknown[][] = [];
	const control = {
		adjustTimer: async (...args: unknown[]) => {
			calls.push(args);
			return { kind: "adjusted", before: timer(), after: timer({ goalAt: "2030-01-01T00:10:00Z" }) };
		},
	} as unknown as StreamControlClient;
	const pocketbase = {
		collection: () => {
			throw new Error("PocketBase must not be used");
		},
	} as any;
	const discord = new EventEmitter();
	StreamManager(discord as any, pocketbase, control);

	const replies: unknown[] = [];
	const click = (admin: boolean) => ({
		id: "555",
		customId: "stream_timer_add_10",
		isButton: () => true,
		isChatInputCommand: () => false,
		memberPermissions: { has: () => admin },
		reply: (reply: unknown) => replies.push(reply),
		deferReply: async () => {},
		editReply: async (reply: unknown) => replies.push(reply),
	});
	discord.emit("interactionCreate", click(false));
	discord.emit("interactionCreate", click(true));
	await until(() => replies.length === 2);

	assert.deepEqual(calls, [["msdvil", 600, commandIdFor("timer", "555")]]);
	assert.match(String((replies[0] as { content: string }).content), /permission/);
	assert.equal(replies[1], "Timer adjusted by **10 minutes**. New goal: <t:1893456600:R>");
});

// -------------------------------------------------------------------------------------- bar events

test("the bar follows a snapshot and newer versions; repeats, stale versions and other channels are dropped", async () => {
	let connections = 0;
	const server = await loopback((req, res) => {
		connections++;
		sse(res);
		if (connections === 1) {
			event(res, "snapshot", { bars: [bar(3), bar(1, { channel: "rawb" })] });
			event(res, "bar", { bar: bar(3), cause: "adjustment" }); // repeat
			event(res, "bar", { bar: bar(2), cause: "credit" }); // stale
			event(res, "bar", { bar: bar(9, { channel: "rawb" }), cause: "credit" }); // not this bar
			event(res, "bar", { bar: bar(4), cause: "credit" });
			// A credential with credits:display also gets credit moments (psql-hooks 0188f39); the bar has no use for them.
			event(res, "credit", { channel: "msdvil", barVersion: 4, amount: 500, displayName: null, expiresAt: "2030-01-01T00:00:00.000Z" });
			res.write(": ping\n\n");
			event(res, "bar", { bar: bar(7), cause: "resync" });
			res.end(); // the server's own end of a stream
			return;
		}
		if (connections === 2) {
			event(res, "snapshot", { bars: [bar(7)] }); // the same version again after reconnecting
			event(res, "bar", { bar: bar(8), cause: "credit" });
			res.end();
			return;
		}
		if (connections === 3) {
			event(res, "snapshot", { bars: [bar(6)] }); // older than what was shown: not followed back
			event(res, "bar", { bar: bar(9), cause: "credit" });
			return;
		}
		event(res, "snapshot", { bars: [bar(9)] });
	});
	const seen: number[] = [];
	const logs: string[] = [];
	client(server.url).followBar({ onBar: (b) => seen.push(b.version), log: (message) => logs.push(message) });
	await until(() => seen.includes(9));
	assert.deepEqual(seen, [3, 4, 7, 8, 9]);
	assert.ok(logs.some((message) => message.includes("ignoring bar msdvil at version 6")));
	assert.equal(server.requests[0]!.auth, `Bearer ${BAR_TOKEN}`);
});

test("a silent stream is dropped and followed again; a refused one waits instead of looping", async () => {
	let connections = 0;
	const silent = await loopback((req, res) => {
		connections++;
		sse(res);
		if (connections === 1)
			event(res, "snapshot", { bars: [bar(1)] }); // then nothing, not even a ping
		else event(res, "snapshot", { bars: [bar(2)] });
	});
	const seen: number[] = [];
	const logs: string[] = [];
	client(silent.url).followBar({ onBar: (b) => seen.push(b.version), log: (message) => logs.push(message) });
	await until(() => seen.length === 2);
	assert.deepEqual(seen, [1, 2]);
	assert.ok(logs.some((message) => message.includes("no data in time")));

	const refused = await loopback((req, res) => json(res, 403, { error: "forbidden" }));
	const refusedLogs: string[] = [];
	client(refused.url).followBar({ onBar: () => assert.fail("no bar"), log: (message) => refusedLogs.push(message) });
	await wait(500);
	assert.ok(refused.requests.length <= 2, `${refused.requests.length} connections`);
	assert.match(refusedLogs[0]!, /403/);
});

test("bar events: redirects, oversized events, bad JSON and non-event-stream answers are refused", async () => {
	const elsewhere = await loopback((req, res) => {
		sse(res);
		event(res, "snapshot", { bars: [bar(1)] });
	});
	const redirect = await loopback((req, res) => {
		res.writeHead(302, { Location: `${elsewhere.url}bars/events` });
		res.end();
	});
	const logs: string[] = [];
	client(redirect.url).followBar({ onBar: () => assert.fail("followed a redirect"), log: (message) => logs.push(message) });

	let big = 0;
	const oversized = await loopback((req, res) => {
		sse(res);
		big++;
		if (big === 1) res.write(`event: snapshot\ndata: ${"x".repeat(70_000)}\n\n`);
		else event(res, "snapshot", { bars: [bar(5)] });
	});
	const bigSeen: number[] = [];
	client(oversized.url).followBar({ onBar: (b) => bigSeen.push(b.version), log: (message) => logs.push(message) });

	const html = await loopback((req, res) => {
		res.writeHead(200, { "Content-Type": "text/html" });
		res.end("<html>");
	});
	client(html.url).followBar({ onBar: () => assert.fail("not an event stream"), log: (message) => logs.push(message) });

	await until(() => bigSeen.length === 1);
	await wait(200);
	assert.equal(elsewhere.requests.length, 0);
	assert.deepEqual(bigSeen, [5]);
	assert.ok(logs.some((message) => message.includes("redirect")));
	assert.ok(logs.some((message) => message.includes("larger than the limit")));
	assert.ok(logs.some((message) => message.includes("did not answer with an event stream")));
});

test("closing stops following", async () => {
	const server = await loopback((req, res) => {
		sse(res);
		event(res, "snapshot", { bars: [bar(1)] });
		res.end();
	});
	const control = client(server.url);
	control.followBar({ onBar: () => {}, log: () => {} });
	await until(() => server.requests.length >= 2);
	control.close();
	await wait(100);
	const count = server.requests.length;
	await wait(200);
	assert.equal(server.requests.length, count);
});

// ----------------------------------------------------------------------------------------- posting

test("with the Control API the bar posting follows it and leaves PocketBase alone; without it, PocketBase as before", () => {
	const pbCalls: string[] = [];
	const pocketbase = {
		collection: (name: string) => ({
			subscribe: (id: string) => {
				pbCalls.push(`subscribe ${name} ${id}`);
				return Promise.resolve(() => {});
			},
			getOne: () => new Promise(() => {}),
		}),
	} as any;
	const discord = () => Object.assign(new EventEmitter(), { isReady: () => false, channels: { cache: new Map() } });

	const followed: unknown[] = [];
	const withApi = discord();
	const control = { signal: new AbortController().signal, followBar: (options: unknown) => followed.push(options) };
	DonationBarPosting(withApi as any, pocketbase, control as any);
	withApi.emit("clientReady");
	assert.equal(followed.length, 1);
	assert.deepEqual(pbCalls, []);

	const without = discord();
	DonationBarPosting(without as any, pocketbase);
	without.emit("clientReady");
	assert.deepEqual(pbCalls, ["subscribe donationbars 0nnibthhphxr46q"]);
});

test("the renderer gets the bar's text, amount and goal in cents", () => {
	assert.deepEqual(donationBarRecordOf(bar(2, { text: "Road to 100", amount: 1234, goal: 5000 })), {
		id: "stream:msdvil",
		collectionId: "",
		collectionName: "donationbars",
		amount: 1234,
		goal: 5000,
		text: "Road to 100",
		enabled: true,
		channel: "msdvil",
		lastDonation: "",
		types: [],
	});
});

test("a failed post is tried again with growing waits until it works, with nothing newer arriving", async () => {
	const stop = new AbortController();
	cleanup.push(() => stop.abort());
	const attempts: { item: number; at: number }[] = [];
	const logs: string[] = [];
	const poster = latestWins<number>(
		async (item) => {
			attempts.push({ item, at: Date.now() });
			if (attempts.length <= 2) throw new Error("Discord is down");
		},
		{ signal: stop.signal, log: (message) => logs.push(message), retryBaseMs: 40, retryMaxMs: 1000 },
	);
	poster.offer(1);
	await until(() => attempts.length === 3);
	await wait(150);
	assert.deepEqual(
		attempts.map((attempt) => attempt.item),
		[1, 1, 1],
	);
	assert.ok(attempts[2]!.at - attempts[1]!.at >= attempts[1]!.at - attempts[0]!.at, "waits grow");
	assert.equal(logs.length, 2);
});

test("the newest state wins: one offered during a post or a retry wait replaces the one waiting", async () => {
	const stop = new AbortController();
	cleanup.push(() => stop.abort());
	const posted: number[] = [];
	let release!: () => void;
	let failNext = false;
	const poster = latestWins<number>(
		async (item) => {
			posted.push(item);
			if (item === 1) await new Promise<void>((resolve) => (release = resolve));
			if (failNext) {
				failNext = false;
				throw new Error("lost");
			}
		},
		{ signal: stop.signal, log: () => {}, retryBaseMs: 100 },
	);
	poster.offer(1);
	await until(() => posted.length === 1);
	poster.offer(2);
	poster.offer(3); // 2 is never posted
	failNext = true;
	release();
	await until(() => posted.length === 2);
	poster.offer(4); // during the wait after 3 failed: 3 is not tried again
	await until(() => posted.length === 3);
	await wait(250);
	assert.deepEqual(posted, [1, 3, 4]);
});

test("stopping ends the retries", async () => {
	const stop = new AbortController();
	let attempts = 0;
	const poster = latestWins<number>(
		async () => {
			attempts++;
			throw new Error("down");
		},
		{ signal: stop.signal, log: () => {}, retryBaseMs: 30 },
	);
	poster.offer(1);
	await until(() => attempts === 2);
	stop.abort();
	await wait(200);
	assert.equal(attempts, 2);
	poster.offer(2);
	await wait(50);
	assert.equal(attempts, 2);
});

test("a send whose answer was lost is not posted twice: the next try edits what it made", async () => {
	const BOT = "bot-user";
	type Fake = {
		author: { id: string };
		content: string;
		embeds: unknown[];
		attachments: Collection<string, unknown>;
		createdTimestamp: number;
		edits: number;
		edit: (options: unknown) => Promise<void>;
	};
	const posted: Fake[] = [];
	const sends: unknown[] = [];
	let loseAnswer = true;
	const channel = {
		messages: { fetch: async () => new Map(posted.map((message, index) => [String(index), message])) },
		send: async (options: { nonce?: string; enforceNonce?: boolean }) => {
			sends.push({ nonce: options.nonce, enforceNonce: options.enforceNonce });
			const message: Fake = {
				author: { id: BOT },
				content: "",
				embeds: [],
				attachments: new Collection([["a", { contentType: "image/webp", name: "donation-bar.webp" }]]),
				createdTimestamp: posted.length,
				edits: 0,
				edit: async () => {
					message.edits++;
				},
			};
			posted.push(message);
			if (loseAnswer) {
				loseAnswer = false;
				throw new Error("socket hang up");
			}
		},
	};

	const stop = new AbortController();
	cleanup.push(() => stop.abort());
	const poster = latestWins<number>((version) => postDonationBarImage(channel as any, BOT, Buffer.from("image"), `bar:${version}`), {
		signal: stop.signal,
		log: () => {},
		retryBaseMs: 10,
	});
	poster.offer(5);
	await until(() => posted[0]?.edits === 1);
	await wait(50);
	assert.equal(posted.length, 1);
	assert.deepEqual(sends, [{ nonce: "bar:5", enforceNonce: true }]);
});
