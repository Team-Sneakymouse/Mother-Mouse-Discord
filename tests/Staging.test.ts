import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatInputCommandInteraction } from "discord.js";
import { commitChange, isDowngrade, StagingController, type StagingDeps } from "../src/Staging/index.ts";
import { StagingMaven, THIRD_PARTY_UNREADABLE } from "../src/Staging/maven.ts";
import { IN_HOUSE, removeEntry, setVersion, THIRD_PARTY } from "../src/Staging/pluginList.ts";
import { ConflictError, type Overlay } from "../src/utils/LomRelease.ts";
import type { Fetch } from "../src/utils/PluginDeployment.ts";
import { migrationScripts } from "../src/utils/ZipEntries.ts";

const LIST = [
	"# Shared plugin list. See README.md.",
	"",
	`${THIRD_PARTY}:dynmap:3.9 # map`,
	`${THIRD_PARTY}:luckperms:5.5.60`,
	`${IN_HOUSE}:CallBells:1`,
	"# misc keeps a comment",
	`${IN_HOUSE}:SneakyMisc:2026.12.17-aaa`,
	`${IN_HOUSE}:sneakyvariables:3`,
	"",
].join("\n");

test("setting a version changes only the coordinate on its line", () => {
	const crlf = LIST.replaceAll("\n", "\r\n");
	const edit = setVersion(crlf, THIRD_PARTY, "dynmap", "3.10");
	assert.equal(edit?.previous, "3.9");
	assert.equal(edit?.text, crlf.replace(`${THIRD_PARTY}:dynmap:3.9 # map`, `${THIRD_PARTY}:dynmap:3.10 # map`));
	assert.equal(setVersion(LIST, IN_HOUSE, "SneakyMisc", "2026.12.17-aaa"), undefined);
});

test("adding inserts at the case-insensitive sorted place in its group and keeps comments with their lines", () => {
	const lines = (text: string | undefined) => text?.split("\n");
	assert.deepEqual(lines(setVersion(LIST, IN_HOUSE, "sneakyfoo", "1")?.text)?.slice(4, 9), [
		`${IN_HOUSE}:CallBells:1`,
		`${IN_HOUSE}:sneakyfoo:1`,
		"# misc keeps a comment",
		`${IN_HOUSE}:SneakyMisc:2026.12.17-aaa`,
		`${IN_HOUSE}:sneakyvariables:3`,
	]);
	assert.deepEqual(lines(setVersion(LIST, IN_HOUSE, "Alpha", "1")?.text)?.slice(3, 6), [
		`${THIRD_PARTY}:luckperms:5.5.60`,
		`${IN_HOUSE}:Alpha:1`,
		`${IN_HOUSE}:CallBells:1`,
	]);
	assert.deepEqual(lines(setVersion(LIST, IN_HOUSE, "zzz", "1")?.text)?.slice(-3), [`${IN_HOUSE}:sneakyvariables:3`, `${IN_HOUSE}:zzz:1`, ""]);
});

test("removing deletes the one line and nothing else; removing an absent plugin changes nothing", () => {
	assert.equal(removeEntry(LIST, IN_HOUSE, "SneakyMisc")?.text, LIST.replace(`${IN_HOUSE}:SneakyMisc:2026.12.17-aaa\n`, ""));
	assert.equal(removeEntry(LIST, IN_HOUSE, "sneakyfoo"), undefined);
});

test("downgrades are versions published before the current one", () => {
	const versions = ["1", "3", "2"];
	assert.equal(isDowngrade(versions, "2", "3"), true);
	assert.equal(isDowngrade(versions, "3", "2"), false);
	assert.equal(isDowngrade(versions, "unknown", "1"), false);
	assert.equal(isDowngrade(versions, undefined, "1"), false);
});

