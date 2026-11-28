import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { SQL } from "bun";
import {
	guardedDownload,
	isPublicAddress,
	linksIn,
	MAX_IMAGE_BYTES,
	RED_GEM,
	memeFolder,
	memePath,
	memeSources,
	pinnedRequest,
	sniffImage,
	storableImage,
	sourceLabel,
	storeBricktokMemes,
	type Download,
	type MemeSource,
} from "../src/BricktokMemes.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF = Buffer.from("GIF89a-rest", "latin1");
const HTML = Buffer.from("<!doctype html><title>tenor</title>");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

type Row = { path: string; image: Uint8Array; contentType: string; sha256: string; submittedBy: string };

/**
 * Stands in for PostgreSQL behind insertMeme: keeps the insert's sha256 and path rules, and answers `stored` and
 * `known` (from the rows there before the insert) like the statement does. `racing` rows are a concurrent insert that
 * commits while the statement runs: its ON CONFLICT sees them, its snapshot (`known`) doesn't, a later statement does.
 */
function fakeMemesSql(existing: Row[] = [], racing: Row[] = []) {
	const rows = [...existing];
	const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
		const text = strings.join("$");
		if (text.startsWith("select sha256")) {
			assert.match(text, /^select sha256 from sneakymobile\.memes where path = \$$/);
			return rows.filter((r) => r.path === values[0]).map((r) => ({ sha256: r.sha256 }));
		}
		const committing = racing.splice(0);
		const conflicts = (path: string) => [...rows, ...committing].some((r) => r.path === path);
		assert.match(text, /insert into sneakymobile\.memes/);
		assert.match(text, /'approved'.*'rawb', now\(\)/s);
		assert.match(text, /where not exists \(select 1 from sneakymobile\.memes where sha256 = \$\)/);
		assert.match(text, /on conflict \(path\) do nothing/);
		assert.match(text, /exists \(select 1 from inserted\) as stored,\s+exists \(select 1 from sneakymobile\.memes where sha256 = \$\) as known/);
		const [path, image, contentType, sha256, submittedBy, ...shas] = values as [string, Uint8Array, string, string, string, string, string];
		assert.deepEqual(shas, [sha256, sha256]);
		const known = rows.some((r) => r.sha256 === sha256);
		const stored = !known && !conflicts(path);
		rows.push(...committing);
		if (stored) rows.push({ path, image, contentType, sha256, submittedBy });
		return [{ stored, known }];
	}) as unknown as SQL;
	return { sql, rows };
}

function message(opts: { content?: string; attachments?: { url: string; name: string; contentType: string | null }[]; username?: string; id?: string }) {
	const reactions: string[] = [];
	const attachments = new Map((opts.attachments ?? []).map((a, i) => [String(i), a]));
	return {
		reactions,
		message: {
			id: opts.id ?? "1550000000000000001",
			content: opts.content ?? "",
			attachments,
			author: { id: "222", username: opts.username ?? "_achaka_" },
			async react(emoji: string) {
				reactions.push(emoji);
			},
		} as unknown as Parameters<typeof storeBricktokMemes>[1],
	};
}

function downloads(files: Record<string, Uint8Array | Error>): Download {
	return async (url) => {
		const file = files[url];
		if (file === undefined) throw new Error(`unexpected download ${url}`);
		if (file instanceof Error) throw file;
		return file;
	};
}

async function quietly<T>(action: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
	const logs: string[] = [];
	const { log, error } = console;
	console.log = console.error = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
	try {
		return { result: await action(), logs };
	} finally {
		console.log = log;
		console.error = error;
	}
}

// Paths

test("a folder never starts with _ or ., is never admin, and keeps only safe characters", () => {
	assert.equal(memeFolder("_achaka_", "1"), "achaka_");
	assert.equal(memeFolder("..hidden", "1"), "hidden");
	assert.equal(memeFolder("rawb.tv", "1"), "rawb.tv");
	assert.equal(memeFolder("a..b", "1"), "a.b");
	assert.equal(memeFolder("Admin", "1"), "Admin-user");
	assert.equal(memeFolder("ad/min", "1"), "ad_min");
	assert.equal(memeFolder("__", "42"), "discord-42");
});

const attachment = (name: string | null, index = 1): MemeSource => ({ url: "https://cdn.discordapp.com/x", name, kind: "attachment", index });
const link = (url: string, index = 1): MemeSource => ({ url, name: null, kind: "link", index });

