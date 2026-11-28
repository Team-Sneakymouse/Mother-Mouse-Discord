import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { SQL } from "bun";
import type { Message, PartialMessage } from "discord.js";

// Rawb's red gem on a message in the memes channel puts its images on Bricktok: rows in SneakyMobile's
// sneakymobile.memes, approved. The table's trigger notifies the Minecraft servers, which load the meme at once.
// See docs/bricktok-memes.md.

/** The Discord channel whose red-gemmed images go to Bricktok. */
export const MEME_CHANNEL_ID = "1548080815903350894";
/** sneakymobile.memes refuses bigger images. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PATH_LENGTH = 300;
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 20_000;

export type ContentType = "image/png" | "image/jpeg" | "image/gif";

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

export const NOT_AN_IMAGE = "not a PNG, JPEG, GIF or WebP image";

/** PNG, JPEG and GIF as they are; WebP as PNG (Bun.Image, first frame). Anything else: a reason to skip it. */
export async function storableImage(bytes: Uint8Array): Promise<{ image: Uint8Array; contentType: ContentType } | string> {
	const type = sniffImage(bytes);
	if (type == null) return NOT_AN_IMAGE;
	if (type !== "image/webp") return { image: bytes, contentType: type };
	let png: Uint8Array;
	try {
		png = await new Bun.Image(bytes).png().bytes();
	} catch (error) {
		return `the WebP could not be converted: ${error instanceof Error ? error.message : error}`;
	}
	return { image: png, contentType: "image/png" };
}

/**
 * The folder for a Discord user's memes. SneakyMobile never shows `admin/`, and skips folders starting with `_` or `.`,
 * so those go; anything but letters, digits, `_`, `-` and `.` becomes `_`, and `..` (refused in paths) becomes `.`.
 */
export function memeFolder(username: string, userId: string): string {
	let folder = username
		.replace(/[^A-Za-z0-9_.-]/g, "_")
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
	const base = (dot > 0 ? name.slice(0, dot) : name).replace(/[^A-Za-z0-9._-]/g, "_");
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
 * path; without one they are `link_<n>`, attachments `image_<n>`.
 */
export function memePath(folder: string, messageId: string, source: MemeSource, contentType: ContentType): string {
	const fallback = `${source.kind === "link" ? "link" : "image"}_${source.index}`;
	const name = source.kind === "link" ? nameFromUrl(source.url) : source.name;
	const { base, ext } = safeName(name ?? "", contentType);
	const prefix = `${folder}/${messageId}_`;
	const room = MAX_PATH_LENGTH - prefix.length - ext.length - 1;
	// The table refuses `..` anywhere in a path.
	return `${prefix}${(base ?? fallback).slice(0, room)}.${ext}`.replace(/\.{2,}/g, ".");
}

/** The http(s) links in a message's text, in order, once each. `<...>` (no embed) and trailing punctuation are dropped. */
export function linksIn(content: string): string[] {
	const links: string[] = [];
	for (const match of content.matchAll(/<?(https?:\/\/[^\s<>]+)>?/gi)) {
		const link = match[1].replace(/[)\].,!?;:'"*_~|]+$/, "");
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

/** Refuses anything but http(s) to a host whose every address is public. */
async function checkUrl(url: URL, resolve: Resolve): Promise<void> {
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("only http and https links");
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const addresses = isIP(host) ? [host] : await resolve(host);
	if (addresses.length === 0) throw new Error(`${host} has no address`);
	if (!addresses.every(isPublicAddress)) throw new Error(`${host} points at a private address`);
}

export type Download = (url: string) => Promise<Uint8Array>;

/**
 * The bytes at `url`: http(s) to public addresses only (redirects checked too, at most 3), at most 8 MiB, 20 s in all.
 * The address is checked before fetch resolves it again, as SneakyMobile's MemeUpload does.
 */
export function guardedDownload(resolve: Resolve = resolveHost, fetcher: typeof fetch = fetch): Download {
	return async (link) => {
		const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
		let url = new URL(link);
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			await checkUrl(url, resolve);
			const res = await fetcher(url, { redirect: "manual", signal, headers: { "User-Agent": "MotherMouse-Bricktok", Accept: "image/*" } });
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

/**
 * Stores `meme` approved by Rawb unless the table already has its bytes (under any path) or its path. True when it
 * went in, false when it was already there.
 */
export async function insertMeme(sql: SQL, meme: Meme, submittedBy: string): Promise<boolean> {
	const rows = await sql`
		insert into sneakymobile.memes (path, image, content_type, sha256, status, submitted_by, reviewed_by, reviewed_at)
		select ${meme.path}, ${meme.image}, ${meme.contentType}, ${meme.sha256}, 'approved', ${submittedBy}, 'rawb', now()
		where not exists (select 1 from sneakymobile.memes where sha256 = ${meme.sha256})
		on conflict (path) do nothing
		returning path`;
	return rows.length > 0;
}

type MemeMessage = Pick<Message, "id" | "attachments" | "content" | "react"> & { author: { id: string; username: string } };

/**
 * Puts the images of `message` on Bricktok and reacts ✅ when at least one went in, or when every image was there
 * already. Links that aren't images are ignored; every skipped image is logged. Never rejects: it runs in a Discord listener.
 */
export async function uploadMemes(sql: SQL | null, message: MemeMessage, download: Download = guardedDownload()): Promise<void> {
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
			const label = `${source.kind} ${source.url}`;
			try {
				const prepared = await storableImage(await download(source.url));
				if (prepared === NOT_AN_IMAGE) {
					console.log(`${what}: ignored ${label}: ${prepared}`);
					continue;
				}
				if (typeof prepared === "string") {
					failed++;
					console.log(`${what}: skipped ${label}: ${prepared}`);
					continue;
				}
				if (prepared.image.length > MAX_IMAGE_BYTES) {
					failed++;
					console.log(`${what}: skipped ${label}: it is over 8 MiB`);
					continue;
				}
				let path = memePath(folder, message.id, source, prepared.contentType);
				for (let n = 2; paths.has(path); n++) path = path.replace(/(_\d+)?(\.\w+)$/, `_${n}$2`);
				paths.add(path);
				const sha256 = createHash("sha256").update(prepared.image).digest("hex");
				if (await insertMeme(sql, { path, sha256, ...prepared }, message.author.username)) {
					added++;
					console.log(`${what}: stored ${label} as ${path}`);
				} else {
					known++;
					console.log(`${what}: ${label} is already on Bricktok (sha256 ${sha256} or path ${path})`);
				}
			} catch (error) {
				failed++;
				console.log(`${what}: skipped ${label}: ${error instanceof Error ? error.message : error}`);
			}
		}
		if (added > 0 || (known > 0 && failed === 0))
			await message.react("✅").catch((error) => console.error(`${what}: memes stored, but reacting ✅ failed`, error));
	} catch (error) {
		console.error(`${what}: storing the memes failed`, error);
	}
}

/** Whether a reacted message belongs to this feature. */
export function isMemeMessage(message: Message | PartialMessage): boolean {
	return message.channelId === MEME_CHANNEL_ID;
}