/** plugins.txt on a fake main branch; `race` changes it once before the next write, like a concurrent commit. */
function repository(text = LIST, overlays: Overlay[] = []) {
	const state = { text, sha: "blob0", writes: [] as { text: string; message: string }[], race: undefined as ((text: string) => string) | undefined };
	const github = {
		async file() {
			return { text: state.text, sha: state.sha };
		},
		async write(_path: string, next: string, sha: string, message: string) {
			if (state.race) {
				state.text = state.race(state.text);
				state.sha = `${state.sha}+`;
				state.race = undefined;
			}
			if (sha !== state.sha) throw new ConflictError();
			state.text = next;
			state.sha = `blob${state.writes.length + 1}`;
			state.writes.push({ text: next, message });
			return { sha: `commit${state.writes.length}abcdef`, url: "https://github.com/commit" };
		},
		overlays: async () => overlays,
		runs: async () => [],
		run: async () => assert.fail("not followed in tests"),
		jobs: async () => [],
		jobLog: async () => "",
	};
	return { github, state };
}

test("a conflict re-reads plugins.txt and re-applies the change on top of the other commit", async () => {
	const { github, state } = repository();
	state.race = (text) => text.replace(":luckperms:5.5.60", ":luckperms:5.5.61");
	const result = await commitChange(
		github,
		(text) => {
			const edit = setVersion(text, IN_HOUSE, "SneakyMisc", "2");
			return edit && { ...edit, subject: `SneakyMisc ${edit.previous} → 2` };
		},
		"body",
		async () => {},
	);
	assert.equal(result?.edit.subject, "SneakyMisc 2026.12.17-aaa → 2");
	assert.equal(state.writes.length, 1);
	assert.equal(state.text, LIST.replace(":luckperms:5.5.60", ":luckperms:5.5.61").replace(":SneakyMisc:2026.12.17-aaa", ":SneakyMisc:2"));
	// Re-applying a change the file already has commits nothing.
	assert.equal(await commitChange(github, (text) => removeEntry(text, IN_HOUSE, "sneakyfoo") && assert.fail(), "body"), undefined);
});

test("commits give up after five conflicts", async () => {
	let writes = 0;
	const github = {
		file: async () => ({ text: LIST, sha: "sha" }),
		async write(): Promise<never> {
			writes++;
			throw new ConflictError();
		},
	};
	const change = (text: string) => ({ text: `${text}x`, subject: "x" });
	const pauses: number[] = [];
	await assert.rejects(
		commitChange(github, change, "body", async (ms) => void pauses.push(ms)),
		ConflictError,
	);
	assert.equal(writes, 5);
	assert.deepEqual(pauses, [1_000, 2_000, 3_000, 4_000]);
});

function command(subcommand: string, options: Record<string, string>) {
	const replies: unknown[] = [];
	const edits: unknown[] = [];
	const followUps: { content: string }[] = [];
	const interaction = {
		guildId: "391355330241757205",
		user: { id: "42", username: "dani", globalName: "Dani" },
		member: { displayName: "Dani D" },
		client: {},
		options: {
			getSubcommand: () => subcommand,
			getString: (name: string) => options[name] ?? null,
		},
		async reply(payload: unknown) {
			replies.push(payload);
		},
		async deferReply() {},
		async editReply(payload: unknown) {
			edits.push(payload);
		},
		async followUp(payload: { content: string }) {
			followUps.push(payload);
			return { channelId: "channel", id: "message" };
		},
	};
	return { interaction: interaction as unknown as ChatInputCommandInteraction, replies, edits, followUps };
}

const text = (payload: unknown) => (typeof payload === "string" ? payload : (payload as { content: string }).content);

function maven(versions: Record<string, string[]>, extra: Partial<ReturnType<StagingDeps["maven"]>> = {}): StagingDeps["maven"] {
	return () => ({
		inHouseArtifacts: async () => ["SneakyMisc", "SneakyFoo", "CallBells", "sneakyvariables"],
		versions: async (_group: string, artifact: string) => versions[artifact] ?? [],
		deploymentTypes: async () => ["paper-plugin"],
		jar: async () => assert.fail("only adds read the jar"),
		...extra,
	});
}