test("a path is <folder>/<message id>_<name>, sanitised like the hand backfill, with an extension of the stored type", () => {
	assert.equal(memePath("achaka_", "9", attachment("funny cat.PNG"), "image/png"), "achaka_/9_funny_cat.png");
	assert.equal(memePath("achaka_", "9", attachment("sticker.webp"), "image/png"), "achaka_/9_sticker.png");
	assert.equal(memePath("achaka_", "9", attachment("photo.JPEG"), "image/jpeg"), "achaka_/9_photo.jpeg");
	assert.equal(memePath("achaka_", "9", attachment("Screenshot 2026-11-27 at 10.15.png"), "image/png"), "achaka_/9_Screenshot_2026-11-27_at_10.15.png");
	assert.equal(memePath("achaka_", "9", attachment("_x_.jpg"), "image/png"), "achaka_/9__x_.png");
	assert.equal(memePath("achaka_", "9", attachment("a..b.gif"), "image/gif"), "achaka_/9_a.b.gif");
	assert.equal(memePath("achaka_", "9", attachment("...", 3), "image/png"), "achaka_/9_image_3.png");
});

test("a link's name comes from its URL path, else link_<n>", () => {
	assert.equal(memePath("f", "9", link("https://i.imgur.com/AbC%20d.jpg?x=1"), "image/jpeg"), "f/9_AbC_d.jpg");
	assert.equal(memePath("f", "9", link("https://example.com/", 2), "image/gif"), "f/9_link_2.gif");
	assert.equal(memePath("f", "9", link("https://example.com/%E0%A4%A", 4), "image/png"), "f/9__E0_A4_A.png");
});

test("a path fits the table's rules even for a very long name, copies included", () => {
	for (const copy of [1, 2, 12]) {
		const path = memePath("f".repeat(64), "1550000000000000001", attachment(`${"x".repeat(500)}.png`), "image/png", copy);
		assert.ok(path.length <= 300, `${path.length}`);
		assert.doesNotMatch(path, /(^\/|\.\.|\\)/);
		assert.match(path, copy > 1 ? new RegExp(`x_${copy}\\.png$`) : /x\.png$/);
	}
	assert.equal(memePath("f", "9", attachment("meme.png"), "image/png", 2), "f/9_meme_2.png");
});

// Sources

test("links come from the text once each, without <> or trailing punctuation", () => {
	assert.deepEqual(linksIn("look <https://a.com/x.png> and (https://b.com/y.gif). again https://a.com/x.png! ftp://c.com/z.png"), [
		"https://a.com/x.png",
		"https://b.com/y.gif",
	]);
	assert.deepEqual(linksIn("**https://a.com/bold.png** ||https://a.com/spoiler.png|| _https://a.com/it.png_"), [
		"https://a.com/bold.png",
		"https://a.com/spoiler.png",
		"https://a.com/it.png",
	]);
});

test("a link in <> is taken as written, trailing characters included", () => {
	assert.deepEqual(linksIn("<https://a.com/img?id=a_> <https://a.com/x~>"), ["https://a.com/img?id=a_", "https://a.com/x~"]);
});

test("sources are the image attachments, then the links that aren't attachments", () => {
	const { message: m } = message({
		content: "https://cdn.discordapp.com/a.png https://imgur.com/b.png",
		attachments: [
			{ url: "https://cdn.discordapp.com/a.png", name: "a.png", contentType: "image/png" },
			{ url: "https://cdn.discordapp.com/v.mp4", name: "v.mp4", contentType: "video/mp4" },
			{ url: "https://cdn.discordapp.com/u", name: "u", contentType: null },
		],
	});
	assert.deepEqual(
		memeSources(m).map((s) => [s.kind, s.url, s.index]),
		[
			["attachment", "https://cdn.discordapp.com/a.png", 1],
			["attachment", "https://cdn.discordapp.com/u", 2],
			["link", "https://imgur.com/b.png", 1],
		],
	);
});

// Formats

test("PNG, JPEG and GIF are stored as they are; WebP becomes PNG; anything else is refused", async () => {
	assert.deepEqual(await storableImage(PNG), { image: PNG, contentType: "image/png" });
	assert.deepEqual(await storableImage(JPEG), { image: JPEG, contentType: "image/jpeg" });
	assert.deepEqual(await storableImage(GIF), { image: GIF, contentType: "image/gif" });
	const webp = await new Bun.Image(PNG).webp({ lossless: true }).bytes();
	assert.equal(sniffImage(webp), "image/webp");
	const converted = await storableImage(webp);
	assert.ok(!("skip" in converted));
	assert.equal(converted.contentType, "image/png");
	assert.equal(sniffImage(converted.image), "image/png");
	assert.deepEqual(await storableImage(HTML), { skip: "ignore", reason: "not a PNG, JPEG, GIF or WebP image" });
	const huge = Buffer.concat([PNG, new Uint8Array(MAX_IMAGE_BYTES)]);
	assert.deepEqual(await storableImage(huge), { skip: "fail", reason: "it is over 8 MiB" });
});

