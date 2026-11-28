import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import type { SQL } from "bun";
import type { Message, PartialMessage } from "discord.js";

// Rawb's red gem on a message in the memes channel puts its images on Bricktok: rows in SneakyMobile's
// sneakymobile.memes, approved. The table's trigger notifies the Minecraft servers, which load the meme at once.
// See docs/bricktok-memes.md.

/** The Discord channel whose red-gemmed images go to Bricktok. */
export const MEME_CHANNEL_ID = "1548080815903350894";
/** Rawb's red gem: his reaction approves a message's images, and the bot adds its own once they are on Bricktok. */
export const RED_GEM = "robRedGem:631970752576487463";
/** sneakymobile.memes refuses bigger images. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PATH_LENGTH = 300;
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 20_000;

export type ContentType = "image/png" | "image/jpeg" | "image/gif";
/** Characters a folder or file name may not keep: everything outside `A-Za-z0-9._-` becomes `_`. */
const UNSAFE_PATH_CHARS = /[^A-Za-z0-9._-]/g;

/** An image as found on the message, before it is downloaded. */
export type MemeSource = { url: string; name: string | null; kind: "attachment" | "link"; index: number };
/** An image ready for the table. */
export type Meme = { path: string; image: Uint8Array; contentType: ContentType; sha256: string };

/** What the bytes are, by their magic numbers; null for anything else. */
export function sniffImage(bytes: Uint8Array): ContentType | "image/webp" | null {
	const at = (i: number, ...b: number[]) => b.every((v, j) => bytes[i + j] === v);
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
	return null;
}

/**
 * What became of downloaded bytes: an image for the table, `ignore` for something that isn't an image (a link to a
 * web page), or `fail` for an image that can't be stored.
 */
export type Prepared = { image: Uint8Array; contentType: ContentType } | { skip: "ignore" | "fail"; reason: string };

/** PNG, JPEG and GIF as they are; WebP as PNG (Bun.Image, first frame); over 8 MiB fails; anything else is ignored. */
export async function storableImage(bytes: Uint8Array): Promise<Prepared> {
	const type = sniffImage(bytes);
	if (type == null) return { skip: "ignore", reason: "not a PNG, JPEG, GIF or WebP image" };
	let image = bytes;
	if (type === "image/webp") {
		try {
			image = await new Bun.Image(bytes).png().bytes();
		} catch (error) {
			return { skip: "fail", reason: `the WebP could not be converted: ${error instanceof Error ? error.message : error}` };
		}
	}
	if (image.length > MAX_IMAGE_BYTES) return { skip: "fail", reason: "it is over 8 MiB" };
	return { image, contentType: type === "image/webp" ? "image/png" : type };
}

/**
 * The folder for a Discord user's memes. SneakyMobile never shows `admin/`, and skips folders starting with `_` or `.`,
 * so those go; anything but letters, digits, `_`, `-` and `.` becomes `_`, and `..` (refused in paths) becomes `.`.
 */
export function memeFolder(username: string, userId: string): string {
	let folder = username
		.replace(UNSAFE_PATH_CHARS, "_")
		.replace(/\.{2,}/g, ".")
		.replace(/^[_.]+/, "")
		.slice(0, 64);
	if (folder === "") folder = `discord-${userId}`;
	if (folder.toLowerCase() === "admin") folder = `${folder}-user`;
	return folder;
}

/** Extensions each stored type may keep; the first is used when the name has none of them. */
const KEPT_EXTENSIONS: Record<ContentType, string[]> = { "image/png": ["png"], "image/jpeg": ["jpg", "jpeg"], "image/gif": ["gif"] };

/**
 * A file name split into a path-safe base and the extension for `contentType`. Like the hand backfill of 2026-11:
 * every character outside `A-Za-z0-9._-` becomes `_` and the extension is lowercased; it is kept when it matches the
 * stored type (`.JPEG` stays `.jpeg`), otherwise replaced (`.webp` stored as PNG becomes `.png`). Null base when
 * nothing but dots is left.
 */
