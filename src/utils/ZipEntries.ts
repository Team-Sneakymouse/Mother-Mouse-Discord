import { inflateRawSync } from "node:zlib";

/** The end-of-central-directory record is 22 bytes plus a comment of up to 65,535 bytes. */
const END_MAX = 22 + 0xffff;
/** Far more than any plugin descriptor; a larger entry throws. */
const MAX_TEXT = 1024 * 1024;
type Entry = { name: string; method: number; compressed: number; offset: number };

/** Finds the end record in the zip's last bytes. */
function endRecord(tail: Uint8Array): { count: number; size: number; offset: number } {
	const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
	for (let end = tail.length - 22; end >= Math.max(0, tail.length - END_MAX); end--) {
		if (view.getUint32(end, true) !== 0x06054b50) continue;
		const count = view.getUint16(end + 10, true);
		const offset = view.getUint32(end + 16, true);
		if (count === 0xffff || offset === 0xffffffff) throw new Error("Zip64 archives are not supported");
		return { count, size: view.getUint32(end + 12, true), offset };
	}
	throw new Error("Not a zip archive");
}

function directoryEntries(directory: Uint8Array, count: number): Entry[] {
	const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
	const entries: Entry[] = [];
	const decoder = new TextDecoder();
	let position = 0;
	for (let index = 0; index < count; index++) {
		if (position + 46 > directory.length || view.getUint32(position, true) !== 0x02014b50) throw new Error("Corrupt zip central directory");
		const nameLength = view.getUint16(position + 28, true);
		const extraLength = view.getUint16(position + 30, true);
		const commentLength = view.getUint16(position + 32, true);
		if (position + 46 + nameLength > directory.length) throw new Error("Corrupt zip central directory");
		entries.push({
			name: decoder.decode(directory.subarray(position + 46, position + 46 + nameLength)),
			method: view.getUint16(position + 10, true),
			compressed: view.getUint32(position + 20, true),
			offset: view.getUint32(position + 42, true),
		});
		position += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

/** Lists the file names in a zip (or jar) from its central directory. Zip64 archives are not supported. */
export function zipEntries(zip: Uint8Array): string[] {
	const end = endRecord(zip);
	return directoryEntries(zip.subarray(Math.min(end.offset, zip.length)), end.count).map((entry) => entry.name);
}

/** Reads the bytes from `start` up to `end` (exclusive) of a zip that may be somewhere else. */
export type ReadRange = (start: number, end: number) => Promise<Uint8Array>;

/** The text of the first of `names` that the zip of `size` bytes holds; reads only the parts it needs. */
export async function zipText(read: ReadRange, size: number, names: string[]): Promise<{ name: string; text: string } | undefined> {
	if (size < 22) throw new Error("Not a zip archive");
	const tailStart = Math.max(0, size - END_MAX);
	const tail = await read(tailStart, size);
	// Small jars and most directories are in the tail already.
	const part: ReadRange = async (start, end) => (start >= tailStart ? tail.subarray(start - tailStart, end - tailStart) : read(start, Math.min(end, size)));
	const end = endRecord(tail);
	const entries = directoryEntries(await part(end.offset, end.offset + end.size), end.count);
	const entry = names.map((name) => entries.find((item) => item.name === name)).find((item) => item !== undefined);
	if (!entry) return;
	const header = await part(entry.offset, entry.offset + 30);
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	if (header.length < 30 || view.getUint32(0, true) !== 0x04034b50) throw new Error("Corrupt zip entry");
	// The local header's extra field may differ in length from the directory's.
	const start = entry.offset + 30 + view.getUint16(26, true) + view.getUint16(28, true);
	if (entry.compressed > MAX_TEXT) throw new Error("Zip entry is too large");
	const data = await part(start, start + entry.compressed);
	if (data.length !== entry.compressed) throw new Error("Corrupt zip entry");
	if (entry.method !== 0 && entry.method !== 8) throw new Error("Unsupported zip compression");
	return { name: entry.name, text: new TextDecoder().decode(entry.method === 8 ? inflateRawSync(data, { maxOutputLength: MAX_TEXT }) : data) };
}

/** SneakyDB migration scripts in a plugin jar (`db/migrations/V<number>__<name>.sql`). */
export function migrationScripts(jar: Uint8Array): string[] {
	return zipEntries(jar).filter((name) => /^db\/migrations\/V[^/]*\.sql$/.test(name));
}