// Downloads

test("only public addresses count as public", () => {
	for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1"])
		assert.equal(isPublicAddress(a), false, a);
	for (const a of ["::1", "::", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "nonsense"])
		assert.equal(isPublicAddress(a), false, a);
	for (const a of ["8.8.8.8", "162.159.128.233", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPublicAddress(a), true, a);
});

/**
 * Answers by the URL the request means (its Host header put back), and records it with the address the request
 * connected to and its TLS server name.
 */
function fakeFetch(responses: Record<string, () => Response>) {
	const fetched: string[] = [];
	const connections: { href: string; address: string; serverName?: string }[] = [];
	const fetcher = (async (target: URL, init: RequestInit & { tls?: { serverName?: string } }) => {
		assert.equal(init.redirect, "manual");
		const host = (init.headers as Record<string, string>).Host;
		const href = new URL(`${target.pathname}${target.search}`, `${target.protocol}//${host}`).href;
		fetched.push(href);
		connections.push({ href, address: target.hostname, serverName: init.tls?.serverName });
		const respond = responses[href];
		if (!respond) throw new Error(`unexpected fetch ${href}`);
		return respond();
	}) as unknown as typeof fetch;
	return { fetcher, fetched, connections };
}

const publicDns = async (host: string) => (host === "inside.example" ? ["192.168.0.5"] : ["93.184.215.14"]);

test("a download refuses private hosts, other schemes and redirects into the local network", async () => {
	const { fetcher, fetched } = fakeFetch({
		"https://a.example/x.png": () => new Response(null, { status: 302, headers: { location: "http://inside.example/secret.png" } }),
	});
	const download = guardedDownload(publicDns, fetcher);
	await assert.rejects(download("http://127.0.0.1/x.png"), /private address/);
	await assert.rejects(download("http://[::1]/x.png"), /private address/);
	await assert.rejects(download("http://inside.example/x.png"), /private address/);
	await assert.rejects(download("file:///etc/passwd"), /only http and https/);
	await assert.rejects(download("https://a.example/x.png"), /private address/);
	assert.deepEqual(fetched, ["https://a.example/x.png"]);
});

test("a download follows public redirects and stops at 8 MiB", async () => {
	const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
	const { fetcher } = fakeFetch({
		"https://a.example/r": () => new Response(null, { status: 301, headers: { location: "/x.png" } }),
		"https://a.example/x.png": () => new Response(PNG),
		"https://a.example/big": () => new Response(big, { headers: { "content-length": String(big.length) } }),
		"https://a.example/stream": () =>
			new Response(
				new ReadableStream({
					pull(c) {
						c.enqueue(new Uint8Array(1024 * 1024));
					},
				}),
			),
		"https://a.example/gone": () => new Response("no", { status: 404 }),
	});
	const download = guardedDownload(publicDns, fetcher);
	assert.deepEqual(Buffer.from(await download("https://a.example/r")), PNG);
	await assert.rejects(download("https://a.example/big"), /over 8 MiB/);
	await assert.rejects(download("https://a.example/stream"), /over 8 MiB/);
	await assert.rejects(download("https://a.example/gone"), /answered 404/);
});

// Bricktok storage

test("a red-gemmed message's images go in approved by rawb, submitted by the author, and the bot adds its red gem", async () => {
	const { sql, rows } = fakeMemesSql();
	const { message: m, reactions } = message({
		content: "lol https://i.imgur.com/cat.gif https://tenor.com/view/dance",
		attachments: [
			{ url: "https://cdn.discordapp.com/a/one.png", name: "one.png", contentType: "image/png" },
			{ url: "https://cdn.discordapp.com/a/two.jpg", name: "one.jpg", contentType: "image/jpeg" },
		],
	});
	const files = {
		"https://cdn.discordapp.com/a/one.png": PNG,
		"https://cdn.discordapp.com/a/two.jpg": JPEG,
		"https://i.imgur.com/cat.gif": GIF,
		"https://tenor.com/view/dance": HTML,
	};
	await quietly(() => storeBricktokMemes(sql, m, downloads(files)));
	assert.deepEqual(
		rows.map((r) => [r.path, r.contentType, r.sha256, r.submittedBy]),
		[
			["achaka_/1550000000000000001_one.png", "image/png", sha(PNG), "_achaka_"],
			["achaka_/1550000000000000001_one.jpg", "image/jpeg", sha(JPEG), "_achaka_"],
			["achaka_/1550000000000000001_cat.gif", "image/gif", sha(GIF), "_achaka_"],
		],
	);
	assert.deepEqual(reactions, [RED_GEM]);
});

test("two images whose names map to one path both go in", async () => {
	const { sql, rows } = fakeMemesSql();
	const { message: m } = message({
		attachments: [
			{ url: "https://cdn.discordapp.com/1", name: "meme.png", contentType: "image/png" },
			{ url: "https://cdn.discordapp.com/2", name: "meme.webp", contentType: "image/webp" },
		],
	});
	const webp = await new Bun.Image(PNG).resize(2, 2).webp().bytes();
	await quietly(() => storeBricktokMemes(sql, m, downloads({ "https://cdn.discordapp.com/1": PNG, "https://cdn.discordapp.com/2": webp })));
	assert.deepEqual(
		rows.map((r) => r.path),
		["achaka_/1550000000000000001_meme.png", "achaka_/1550000000000000001_meme_2.png"],
	);
});

test("reacting again stores nothing new and still gets the bot's red gem", async () => {
	const { sql, rows } = fakeMemesSql();
	const files = { "https://cdn.discordapp.com/a/one.png": PNG };
	const att = [{ url: "https://cdn.discordapp.com/a/one.png", name: "one.png", contentType: "image/png" }];
	await quietly(() => storeBricktokMemes(sql, message({ attachments: att }).message, downloads(files)));
	const again = message({ attachments: att });
	await quietly(() => storeBricktokMemes(sql, again.message, downloads(files)));
	assert.equal(rows.length, 1);
	assert.deepEqual(again.reactions, [RED_GEM]);
});

test("an image already on Bricktok under another path is not stored again", async () => {
	const { sql, rows } = fakeMemesSql([{ path: "cats/old.png", image: PNG, contentType: "image/png", sha256: sha(PNG), submittedBy: "import" }]);
	const { message: m, reactions } = message({ content: "https://x.example/new.png" });
	const { logs } = await quietly(() => storeBricktokMemes(sql, m, downloads({ "https://x.example/new.png": PNG })));
	assert.equal(rows.length, 1);
	assert.deepEqual(reactions, [RED_GEM]);
	assert.ok(logs.some((l) => l.includes("already on Bricktok")));
});

test("a known image next to one that failed gets no red gem from the bot", async () => {
	const { sql } = fakeMemesSql([{ path: "cats/old.png", image: PNG, contentType: "image/png", sha256: sha(PNG), submittedBy: "import" }]);
	const { message: m, reactions } = message({ content: "https://x.example/new.png https://x.example/broken.png" });
	const { logs } = await quietly(() =>
		storeBricktokMemes(sql, m, downloads({ "https://x.example/new.png": PNG, "https://x.example/broken.png": new Error("the link answered 500") })),
	);
	assert.deepEqual(reactions, []);
	assert.ok(logs.some((l) => l.includes("skipped link 2 https://x.example/broken.png: the download failed: the link answered 500")));
});

test("a message with only non-image links stores nothing and gets no red gem from the bot", async () => {
	const { sql, rows } = fakeMemesSql();
	const { message: m, reactions } = message({ content: "https://tenor.com/view/dance" });
	await quietly(() => storeBricktokMemes(sql, m, downloads({ "https://tenor.com/view/dance": HTML })));
	assert.equal(rows.length, 0);
	assert.deepEqual(reactions, []);
});

test("a database failure is logged, not thrown", async () => {
	const sql = (async () => {
		throw new Error("connection refused");
	}) as unknown as SQL;
	const { message: m, reactions } = message({ content: "https://x.example/new.png" });
	const { logs } = await quietly(() => storeBricktokMemes(sql, m, downloads({ "https://x.example/new.png": PNG })));
	assert.deepEqual(reactions, []);
	assert.ok(
		logs.some((l) => l.includes("storing link 1 https://x.example/new.png as achaka_/1550000000000000001_new.png failed") && l.includes("connection refused")),
	);
});

test("a failed red gem and a missing database are logged, not thrown", async () => {
	const { sql } = fakeMemesSql();
	const { message: m } = message({ content: "https://x.example/new.png" });
	m.react = async () => {
		throw new Error("Missing Permissions");
	};
	const { logs } = await quietly(() => storeBricktokMemes(sql, m, downloads({ "https://x.example/new.png": PNG })));
	assert.ok(logs.some((l) => l.includes("adding the bot's red gem failed")));
	const none = await quietly(() => storeBricktokMemes(null, m, downloads({})));
	assert.ok(none.logs.some((l) => l.includes("PGHOST unset")));
});

test("a path already holding a different image is a failure, not a red gem", async () => {
	const { sql, rows } = fakeMemesSql([
		{ path: "achaka_/1550000000000000001_new.png", image: JPEG, contentType: "image/jpeg", sha256: sha(JPEG), submittedBy: "_achaka_" },
	]);
	const { message: m, reactions } = message({ content: "https://x.example/new.png" });
	const { logs } = await quietly(() => storeBricktokMemes(sql, m, downloads({ "https://x.example/new.png": PNG })));
	assert.equal(rows.length, 1);
	assert.deepEqual(reactions, []);
	assert.ok(logs.some((l) => l.includes("already holds a different image")));
});

test("a slow DNS lookup counts against the download's time", async () => {
	const { fetcher, fetched } = fakeFetch({});
	const download = guardedDownload(() => new Promise(() => {}), fetcher, 50);
	await assert.rejects(download("https://slow.example/x.png"), (e: Error) => e.name === "TimeoutError");
	assert.deepEqual(fetched, []);
});

test("a bare link keeps trailing characters nothing opened before it", () => {
	assert.deepEqual(linksIn("https://a.com/img?id=a_ and https://en.wikipedia.org/wiki/Cat_(animal) and [pic](https://a.com/m.png)."), [
		"https://a.com/img?id=a_",
		"https://en.wikipedia.org/wiki/Cat_(animal)",
		"https://a.com/m.png",
	]);
});

test("log lines show a source's kind, index, host and path, never its query or user info", () => {
	assert.equal(
		sourceLabel({ url: "https://cdn.discordapp.com/attachments/1/2/cat.png?ex=1&is=2&hm=secret", name: "cat.png", kind: "attachment", index: 1 }),
		"attachment 1 https://cdn.discordapp.com/attachments/1/2/cat.png",
	);
	assert.equal(sourceLabel({ url: "https://user:pw@x.example/a.png?token=t", name: null, kind: "link", index: 2 }), "link 2 https://x.example/a.png");
});

test("the same reaction stored twice at once counts as already there, not as a path conflict", async () => {
	const path = "achaka_/1550000000000000001_new.png";
	const { sql, rows } = fakeMemesSql([], [{ path, image: PNG, contentType: "image/png", sha256: sha(PNG), submittedBy: "_achaka_" }]);
	const { message: m, reactions } = message({ content: "https://x.example/new.png" });
	const { logs } = await quietly(() => storeBricktokMemes(sql, m, downloads({ "https://x.example/new.png": PNG })));
	assert.equal(rows.length, 1);
	assert.deepEqual(reactions, [RED_GEM]);
	assert.ok(logs.some((l) => l.includes("is already on Bricktok")));
});

test("a download connects to the address it checked, keeping the host name for HTTP and TLS", async () => {
	let lookups = 0;
	// A rebinding host: public on the first lookup, private on any later one.
	const rebinding = async () => (lookups++ === 0 ? ["2606:4700::6810:84e5", "104.16.132.229"] : ["127.0.0.1"]);
	const { fetcher, connections } = fakeFetch({ "https://memes.example/x.png": () => new Response(PNG) });
	assert.deepEqual(Buffer.from(await guardedDownload(rebinding, fetcher)("https://memes.example/x.png")), PNG);
	assert.equal(lookups, 1);
	assert.deepEqual(connections, [{ href: "https://memes.example/x.png", address: "104.16.132.229", serverName: "memes.example" }]);
});

test("a pinned https request checks the certificate against the original host", () => {
	const { target, init } = pinnedRequest(new URL("https://memes.example:8443/a.png?x=1"), "2606:4700::1");
	assert.equal(target.href, "https://[2606:4700::1]:8443/a.png?x=1");
	assert.deepEqual(init.headers, { Host: "memes.example:8443" });
	const tls = (init as { tls: { serverName: string; checkServerIdentity: (h: string, c: object) => Error | undefined } }).tls;
	assert.equal(tls.serverName, "memes.example");
	const cert = { subject: { CN: "other.example" }, subjectaltname: "DNS:other.example" };
	assert.ok(tls.checkServerIdentity("2606:4700::1", cert) instanceof Error);
	assert.equal(tls.checkServerIdentity("2606:4700::1", { subject: { CN: "memes.example" }, subjectaltname: "DNS:memes.example" }), undefined);
	const plain = pinnedRequest(new URL("http://memes.example/a.png"), "93.184.215.14");
	assert.equal(plain.target.href, "http://93.184.215.14/a.png");
	assert.equal("tls" in plain.init, false);
});