function safeName(name: string, contentType: ContentType): { base: string | null; ext: string } {
	const dot = name.lastIndexOf(".");
	const given = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	const kept = KEPT_EXTENSIONS[contentType];
	const ext = kept.includes(given) ? given : kept[0];
	const base = (dot > 0 ? name.slice(0, dot) : name).replace(UNSAFE_PATH_CHARS, "_");
	return { base: /^\.*$/.test(base) ? null : base, ext };
}

/** The last segment of a link's path, decoded; null when it has none. */
function nameFromUrl(url: string): string | null {
	const segment = new URL(url).pathname.split("/").filter(Boolean).pop();
	if (!segment) return null;
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/**
 * `<folder>/<message id>_<name>.<ext>`, the extension matching the stored type. Links take their name from the URL
 * path; without one they are `link_<n>`, attachments `image_<n>`. `copy` > 1 (a second image of the message with the
 * same name) adds `_<copy>` to the name. The whole path stays within 300 characters.
 */
export function memePath(folder: string, messageId: string, source: MemeSource, contentType: ContentType, copy = 1): string {
	const fallback = `${source.kind === "link" ? "link" : "image"}_${source.index}`;
	const name = source.kind === "link" ? nameFromUrl(source.url) : source.name;
	const { base, ext } = safeName(name ?? "", contentType);
	const prefix = `${folder}/${messageId}_`;
	const suffix = copy > 1 ? `_${copy}` : "";
	const room = MAX_PATH_LENGTH - prefix.length - suffix.length - ext.length - 1;
	// The table refuses `..` anywhere in a path.
	return `${prefix}${(base ?? fallback).slice(0, room)}${suffix}.${ext}`.replace(/\.{2,}/g, ".");
}

const CLOSERS: Record<string, string> = { "(": ")", "[": "]" };

/**
 * The http(s) links in a message's text, in order, once each. A link in `<...>` (no embed) is taken as written. A bare
 * one loses sentence punctuation at its end (`.` `,` `!` `?` `;` `:`) and the closing half of whatever opens right
 * before it: `**link**`, `||link||`, `_link_`, `(link)`, `[text](link)`. Anything else at the end is kept, so
 * `https://x/img?id=a_` stays as it is.
 */
export function linksIn(content: string): string[] {
	const links: string[] = [];
	for (const match of content.matchAll(/(<)?(https?:\/\/[^\s<>]+)(>)?/gi)) {
		const delimited = match[1] === "<" && match[3] === ">";
		let link = match[2];
		if (!delimited) {
			const opener = /[([*_~|'"]*$/.exec(content.slice(0, match.index))?.[0] ?? "";
			const closer = [...opener]
				.reverse()
				.map((c) => CLOSERS[c] ?? c)
				.join("");
			link = link.replace(/[.,!?;:]+$/, "");
			if (closer && link.endsWith(closer)) link = link.slice(0, -closer.length).replace(/[.,!?;:]+$/, "");
		}
		try {
			new URL(link);
		} catch {
			continue;
		}
		if (!links.includes(link)) links.push(link);
	}
	return links;
}

/** The images to look at: every image attachment (or one of unknown type), then every link in the text. */
export function memeSources(message: Pick<Message, "attachments" | "content">): MemeSource[] {
	const sources: MemeSource[] = [];
	let index = 0;
	for (const attachment of message.attachments.values()) {
		if (attachment.contentType && !attachment.contentType.startsWith("image/")) continue;
		sources.push({ url: attachment.url, name: attachment.name, kind: "attachment", index: ++index });
	}
	const attached = new Set(sources.map((s) => s.url));
	index = 0;
	for (const url of linksIn(message.content ?? "")) {
		if (!attached.has(url)) sources.push({ url, name: null, kind: "link", index: ++index });
	}
	return sources;
}

// Not this machine, the local network, the NetBird overlay (100.64.0.0/10) or anything else not on the internet.
const PRIVATE = new BlockList();
for (const [net, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 3],
] as const)
	PRIVATE.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
	["::", 127],
	["fc00::", 7],
	["fe80::", 10],
	["ff00::", 8],
	["64:ff9b::", 96],
	["2002::", 16],
] as const)
	PRIVATE.addSubnet(net, prefix, "ipv6");

/** False for loopback, private, link-local, CGNAT, multicast and other non-public addresses. */
export function isPublicAddress(address: string): boolean {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
	if (mapped) address = mapped[1];
	const family = isIP(address);
	if (family === 0) return false;
	return !PRIVATE.check(address, family === 4 ? "ipv4" : "ipv6");
}

export type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Rejects when `signal` aborts, so a slow DNS lookup counts against the download's time. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * Refuses anything but http(s) to a host whose every address is public, and gives the address to connect to (IPv4
 * first), so the connection goes where the check looked.
 */
