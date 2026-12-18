import {
	type AutocompleteInteraction,
	type ApplicationCommandOptionChoiceData,
	type ChatInputCommandInteraction,
	type Client,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
} from "discord.js";
import { type Commit, ConflictError, type LomRelease, lomReleaseFromEnv } from "../utils/LomRelease.js";
import { mavenOptions } from "../utils/PluginDeployment.js";
import { migrationScripts } from "../utils/ZipEntries.js";
import { StagingMaven } from "./maven.js";
import { type Edit, type Entry, findEntry, IN_HOUSE, parsePluginList, removeEntry, setVersion, THIRD_PARTY } from "./pluginList.js";
import { commitLink, followRun, runLink, runStatus } from "./runs.js";

const RAWBTV = "391355330241757205";
const PLUGIN_LIST = "plugins.txt";
const ATTEMPTS = 5;
const STAGING_OVERLAY = "servers/staging.txt";
/** Changes a bulk update lists in its public message; the commit lists all of them. */
const MAX_LISTED = 20;
const AUTOCOMPLETE_TIMEOUT = 2_500;
const LIST_TTL = 60_000;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,99}$/;
const MIGRATION_POLICY = "team-development-policy `policy/database-migrations.md`";

export const data = [
	new SlashCommandBuilder()
		.setName("staging")
		.setDescription("Draft changes to Staging's plugin jars, then commit them to lom-release in one go")
		.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
		.addSubcommand((command) =>
			command
				.setName("set")
				.setDescription("Draft: set a plugin to a published version, or add an in-house plugin")
				.addStringOption((option) => option.setName("plugin").setDescription("Plugin").setRequired(true).setAutocomplete(true))
				.addStringOption((option) => option.setName("version").setDescription("Published version").setRequired(true).setAutocomplete(true)),
		)
		.addSubcommand((command) => command.setName("update").setDescription("Draft: every plugin Staging runs at its newest published version"))
		.addSubcommand((command) =>
			command
				.setName("remove")
				.setDescription("Draft: remove an in-house plugin")
				.addStringOption((option) => option.setName("plugin").setDescription("In-house plugin").setRequired(true).setAutocomplete(true)),
		)
		.addSubcommand((command) => command.setName("commit").setDescription("Commit your draft to lom-release; Staging restarts once"))
		.addSubcommand((command) => command.setName("discard").setDescription("Drop your draft"))
		.addSubcommand((command) =>
			command
				.setName("status")
				.setDescription("Show your draft and the latest Staging run, and optionally a plugin's line")
				.addStringOption((option) => option.setName("plugin").setDescription("Plugin").setAutocomplete(true)),
		),
];

/** A request the command turns down; its message is shown as is. */
class Refusal extends Error {}

type Github = Pick<LomRelease, "file" | "write" | "overlays" | "runs" | "run" | "jobs" | "jobLog">;
type Maven = Pick<StagingMaven, "inHouseArtifacts" | "versions" | "deploymentTypes" | "jar">;
type Target = { group: string; artifact: string; entry?: Entry };
/** Edits the bot's public message with its own token; the interaction token expires after 15 minutes. */
export type MessageEditor = (content: string) => Promise<void>;
export type StagingDeps = {
	github?: Github;
	maven: () => Maven;
	follow?: (github: Github, sha: string, update: MessageEditor) => Promise<void>;
	editor?: (client: Client, channelId: string, messageId: string) => MessageEditor;
};
/** The edit to plugins.txt for its current text, with the commit message's first line. */
type Change = (text: string) => Subject | undefined;
/** `details` list each change for the commit message body; `warnings` go into the public message. */
type Subject = Edit & { subject: string; details?: string[]; warnings?: string[] };
/**
 * One drafted change: a version to set (or add), or a removal when `version` is undefined. `versions` are the artifact's
 * published versions, for the downgrade check against the list at commit time; `warnings` were found when drafting.
 */
