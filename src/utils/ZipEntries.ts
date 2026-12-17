/** Lists the file names in a zip (or jar) from its central directory. Zip64 archives are not supported. */
export function zipEntries(zip: Uint8Array): string[] {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	// The end-of-central-directory record is 22 bytes plus a comment of up to 65,535 bytes.
	let end = -1;
	for (let offset = zip.length - 22; offset >= Math.max(0, zip.length - 22 - 0xffff); offset--) {
		if (view.getUint32(offset, true) === 0x06054b50) {
			end = offset;
			break;
		}
	}
	if (end < 0) throw new Error("Not a zip archive");
	const count = view.getUint16(end + 10, true);
	const offset = view.getUint32(end + 16, true);
	if (count === 0xffff || offset === 0xffffffff) throw new Error("Zip64 archives are not supported");
	const names: string[] = [];
	const decoder = new TextDecoder();
	let position = offset;
	for (let index = 0; index < count; index++) {
		if (position + 46 > zip.length || view.getUint32(position, true) !== 0x02014b50) throw new Error("Corrupt zip central directory");
		const nameLength = view.getUint16(position + 28, true);
		const extraLength = view.getUint16(position + 30, true);
		const commentLength = view.getUint16(position + 32, true);
		if (position + 46 + nameLength > zip.length) throw new Error("Corrupt zip central directory");
		names.push(decoder.decode(zip.subarray(position + 46, position + 46 + nameLength)));
		position += 46 + nameLength + extraLength + commentLength;
	}
	return names;
}

/** SneakyDB migration scripts in a plugin jar (`db/migrations/V<number>__<name>.sql`). */
export function migrationScripts(jar: Uint8Array): string[] {
	return zipEntries(jar).filter((name) => /^db\/migrations\/V[^/]*\.sql$/.test(name));
}