async function checkUrl(url: URL, resolve: Resolve, signal: AbortSignal): Promise<string> {
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("only http and https links");
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const addresses = isIP(host) ? [host] : await abortable(resolve(host), signal);
	if (addresses.length === 0) throw new Error(`${host} has no address`);
	if (!addresses.every(isPublicAddress)) throw new Error(`${host} points at a private address`);
	return addresses.find((a) => isIP(a) === 4) ?? addresses[0];
}

/**
 * The request for `url` sent to `address` instead of whatever `fetch` would resolve: the Host header keeps the name,
 * and for https the TLS server name and certificate check stay on the original host.
 */
export function pinnedRequest(url: URL, address: string): { target: URL; init: RequestInit } {
	const target = new URL(url);
	target.hostname = isIP(address) === 6 ? `[${address}]` : address;
	const init: RequestInit & { tls?: object } = { headers: { Host: url.host } };
	if (url.protocol === "https:") {
		const name = url.hostname;
		init.tls = { serverName: name, checkServerIdentity: (_host: string, cert: PeerCertificate) => checkServerIdentity(name, cert) };
	}
	return { target, init };
}

export type Download = (url: string) => Promise<Uint8Array>;

/**
 * The bytes at `url`: http(s) to public addresses only (redirects checked too, at most 3), at most 8 MiB, 20 s in all
 * (DNS included). Each hop connects to the address that was checked (see pinnedRequest), so a host can't swap in a
 * private address between the check and the connection.
 */
export function guardedDownload(resolve: Resolve = resolveHost, fetcher: typeof fetch = fetch, timeoutMs = DOWNLOAD_TIMEOUT_MS): Download {
	return async (link) => {
		const signal = AbortSignal.timeout(timeoutMs);
		let url = new URL(link);
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			const { target, init } = pinnedRequest(url, await checkUrl(url, resolve, signal));
			const res = await fetcher(target, {
				...init,
				redirect: "manual",
				signal,
				headers: { ...(init.headers as Record<string, string>), "User-Agent": "MotherMouse-Bricktok", Accept: "image/*" },
			});
			if (res.status >= 300 && res.status < 400) {
				await res.body?.cancel();
				const to = res.headers.get("location");
				if (!to) throw new Error("a redirect to nowhere");
				url = new URL(to, url);
				continue;
			}
			if (res.status !== 200) {
				await res.body?.cancel();
				throw new Error(`the link answered ${res.status}`);
			}
			if (Number(res.headers.get("content-length") ?? -1) > MAX_IMAGE_BYTES) {
				await res.body?.cancel();
				throw new Error("it is over 8 MiB");
			}
			const chunks: Uint8Array[] = [];
			let size = 0;
			for await (const chunk of res.body ?? []) {
				size += chunk.length;
				if (size > MAX_IMAGE_BYTES) throw new Error("it is over 8 MiB");
				chunks.push(chunk);
			}
			return Buffer.concat(chunks);
		}
		throw new Error("too many redirects");
	};
}

/** What insertMeme did: stored it, found its bytes already in the table, or found its path taken by other bytes. */
export type InsertOutcome = "stored" | "known" | "path taken";

/**
 * Stores `meme` approved by Rawb unless the table already has its bytes (under any path) or its path. One statement:
 * `known` is read from the snapshot before the insert, so it only sees rows that were there already.
 */