export type Planned = { group: string; artifact: string; version?: string; versions?: string[]; warnings?: string[] };

const DOWNGRADE = "A jar older than the database migrations it already recorded refuses to start, so the run's health check may fail.";

function key(item: { group: string; artifact: string }): string {
	return `${item.group}:${item.artifact}`;
}

/**
 * Applies a draft to the current plugins.txt as one edit. Changes the file already has are left out; a third-party plugin
 * removed from the list meanwhile is not added back. Undefined when nothing changes.
 */
export function applyDraft(text: string, draft: Planned[]): Subject | undefined {
	let next = text;
	const details: string[] = [];
	const warnings: string[] = [];
	for (const planned of draft) {
		if (planned.version === undefined) {
			const edit = removeEntry(next, planned.group, planned.artifact);
			if (!edit) continue;
			next = edit.text;
			details.push(`Remove ${planned.artifact}`);
			continue;
		}
		if (planned.group === THIRD_PARTY && !findEntry(next, planned.group, planned.artifact)) continue;
		const edit = setVersion(next, planned.group, planned.artifact, planned.version);
		if (!edit) continue;
		next = edit.text;
		details.push(edit.previous === undefined ? `Add ${planned.artifact} ${planned.version}` : `${planned.artifact} ${edit.previous} → ${planned.version}`);
		if (isDowngrade(planned.versions ?? [], edit.previous, planned.version)) warnings.push(`⚠️ **Downgrade of ${planned.artifact}.** ${DOWNGRADE}`);
		warnings.push(...(planned.warnings ?? []));
	}
	if (!details.length) return;
	return { text: next, details, warnings, subject: details.length === 1 ? details[0] : `${details.length} plugin changes` };
}

/** The draft as list lines, capped for Discord. */
function draftLines(draft: Planned[], list: string): string[] {
	const entries = new Map(parsePluginList(list).map((entry) => [key(entry), entry.version]));
	const lines = draft.slice(0, MAX_LISTED).map((planned) => {
		const current = entries.get(key(planned));
		if (planned.version === undefined) return `- Remove ${planned.artifact}`;
		return current === undefined ? `- Add ${planned.artifact} ${planned.version}` : `- ${planned.artifact} ${current} → ${planned.version}`;
	});
	if (draft.length > MAX_LISTED) lines.push(`- …and ${draft.length - MAX_LISTED} more`);
	return lines;
}

function editor(client: Client, channelId: string, messageId: string): MessageEditor {
	return async (content) => {
		const channel = await client.channels.fetch(channelId);
		if (!channel?.isTextBased()) throw new Error("The Staging message's channel is gone");
		await channel.messages.edit(messageId, { content: fit(content), allowedMentions: { parse: [] } });
	};
}

/** Discord caps message content at 2,000 characters. */
function fit(content: string): string {
	return content.length > 2000 ? `${content.slice(0, 1999)}…` : content;
}

function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Timed out")), ms);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/**
 * Commits a change to plugins.txt on main. On a conflict it reads the file again and re-applies the change, which is
 * idempotent: undefined means the file already says what was asked.
 */
