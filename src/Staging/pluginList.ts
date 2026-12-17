// Pure edits of lom-release's plugins.txt. Every edit touches one line and leaves all other bytes as they were.

export const IN_HOUSE = "io.github.team-sneakymouse";
export const THIRD_PARTY = "com.sneakyrp.thirdparty";
export type Group = typeof IN_HOUSE | typeof THIRD_PARTY;
export type Entry = { group: string; artifact: string; version: string; line: number };
/** The edited text and the version the line had before, if any. */
export type Edit = { text: string; previous?: string };

/** `#` starts a comment anywhere on a line, like the release tool's parser. */
export function parsePluginList(text: string): Entry[] {
	const entries: Entry[] = [];
	text.split("\n").forEach((raw, line) => {
		const parts = raw.replace(/#.*/, "").trim().split(":");
		if (parts.length === 3 && parts.every(Boolean)) entries.push({ group: parts[0], artifact: parts[1], version: parts[2], line });
	});
	return entries;
}

export function findEntry(text: string, group: string, artifact: string): Entry | undefined {
	return parsePluginList(text).find((entry) => entry.group === group && entry.artifact === artifact);
}

/** Case-insensitive by artifact, the order plugins.txt keeps within a group. */
function before(a: string, b: string): boolean {
	return a.toLowerCase() < b.toLowerCase();
}

/**
 * Sets the artifact's version: replaces the coordinate on its line, or inserts a new line at its sorted place within its
 * group. Returns undefined when the line already has that version.
 */
export function setVersion(text: string, group: string, artifact: string, version: string): Edit | undefined {
	const lines = text.split("\n");
	const entries = parsePluginList(text);
	const current = entries.find((entry) => entry.group === group && entry.artifact === artifact);
	if (current) {
		if (current.version === version) return;
		// The coordinate comes before any comment on the line, so the first match is the coordinate.
		lines[current.line] = lines[current.line].replace(`${group}:${artifact}:${current.version}`, `${group}:${artifact}:${version}`);
		return { text: lines.join("\n"), previous: current.version };
	}
	const eol = text.includes("\r\n") ? "\r" : "";
	const line = `${group}:${artifact}:${version}${eol}`;
	const siblings = entries.filter((entry) => entry.group === group);
	const predecessor = siblings.filter((entry) => before(entry.artifact, artifact)).at(-1);
	let at: number;
	if (predecessor) at = predecessor.line + 1;
	else if (siblings.length) {
		// First in its group: go above the first entry and the comment lines directly above it.
		at = siblings[0].line;
		while (at > 0 && lines[at - 1].trim().startsWith("#")) at--;
	} else {
		// A group with no lines yet goes after the last entry, or at the end.
		at = entries.length ? entries[entries.length - 1].line + 1 : lines.length;
		if (at === lines.length && lines[at - 1] === "") at--;
	}
	lines.splice(at, 0, line);
	return { text: lines.join("\n") };
}

/** Deletes the artifact's line. Returns undefined when there is none. */
export function removeEntry(text: string, group: string, artifact: string): Edit | undefined {
	const current = findEntry(text, group, artifact);
	if (!current) return;
	const lines = text.split("\n");
	lines.splice(current.line, 1);
	return { text: lines.join("\n"), previous: current.version };
}