export async function insertMeme(sql: SQL, meme: Meme, submittedBy: string): Promise<InsertOutcome> {
	const [row] = await sql`
		with inserted as (
			insert into sneakymobile.memes (path, image, content_type, sha256, status, submitted_by, reviewed_by, reviewed_at)
			select ${meme.path}, ${meme.image}, ${meme.contentType}, ${meme.sha256}, 'approved', ${submittedBy}, 'rawb', now()
			where not exists (select 1 from sneakymobile.memes where sha256 = ${meme.sha256})
			on conflict (path) do nothing
			returning path
		)
		select exists (select 1 from inserted) as stored,
			exists (select 1 from sneakymobile.memes where sha256 = ${meme.sha256}) as known`;
	if (row.stored) return "stored";
	if (row.known) return "known";
	// The statement's snapshot can miss a row a concurrent insert (the same reaction delivered twice) committed while
	// ON CONFLICT waited for it; a fresh statement sees it.
	const [holder] = await sql`select sha256 from sneakymobile.memes where path = ${meme.path}`;
	return holder?.sha256 === meme.sha256 ? "known" : "path taken";
}

type MemeMessage = Pick<Message, "id" | "attachments" | "content" | "react"> & { author: { id: string; username: string } };

/**
 * Puts the images of `message` on Bricktok and adds the bot's red gem to Rawb's (the count goes to 2) when at least one
 * went in, or when every image was there already. Links that aren't images are ignored; every skipped image is logged.
 * Never rejects: it runs in a Discord listener.
 */
export async function storeBricktokMemes(sql: SQL | null, message: MemeMessage, download: Download = guardedDownload()): Promise<void> {
	const what = `BricktokMemes: message ${message.id}`;
	try {
		if (!sql) return console.error(`${what}: no PostgreSQL database (PGHOST unset); no memes stored`);
		const sources = memeSources(message);
		if (sources.length === 0) return;
		const folder = memeFolder(message.author.username, message.author.id);
		const paths = new Set<string>();
		let added = 0;
		let known = 0;
		let failed = 0;
		for (const source of sources) {
			const label = sourceLabel(source);
			let prepared: Prepared;
			try {
				prepared = await storableImage(await download(source.url));
			} catch (error) {
				failed++;
				console.log(`${what}: skipped ${label}: the download failed: ${error instanceof Error ? error.message : error}`);
				continue;
			}
			if ("skip" in prepared) {
				if (prepared.skip === "fail") failed++;
				console.log(`${what}: ${prepared.skip === "fail" ? "skipped" : "ignored"} ${label}: ${prepared.reason}`);
				continue;
			}
			let path = memePath(folder, message.id, source, prepared.contentType);
			for (let copy = 2; paths.has(path); copy++) path = memePath(folder, message.id, source, prepared.contentType, copy);
			paths.add(path);
			const sha256 = createHash("sha256").update(prepared.image).digest("hex");
			let outcome: InsertOutcome;
			try {
				outcome = await insertMeme(sql, { path, sha256, ...prepared }, message.author.username);
			} catch (error) {
				failed++;
				console.error(`${what}: storing ${label} as ${path} failed`, error);
				continue;
			}
			if (outcome === "stored") {
				added++;
				console.log(`${what}: stored ${label} as ${path}`);
			} else if (outcome === "known") {
				known++;
				console.log(`${what}: ${label} is already on Bricktok (sha256 ${sha256})`);
			} else {
				failed++;
				console.log(`${what}: skipped ${label}: ${path} already holds a different image`);
			}
		}
		if (added > 0 || (known > 0 && failed === 0))
			await message.react(RED_GEM).catch((error) => console.error(`${what}: memes stored, but adding the bot's red gem failed`, error));
	} catch (error) {
		console.error(`${what}: storing the memes failed`, error);
	}
}

/**
 * A source for log lines: the kind, the host and path of the URL, never its query or user info, which can carry
 * Discord's attachment signatures or a link's token.
 */
export function sourceLabel(source: MemeSource): string {
	let where: string;
	try {
		const url = new URL(source.url);
		where = `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		where = "(not a URL)";
	}
	return `${source.kind} ${source.index} ${where}`;
}

/** Whether a reacted message is in the memes channel. */
export function isInMemesChannel(message: Message | PartialMessage): boolean {
	return message.channelId === MEME_CHANNEL_ID;
}