export async function commitChange(
	github: Pick<Github, "file" | "write">,
	change: Change,
	body: string,
	pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<{ commit: Commit; edit: Subject } | undefined> {
	for (let attempt = 1; ; attempt++) {
		const file = await github.file(PLUGIN_LIST);
		const edit = change(file.text);
		if (!edit) return;
		try {
			const message = [edit.subject, ...((edit.details?.length ?? 0) > 1 ? ["", ...(edit.details ?? [])] : []), "", body].join("\n");
			return { commit: await github.write(PLUGIN_LIST, edit.text, file.sha, message), edit };
		} catch (error) {
			if (!(error instanceof ConflictError) || attempt >= ATTEMPTS) throw error;
		}
		// GitHub can serve the old file briefly after a competing commit.
		await pause(attempt * 1_000);
	}
}

/** True when `version` was published before `previous`; metadata lists versions in publish order. */
export function isDowngrade(versions: string[], previous: string | undefined, version: string): boolean {
	if (!previous) return false;
	const from = versions.indexOf(previous);
	const to = versions.indexOf(version);
	return from >= 0 && to >= 0 && to < from;
}

/** Autocomplete values are `group:artifact`; a hand-typed artifact name is looked up in the list. */
function resolve(text: string, value: string): Target {
	const entries = parsePluginList(text);
	const [first, second, ...rest] = value.trim().split(":");
	if (rest.length) throw new Refusal("Pick the plugin from the list.");
	if (second !== undefined) {
		if (first !== IN_HOUSE && first !== THIRD_PARTY) throw new Refusal("Pick the plugin from the list.");
		if (!NAME.test(second)) throw new Refusal("That is not a valid plugin name.");
		return { group: first, artifact: second, entry: findEntry(text, first, second) };
	}
	if (!NAME.test(first)) throw new Refusal("That is not a valid plugin name.");
	const exact = entries.filter((entry) => entry.artifact === first);
	const matches = exact.length ? exact : entries.filter((entry) => entry.artifact.toLowerCase() === first.toLowerCase());
	if (matches.length > 1) throw new Refusal(`More than one plugin is called ${first}; pick it from the list.`);
	if (matches.length) return { group: matches[0].group, artifact: matches[0].artifact, entry: matches[0] };
	return { group: IN_HOUSE, artifact: first };
}

function requester(interaction: ChatInputCommandInteraction): string {
	const member = interaction.member;
	const display = member && "displayName" in member ? member.displayName : (member?.nick ?? interaction.user.globalName ?? interaction.user.username);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Names go into a commit message; keep them on one line.
	const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
	return `Requested in Discord by ${clean(display)} (@${clean(interaction.user.username)}) via /staging.`;
}

function rank(choices: { name: string; value: string; key: string }[], typed: string): ApplicationCommandOptionChoiceData<string>[] {
	const query = typed.trim().toLowerCase();
	const matching = choices.filter((choice) => choice.key.toLowerCase().includes(query));
	const starts = matching.filter((choice) => choice.key.toLowerCase().startsWith(query));
	return [...starts, ...matching.filter((choice) => !starts.includes(choice))]
		.slice(0, 25)
		.map(({ name, value }) => ({ name: name.slice(0, 100), value: value.slice(0, 100) }));
}

export class StagingController {
	private list?: { at: number; text: Promise<string> };
	/** Each requester's drafted changes by `group:artifact`, in memory only: a bot restart drops them. */
	private drafts = new Map<string, Map<string, Planned>>();

	constructor(private deps: StagingDeps) {}

	/** plugins.txt for autocomplete, cached for a minute. Commands always read it fresh. */
	private cachedList(github: Github): Promise<string> {
		if (!this.list || Date.now() - this.list.at > LIST_TTL) {
			const text = github.file(PLUGIN_LIST).then((file) => file.text);
			this.list = { at: Date.now(), text };
			text.catch(() => {
				if (this.list?.text === text) this.list = undefined;
			});
		}
		return this.list.text;
	}

	async autocomplete(interaction: AutocompleteInteraction): Promise<void> {
		let choices: ApplicationCommandOptionChoiceData<string>[] = [];
		try {
			if (interaction.guildId === RAWBTV && this.deps.github) choices = await timeout(this.choices(interaction, this.deps.github), AUTOCOMPLETE_TIMEOUT);
		} catch {
			choices = [];
		}
		await interaction.respond(choices).catch(() => console.error("Staging: autocomplete response failed"));
	}

	private async choices(interaction: AutocompleteInteraction, github: Github): Promise<ApplicationCommandOptionChoiceData<string>[]> {
		const focused = interaction.options.getFocused(true);
		const subcommand = interaction.options.getSubcommand();
		const text = await this.cachedList(github);
		if (focused.name === "plugin") {
			const entries = parsePluginList(text).filter((entry) => subcommand !== "remove" || entry.group === IN_HOUSE);
			const choices = entries
				.sort((a, b) => a.artifact.toLowerCase().localeCompare(b.artifact.toLowerCase()))
				.map((entry) => ({
					name: `${entry.artifact} · ${entry.version}${entry.group === THIRD_PARTY ? " · third-party" : ""}`,
					value: `${entry.group}:${entry.artifact}`,
					key: entry.artifact,
				}));
			if (subcommand === "set") {
				const listed = new Set(entries.filter((entry) => entry.group === IN_HOUSE).map((entry) => entry.artifact));
				const unlisted = (
					await this.deps
						.maven()
						.inHouseArtifacts()
						.catch(() => [] as string[])
				).filter((name) => !listed.has(name) && NAME.test(name));
				choices.push(
					...unlisted
						.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
						.map((name) => ({ name: `${name} · not on the list (add)`, value: `${IN_HOUSE}:${name}`, key: name })),
				);
			}
			return rank(choices, focused.value);
		}
		if (focused.name !== "version") return [];
		const target = resolve(text, interaction.options.getString("plugin") ?? "");
		const versions = await this.deps.maven().versions(target.group, target.artifact);
		return rank(
			[...versions].reverse().map((version) => ({
				name: `${version}${version === target.entry?.version ? " (current)" : ""}`,
				value: version,
				key: version,
			})),
			focused.value,
		);
	}

	async command(interaction: ChatInputCommandInteraction): Promise<void> {
		// Discord authorizes slash command delivery, including server command permission overrides.
		if (interaction.guildId !== RAWBTV) {
			await interaction.reply({ content: "This command is only available in the RAWBTV server.", flags: MessageFlags.Ephemeral });
			return;
		}
		const github = this.deps.github;
		if (!github) {
			await interaction.reply({
				content: "Configuration error: GITHUB_TOKEN is not set, so Mother Mouse can't read or change lom-release.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		const subcommand = interaction.options.getSubcommand();
		try {
			if (subcommand === "status") await interaction.editReply({ content: fit(await this.status(interaction, github)), allowedMentions: { parse: [] } });
			else if (subcommand === "set") await this.set(interaction, github);
			else if (subcommand === "remove") await this.remove(interaction, github);
			else if (subcommand === "update") await this.update(interaction, github);
			else if (subcommand === "commit") await this.commit(interaction, github);
			else if (subcommand === "discard") {
				const count = this.drafts.get(interaction.user.id)?.size ?? 0;
				this.drafts.delete(interaction.user.id);
				await interaction.editReply(count ? `Dropped your draft (${count} change${count === 1 ? "" : "s"}).` : "Your draft is empty.");
			}
		} catch (error) {
			const reason =
				error instanceof ConflictError ? "plugins.txt kept changing; try again" : ((error as Error)?.message ?? "unexpected error").replace(/\.$/, "");
			const content =
				error instanceof Refusal
					? error.message
					: `${subcommand === "status" ? "Staging's status could not be read" : subcommand === "commit" ? "Nothing was committed; your draft is kept" : "Your draft is unchanged"}: ${reason}.`;
			if (!(error instanceof Refusal)) console.error(`Staging: /staging failed: ${(error as Error)?.message ?? "unexpected error"}`);
			await interaction.editReply({ content, allowedMentions: { parse: [] } }).catch(() => console.error("Staging: error reply failed"));
		}
	}

	private async set(interaction: ChatInputCommandInteraction, github: Github): Promise<void> {
		const maven = this.deps.maven();
		const version = interaction.options.getString("version", true).trim();
		const text = (await github.file(PLUGIN_LIST)).text;
		const target = resolve(text, interaction.options.getString("plugin", true));
		if (!target.entry && target.group === THIRD_PARTY)
			throw new Refusal(
				`${target.artifact} is not on the list. Adding a third-party plugin needs its jar uploaded first; uploading new third-party jars is an ops job.`,
			);
		if (!target.entry) {
			// Correct the case of a hand-typed name; Maven paths are case-sensitive.
			const published = (await maven.inHouseArtifacts()).find((name) => name.toLowerCase() === target.artifact.toLowerCase());
			if (!published) throw new Refusal(`${target.artifact} is neither on the list nor published as an in-house plugin.`);
			target.artifact = published;
		}
		const versions = await maven.versions(target.group, target.artifact, true);
		if (!versions.includes(version)) throw new Refusal(`${target.artifact} has no published version \`${version}\`.`);
		if (target.entry?.version === version) {
			// Setting a plugin back to the list's version takes it out of the draft.
			this.drafts.get(interaction.user.id)?.delete(key(target));
			await this.drafted(interaction, text, `${target.artifact} is already at \`${version}\` on the list, so it isn't in your draft.`);
			return;
		}
		const warnings: string[] = [];
		if (!target.entry) {
			if (!(await maven.deploymentTypes(target.artifact, version))?.includes("paper-plugin"))
				throw new Refusal(
					`${target.artifact} ${version} is not a Paper plugin (its POM's \`sneakyrp.deployment.type\` lacks \`paper-plugin\`), and Staging runs Paper.`,
				);
			warnings.push(await this.migrationWarning(maven, target.artifact, version));
		}
		this.draft(interaction).set(key(target), { group: target.group, artifact: target.artifact, version, versions, warnings: warnings.filter(Boolean) });
		const notes = [...warnings];
		if (isDowngrade(versions, target.entry?.version, version)) notes.unshift(`⚠️ **Downgrade.** ${DOWNGRADE}`);
		await this.drafted(interaction, text, ...notes);
	}

	private draft(interaction: ChatInputCommandInteraction): Map<string, Planned> {
		let draft = this.drafts.get(interaction.user.id);
		if (!draft) this.drafts.set(interaction.user.id, (draft = new Map()));
		return draft;
	}

	/** Replies privately with the requester's draft and any notes. */
	private async drafted(interaction: ChatInputCommandInteraction, list: string, ...notes: string[]): Promise<void> {
		const draft = [...(this.drafts.get(interaction.user.id)?.values() ?? [])];
		const lines = [...notes.filter(Boolean)];
		if (draft.length)
			lines.push(
				`**Your draft** (${draft.length}):`,
				...draftLines(draft, list),
				"`/staging commit` commits it in one go, so Staging restarts once; `/staging discard` drops it.",
			);
		else lines.push("Your draft is empty.");
		await interaction.editReply({ content: fit(lines.join("\n")), allowedMentions: { parse: [] } });
	}

	/** Commits the requester's draft as one commit; the draft is cleared once it is on main or already there. */
	private async commit(interaction: ChatInputCommandInteraction, github: Github): Promise<void> {
		const draft = [...(this.drafts.get(interaction.user.id)?.values() ?? [])];
		if (!draft.length) {
			await interaction.editReply("Your draft is empty. Draft changes with `/staging set`, `/staging remove` or `/staging update` first.");
			return;
		}
		const result = await commitChange(github, (text) => applyDraft(text, draft), requester(interaction));
		this.drafts.delete(interaction.user.id);
		if (!result) {
			await interaction.editReply("plugins.txt already says everything in your draft; nothing to commit. Your draft is cleared.");
			return;
		}
		const details = result.edit.details ?? [];
		const listed = details.length > 1 ? details.slice(0, MAX_LISTED).map((line) => `- ${line}`) : [];
		if (details.length > MAX_LISTED) listed.push(`- …and ${details.length - MAX_LISTED} more (see the commit)`);
		await this.announce(interaction, github, result.commit, result.edit.subject, [...listed, ...(result.edit.warnings ?? [])]);
	}

	private async migrationWarning(maven: Maven, artifact: string, version: string): Promise<string> {
		const schema = `an operator must create its schema in Staging's database first (${MIGRATION_POLICY}), or the plugin won't start.`;
		try {
			const scripts = migrationScripts(await maven.jar(artifact, version));
			if (!scripts.length) return "";
			return `⚠️ **Database.** ${artifact} uses SneakyDB migrations (${scripts.length} script${scripts.length === 1 ? "" : "s"}): ${schema}`;
		} catch {
			return `⚠️ **Database.** Mother Mouse couldn't read the jar to check for SneakyDB migrations. If ${artifact} uses them, ${schema}`;
		}
	}

	/** Drafts every plugin Staging runs (the list minus Staging's `disable` lines) at its newest published version. */
	private async update(interaction: ChatInputCommandInteraction, github: Github): Promise<void> {
		const maven = this.deps.maven();
		const [file, overlays] = await Promise.all([github.file(PLUGIN_LIST), github.overlays()]);
		const disabled = new Set(overlays.filter((overlay) => overlay.file === STAGING_OVERLAY).flatMap((overlay) => overlay.disabled));
		const entries = parsePluginList(file.text).filter((entry) => !disabled.has(`${entry.group}:${entry.artifact}`));
		const draft = this.draft(interaction);
		const newest = new Map<Entry, string[]>();
		const unchecked: string[] = [];
		// Bound Maven traffic: one metadata read per plugin.
		for (let offset = 0; offset < entries.length; offset += 10) {
			await Promise.all(
				entries.slice(offset, offset + 10).map(async (entry) => {
					const versions = await maven.versions(entry.group, entry.artifact, true).catch(() => [] as string[]);
					if (versions.length) newest.set(entry, versions);
					else unchecked.push(entry.artifact);
				}),
			);
		}
		let added = 0;
		const kept: string[] = [];
		for (const [entry, versions] of newest) {
			const version = versions.at(-1);
			if (!version || version === entry.version) continue;
			// A change already in the draft is an explicit choice; update doesn't override it.
			if (draft.has(key(entry))) kept.push(entry.artifact);
			else {
				draft.set(key(entry), { group: entry.group, artifact: entry.artifact, version, versions });
				added++;
			}
		}
		await this.drafted(
			interaction,
			file.text,
			added
				? `Drafted ${added} update${added === 1 ? "" : "s"} to the newest published version.`
				: "Every plugin Staging runs is at its newest published version.",
			kept.length ? `Kept your drafted ${kept.sort().join(", ")} as drafted.` : "",
			unchecked.length ? `Couldn't read the published versions of ${unchecked.sort().join(", ")}; they stay as they are.` : "",
		);
	}

	private async remove(interaction: ChatInputCommandInteraction, github: Github): Promise<void> {
		const text = (await github.file(PLUGIN_LIST)).text;
		const target = resolve(text, interaction.options.getString("plugin", true));
		if (!target.entry) {
			// Removing a plugin the draft adds takes the add out of the draft.
			const drafted = [...(this.drafts.get(interaction.user.id)?.values() ?? [])].find(
				(planned) => planned.version !== undefined && planned.artifact.toLowerCase() === target.artifact.toLowerCase(),
			);
			if (!drafted) throw new Refusal(`${target.artifact} is not on the list.`);
			this.drafts.get(interaction.user.id)?.delete(key(drafted));
			await this.drafted(interaction, text, `Took adding ${drafted.artifact} out of your draft.`);
			return;
		}
		if (target.group === THIRD_PARTY) throw new Refusal(`${target.artifact} is a third-party plugin; removing those is an ops job.`);
		const overlay = (await github.overlays()).find((item) => item.disabled.includes(key(target)));
		if (overlay)
			throw new Refusal(`\`${overlay.file}\` disables ${target.artifact}; removing it from the list would make that overlay invalid. That's an ops change.`);
		this.draft(interaction).set(key(target), { group: target.group, artifact: target.artifact });
		await this.drafted(interaction, text);
	}

	/** Posts the commit publicly, then edits that message with the Staging run's progress and outcome. */
	private async announce(interaction: ChatInputCommandInteraction, github: Github, commit: Commit, subject: string, warnings: string[]): Promise<void> {
		const header = [
			`**Staging:** \`${subject}\` committed as ${commitLink(commit.sha)}, requested by <@${interaction.user.id}>. Staging applies it next and restarts if anything on the server changes.`,
			...warnings.filter(Boolean),
		].join("\n");
		const initial = `${header}\n⏳ Waiting for the Apply to Staging run to start.`;
		// The deferred reply is ephemeral; editing it first makes the follow-up a separate, public message.
		await interaction.editReply(`Committed ${commitLink(commit.sha)}. The message below follows the Staging run.`);
		let message: { channelId: string; id: string };
		try {
			message = await interaction.followUp({ content: fit(initial), allowedMentions: { parse: [] } });
		} catch {
			await interaction.editReply(`Committed ${commitLink(commit.sha)}, but the public message could not be posted. Use \`/staging status\` to see the run.`);
			return;
		}
		const edit = (this.deps.editor ?? editor)(interaction.client, message.channelId, message.id);
		const follow = this.deps.follow ?? followRun;
		// Follow state lives in memory only; after a bot restart, /staging status shows the outcome.
		void follow(github, commit.sha, (status) => edit(`${header}\n${status}`)).catch(() =>
			console.error(`Staging: stopped following the run of ${commit.sha.slice(0, 7)}; its message could not be edited`),
		);
	}

	private async status(interaction: ChatInputCommandInteraction, github: Github): Promise<string> {
		const lines: string[] = [];
		const draft = [...(this.drafts.get(interaction.user.id)?.values() ?? [])];
		if (draft.length) lines.push(`**Your draft** (${draft.length}):`, ...draftLines(draft, (await github.file(PLUGIN_LIST)).text), "");
		const [run] = await github.runs({ per_page: "1" });
		if (!run) lines.push("No Apply to Staging run yet.");
		else {
			const subject = (run.head_commit?.message ?? "").split("\n")[0].slice(0, 200);
			lines.push(`Latest Apply to Staging: ${runLink(run)} on ${commitLink(run.head_sha)}${subject ? ` ${subject}` : ""}`);
			lines.push(await runStatus(github, run).catch((error) => `Its outcome could not be read (${(error as Error).message}). ${runLink(run)}`));
		}
		const plugin = interaction.options.getString("plugin");
		if (plugin) {
			const target = resolve((await github.file(PLUGIN_LIST)).text, plugin);
			lines.push("");
			lines.push(target.entry ? `On the list: \`${target.group}:${target.artifact}:${target.entry.version}\`` : `${target.artifact} is not on the list.`);
			try {
				const newest = (await this.deps.maven().versions(target.group, target.artifact, true)).at(-1);
				if (newest && newest !== target.entry?.version) lines.push(`Newest published version: \`${newest}\``);
				if (!newest) lines.push("No published version found in Maven.");
			} catch (error) {
				lines.push((error as Error).message);
			}
		}
		return lines.join("\n");
	}
}

export default function Staging(client: Client): void {
	let maven: StagingMaven | undefined;
	const controller = new StagingController({
		github: lomReleaseFromEnv(),
		maven: () => (maven ??= new StagingMaven(mavenOptions(process.env))),
	});
	client.on("interactionCreate", async (interaction) => {
		if (interaction.isChatInputCommand() && interaction.commandName === "staging") await controller.command(interaction);
		else if (interaction.isAutocomplete() && interaction.commandName === "staging") await controller.autocomplete(interaction);
	});
}