test("set drafts the change; commit commits it, posts it publicly with a downgrade warning and follows the run", async () => {
	const { github, state } = repository();
	const followed: string[] = [];
	const controller = new StagingController({
		github,
		maven: maven({ SneakyMisc: ["2026.12.16-old", "2026.12.17-aaa"] }),
		follow: async (_github, sha) => void followed.push(sha),
		editor: () => async () => {},
	});
	const set = command("set", { plugin: `${IN_HOUSE}:SneakyMisc`, version: "2026.12.16-old" });
	await controller.command(set.interaction);
	assert.equal(state.writes.length, 0);
	assert.match(text(set.edits.at(-1)), /Downgrade[\s\S]*Your draft\*\* \(1\):\n- SneakyMisc 2026\.12\.17-aaa → 2026\.12\.16-old/);
	const event = command("commit", {});
	await controller.command(event.interaction);
	assert.equal(state.writes.length, 1);
	assert.equal(state.writes[0].message, "SneakyMisc 2026.12.17-aaa → 2026.12.16-old\n\nRequested in Discord by Dani D (@dani) via /staging.");
	assert.equal(state.writes[0].text, LIST.replace(":SneakyMisc:2026.12.17-aaa", ":SneakyMisc:2026.12.16-old"));
	assert.equal(event.followUps.length, 1);
	assert.match(event.followUps[0].content, /`SneakyMisc 2026\.12\.17-aaa → 2026\.12\.16-old` committed as \[`commit1`\]/);
	assert.match(event.followUps[0].content, /Downgrade of SneakyMisc.*refuses to start/);
	assert.deepEqual(followed, ["commit1abcdef"]);
	// The draft is cleared once committed.
	const again = command("commit", {});
	await controller.command(again.interaction);
	assert.match(text(again.edits.at(-1)), /Your draft is empty/);
	assert.equal(state.writes.length, 1);
});

test("a draft collects several changes into one commit and can be discarded", async () => {
	const { github, state } = repository();
	const controller = new StagingController({
		github,
		maven: maven({ SneakyMisc: ["2026.12.17-aaa", "2026.12.18-bbb"], SneakyFoo: ["1"] }, { jar: async () => zip(["plugin.yml"]) }),
		follow: async () => {},
		editor: () => async () => {},
	});
	for (const [subcommand, options] of [
		["set", { plugin: "SneakyMisc", version: "2026.12.18-bbb" }],
		["set", { plugin: "SneakyFoo", version: "1" }],
		["remove", { plugin: "sneakyvariables" }],
	] as const)
		await controller.command(command(subcommand, options).interaction);
	const discard = command("discard", {});
	await controller.command(discard.interaction);
	assert.match(text(discard.edits.at(-1)), /Dropped your draft \(3 changes\)/);
	await controller.command(command("set", { plugin: "SneakyMisc", version: "2026.12.18-bbb" }).interaction);
	await controller.command(command("remove", { plugin: "sneakyvariables" }).interaction);
	const event = command("commit", {});
	await controller.command(event.interaction);
	assert.equal(state.writes.length, 1);
	assert.equal(
		state.writes[0].message,
		"2 plugin changes\n\nSneakyMisc 2026.12.17-aaa → 2026.12.18-bbb\nRemove sneakyvariables\n\nRequested in Discord by Dani D (@dani) via /staging.",
	);
	assert.equal(state.writes[0].text, LIST.replace(":SneakyMisc:2026.12.17-aaa", ":SneakyMisc:2026.12.18-bbb").replace(`${IN_HOUSE}:sneakyvariables:3\n`, ""));
	assert.match(event.followUps[0].content, /- SneakyMisc 2026\.12\.17-aaa → 2026\.12\.18-bbb\n- Remove sneakyvariables/);
});

test("set refuses unpublished versions, says when nothing changes, and leaves adding third-party plugins to ops", async () => {
	const cases: [Record<string, string>, RegExp][] = [
		[{ plugin: "SneakyMisc", version: "9.9" }, /no published version `9\.9`/],
		[{ plugin: "sneakymisc", version: "2026.12.17-aaa" }, /already at `2026\.12\.17-aaa` on the list, so it isn't in your draft/],
		[{ plugin: `${THIRD_PARTY}:worldedit`, version: "7" }, /uploading new third-party jars is an ops job/],
	];
	for (const [options, expected] of cases) {
		const { github, state } = repository();
		const event = command("set", options);
		await new StagingController({ github, maven: maven({ SneakyMisc: ["2026.12.17-aaa"] }) }).command(event.interaction);
		assert.match(text(event.edits.at(-1)), expected);
		assert.equal(state.writes.length, 0);
		assert.equal(event.followUps.length, 0);
	}
});

test("update drafts every plugin Staging runs at its newest version, keeping drafted choices", async () => {
	const { github, state } = repository(LIST, [{ file: "servers/staging.txt", server: "34ce83c2", disabled: [`${THIRD_PARTY}:dynmap`] }]);
	const versions: Record<string, string[]> = {
		dynmap: ["3.9", "3.10"],
		luckperms: ["5.5.60", "5.5.61"],
		CallBells: ["1", "2"],
		SneakyMisc: ["2026.12.17-aaa", "2026.12.18-bbb"],
	};
	const controller = new StagingController({
		github,
		maven: maven(
			{},
			{
				versions: async (_group, artifact) => {
					if (artifact === "sneakyvariables") throw new Error("Maven request failed (HTTP 500)");
					return versions[artifact] ?? [];
				},
			},
		),
		follow: async () => {},
		editor: () => async () => {},
	});
	await controller.command(command("set", { plugin: "CallBells", version: "1" }).interaction);
	await controller.command(command("remove", { plugin: "CallBells" }).interaction);
	const update = command("update", {});
	await controller.command(update.interaction);
	assert.match(
		text(update.edits.at(-1)),
		/Drafted 2 updates[\s\S]*Kept your drafted CallBells as drafted[\s\S]*Couldn't read the published versions of sneakyvariables/,
	);
	const event = command("commit", {});
	await controller.command(event.interaction);
	assert.equal(state.writes.length, 1);
	assert.equal(
		state.writes[0].text,
		LIST.replace(":luckperms:5.5.60", ":luckperms:5.5.61")
			.replace(":SneakyMisc:2026.12.17-aaa", ":SneakyMisc:2026.12.18-bbb")
			.replace(`${IN_HOUSE}:CallBells:1\n`, ""),
	);
	assert.equal(state.writes[0].message.split("\n")[0], "3 plugin changes");
});

/** A zip of empty stored entries, laid out as the format specifies: local headers, central directory, end record. */
function zip(names: string[]): Uint8Array {
	const encoded = names.map((name) => new TextEncoder().encode(name));
	const localSize = encoded.reduce((size, name) => size + 30 + name.length, 0);
	const centralSize = encoded.reduce((size, name) => size + 46 + name.length, 0);
	const bytes = new Uint8Array(localSize + centralSize + 22);
	const view = new DataView(bytes.buffer);
	let local = 0;
	let central = localSize;
	for (const name of encoded) {
		view.setUint32(local, 0x04034b50, true);
		view.setUint16(local + 26, name.length, true);
		bytes.set(name, local + 30);
		view.setUint32(central, 0x02014b50, true);
		view.setUint16(central + 28, name.length, true);
		view.setUint32(central + 42, local, true);
		bytes.set(name, central + 46);
		local += 30 + name.length;
		central += 46 + name.length;
	}
	view.setUint32(central, 0x06054b50, true);
	view.setUint16(central + 8, names.length, true);
	view.setUint16(central + 10, names.length, true);
	view.setUint32(central + 12, centralSize, true);
	view.setUint32(central + 16, localSize, true);
	return bytes;
}

test("migration scripts are found in a jar's central directory", () => {
	assert.deepEqual(migrationScripts(zip(["plugin.yml", "db/migrations/V001__init.sql", "db/migrations/README.md", "db/V002__x.sql"])), [
		"db/migrations/V001__init.sql",
	]);
	assert.deepEqual(migrationScripts(zip(["plugin.yml"])), []);
	assert.throws(() => migrationScripts(new Uint8Array([1, 2, 3])), /Not a zip/);
});

test("adding an in-house plugin with migrations warns that its schema must exist first", async () => {
	const { github, state } = repository();
	const controller = new StagingController({
		github,
		maven: maven({ SneakyFoo: ["1"] }, { jar: async () => zip(["db/migrations/V001__init.sql"]) }),
		follow: async () => {},
		editor: () => async () => {},
	});
	const set = command("set", { plugin: "sneakyfoo", version: "1" });
	await controller.command(set.interaction);
	assert.match(text(set.edits.at(-1)), /SneakyFoo uses SneakyDB migrations/);
	const event = command("commit", {});
	await controller.command(event.interaction);
	assert.equal(state.writes[0].message.split("\n")[0], "Add SneakyFoo 1");
	assert.match(state.writes[0].text, new RegExp(`${IN_HOUSE}:CallBells:1\n${IN_HOUSE}:SneakyFoo:1\n`));
	assert.match(event.followUps[0].content, /SneakyFoo uses SneakyDB migrations \(1 script\): an operator must create its schema/);
});

test("adding refuses a release that is not a Paper plugin", async () => {
	const { github, state } = repository();
	const event = command("set", { plugin: "SneakyFoo", version: "1" });
	await new StagingController({ github, maven: maven({ SneakyFoo: ["1"] }, { deploymentTypes: async () => ["velocity-plugin"] }) }).command(event.interaction);
	assert.match(text(event.edits.at(-1)), /not a Paper plugin/);
	assert.equal(state.writes.length, 0);
});

test("remove refuses third-party plugins and plugins an overlay disables", async () => {
	const overlays = [{ file: "servers/staging.txt", server: "34ce83c2", disabled: [`${IN_HOUSE}:sneakyvariables`] }];
	for (const [plugin, expected] of [
		["luckperms", /third-party plugin; removing those is an ops job/],
		["sneakyvariables", /`servers\/staging\.txt` disables sneakyvariables/],
	] as const) {
		const { github, state } = repository(LIST, overlays);
		const event = command("remove", { plugin });
		await new StagingController({ github, maven: maven({}) }).command(event.interaction);
		assert.match(text(event.edits.at(-1)), expected);
		assert.equal(state.writes.length, 0);
	}
});

test("without GITHUB_TOKEN /staging answers with a configuration error", async () => {
	const event = command("status", {});
	await new StagingController({ maven: maven({}) }).command(event.interaction);
	assert.match(text(event.replies[0]), /GITHUB_TOKEN is not set/);
});

test("an unreadable thirdparty repository is named, while in-house versions keep working", async () => {
	const request: Fetch = async (input) => {
		const url = String(input);
		if (url.includes("/thirdparty/")) return new Response("", { status: 401 });
		return new Response(
			"<metadata><versioning><versions><version>1</version><version>2-SNAPSHOT</version><version>3</version></versions></versioning></metadata>",
		);
	};
	const reader = new StagingMaven({}, request);
	await assert.rejects(reader.versions(THIRD_PARTY, "luckperms"), new RegExp(THIRD_PARTY_UNREADABLE.replace(".", "\\.")));
	assert.deepEqual(await reader.versions(IN_HOUSE, "SneakyMisc"), ["1", "3"]);
});
