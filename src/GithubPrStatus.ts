import { isDeepStrictEqual } from "node:util";
import axios from "axios";
import { CronJob } from "cron";
import {
	ActionRowBuilder,
	type APIButtonComponent,
	type APIMessageTopLevelComponent,
	ApplicationCommandType,
	ButtonBuilder,
	type ButtonInteraction,
	ButtonStyle,
	type Client,
	ContainerBuilder,
	ContextMenuCommandBuilder,
	escapeMarkdown,
	type Message,
	type MessageContextMenuCommandInteraction,
	type MessageCreateOptions,
	MessageFlags,
	PermissionFlagsBits,
	SectionBuilder,
	SeparatorBuilder,
	SeparatorSpacingSize,
	TextDisplayBuilder,
	ThumbnailBuilder,
} from "discord.js";
import { z } from "zod";
import { devUpdateThread } from "./utils/DevUpdateThread.js";

const REFRESH_COMMAND = "Refresh PR status";
export const data = [new ContextMenuCommandBuilder().setType(ApplicationCommandType.Message).setName(REFRESH_COMMAND)];

export function createGithubApi(token: string) {
	return axios.create({
		baseURL: "https://api.github.com",
		timeout: 15000,
		maxRedirects: 0,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
}

export default function GithubPrStatus(client: Client, token = process.env.GITHUB_TOKEN, api?: GithubApi): CronJob | undefined {
	if (!token?.trim()) {
		console.error("GithubPrStatus: GITHUB_TOKEN missing; daily digest disabled.");
		return;
	}
	const github = api ?? createGithubApi(token);
	const readApi = { get: github.get.bind(github) };
	client.on("interactionCreate", (interaction) => {
		if (!interaction.isMessageContextMenuCommand() || interaction.commandName !== REFRESH_COMMAND) return;
		handleRefreshCommand(interaction, readApi).catch(() => console.error("GithubPrStatus: refresh interaction failed."));
	});
	if (github.put) {
		const mergeApi = { get: github.get.bind(github), put: github.put.bind(github) };
		client.on("interactionCreate", (interaction) => {
			if (!interaction.isButton() || !parseMergeId(interaction.customId)) return;
			handleMergeButton(interaction, mergeApi).catch(() => console.error("GithubPrStatus: merge interaction failed."));
		});
	}
	const run = createDigestRunner({
		collect: () => collectOpenPullRequests(github),
		send: (message) => sendToPrChannel(client, message),
		logError: (message) => console.error(message),
	});
	const job = CronJob.from({ cronTime: "0 0 12 * * *", onTick: () => oneAtATime(run), start: false, timeZone: "Etc/UTC", waitForCompletion: true });
	client.once("clientReady", () => job.start());
	return job;
}

/** Holds the daily digest and issue alerts. New PR alerts go to the dev update thread. */
const PR_CHANNEL = "808030927937994772";

async function prChannel(client: Client) {
	const channel = await client.channels.fetch(PR_CHANNEL);
	if (!channel?.isSendable()) throw new Error("PR channel is not sendable");
	return channel;
}

async function sendToPrChannel(client: Client, message: MessageCreateOptions) {
	return (await prChannel(client)).send(message);
}

let lastTask: Promise<unknown> = Promise.resolve();

/** Posting and editing PR rows is read-modify-write on whole messages, so it never overlaps. */
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
	const result = lastTask.then(task);
	lastTask = result.catch(() => {});
	return result;
}

function safeText(value: string, limit: number, escapes?: Parameters<typeof escapeMarkdown>[1]): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Strip controls and bidi overrides from untrusted GitHub text.
	const characters = Array.from(value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " "));
	return (
		escapeMarkdown(characters.slice(0, limit).join("").replace(/@/g, "@\u200b").replace(/</g, "‹").replace(/>/g, "›"), escapes) +
		(characters.length > limit ? "…" : "")
	);
}

// Components V2 limits: 40 components per message (nested ones included) and 4000 characters of text.
const MAX_COMPONENTS = 40;
const MAX_TEXT = 3900;
const HEADER_TEXT = 60;
const PULL_COMPONENTS = 3; // section + text display + button
const ORGANIZATION = "Team-Sneakymouse";
const MERGE_PREFIX = "ghpr-merge:";
const MERGE_ID = /^ghpr-merge:([A-Za-z0-9_.-]+)(~?):([0-9]+)$/;
const TECH_TEAM_ROLE = "816744626751799366";

// All state lives in the custom id, so buttons keep working across restarts. The organization is
// implied and a name that still does not fit in the 100-character limit is cut and marked with "~".
function parseMergeId(customId: string): { name: string; truncated: boolean; number: number } | undefined {
	const match = MERGE_ID.exec(customId);
	return match ? { name: match[1], truncated: match[2] === "~", number: Number(match[3]) } : undefined;
}

type PullRef = { repository: string; number: number };

function mergeId(pull: PullRef): string {
	const suffix = `:${pull.number}`;
	const budget = 100 - MERGE_PREFIX.length - suffix.length;
	const name = pull.repository.slice(pull.repository.indexOf("/") + 1);
	return MERGE_PREFIX + (name.length > budget ? `${name.slice(0, budget - 1)}~` : name) + suffix;
}

const pullKey = (pull: PullRef) => `${pull.repository.toLowerCase()}#${pull.number}`;

// Our PR reviewer posts as the bot's own GitHub account and starts every review and comment with a marker.
const REVIEWER = "MotherMouse";
const REVIEW_MARKER = /^<!-- pr-review (\{[^\n]*\}) -->/;
const reviewMarkerSchema = z.object({
	v: z.literal(1),
	verdict: z.enum(["pass", "block", "incomplete", "skipped", "failed"]),
	head: z.string().nullable(),
});
const reviewPostSchema = z.object({ user: z.object({ login: z.string() }).nullable(), body: z.string().nullish() });

/** The verdict in a review or comment; undefined unless our reviewer wrote it in a known format. */
export function reviewVerdict({ user, body }: z.infer<typeof reviewPostSchema>): z.infer<typeof reviewMarkerSchema> | undefined {
	const json = user?.login === REVIEWER && REVIEW_MARKER.exec(body ?? "")?.[1];
	if (!json) return;
	try {
		return reviewMarkerSchema.safeParse(JSON.parse(json)).data;
	} catch {
		return;
	}
}

// Only a review that was not submitted yet has no submitted_at.
const reviewSchema = reviewPostSchema.extend({ submitted_at: z.string().nullish() });
const commentSchema = reviewPostSchema.extend({ created_at: z.string() });

/**
 * Whether the PR's latest verdict blocks the commit it is at now. Pushes do not start another review, so
 * any other head commit is taken as the fix.
 */
async function isAdvisedAgainst(api: { get: GithubGet }, pull: PullRef & { head: { sha: string } }): Promise<boolean> {
	const reviews = await pages(api, `/repos/${pull.repository}/pulls/${pull.number}/reviews`, {}, reviewSchema);
	const comments = await pages(api, `/repos/${pull.repository}/issues/${pull.number}/comments`, {}, commentSchema);
	const latest = [
		...reviews.map((review) => ({ verdict: reviewVerdict(review), at: Date.parse(review.submitted_at ?? "") })),
		...comments.map((comment) => ({ verdict: reviewVerdict(comment), at: Date.parse(comment.created_at) })),
	]
		.filter(({ verdict, at }) => verdict && at)
		.sort((a, b) => b.at - a.at)[0]?.verdict;
	return latest?.verdict === "block" && latest.head === pull.head.sha;
}

const REVIEW_STATUS = "MotherMouse review";
// Reviews wait in line and take minutes. The limit keeps a missed event or an outage from blocking the button for good.
const REVIEW_LIMIT = 30 * 60 * 1000;
// The reviewer's latest status per commit. Fed by status events alone, so the token needs no access to commit statuses.
const reviewStatuses = new Map<string, { id: number; pending: boolean; since: number }>();

const commitKey = (repository: string, sha: string) => `${repository.toLowerCase()}@${sha}`;

function isInReview(pull: PullRef & { head: { sha: string } }): boolean {
	const status = reviewStatuses.get(commitKey(pull.repository, pull.head.sha));
	return !!status?.pending && Date.now() - status.since < REVIEW_LIMIT;
}

function pullButton(pull: PullRef & { draft: boolean; head: { sha: string }; advisedAgainst?: boolean }): ButtonBuilder {
	if (pull.draft) {
		return new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Open draft").setURL(`https://github.com/${pull.repository}/pull/${pull.number}`);
	}
	const button = new ButtonBuilder().setCustomId(mergeId(pull));
	// Still green: grey means the PR is done.
	if (isInReview(pull)) return button.setStyle(ButtonStyle.Success).setLabel("Merge (in review)").setDisabled(true);
	if (pull.advisedAgainst) return button.setStyle(ButtonStyle.Danger).setLabel("Merge anyway");
	return button.setStyle(ButtonStyle.Success).setLabel("Merge");
}

const DRAFT_PREFIX = "[DRAFT] ";
const DIGEST_HEADER = "**Daily open PRs";
const ALERT_HEADER = "**New pull request";
const ISSUE_HEADER = "**New issue";
const NO_MENTIONS = { parse: [], users: [], roles: [], repliedUser: false };

function pullText(pull: OpenPullRequest): string {
	return `${pull.draft ? DRAFT_PREFIX : ""}[#${pull.number}](https://github.com/${pull.repository}/pull/${pull.number}) ${safeText(pull.title, 300)} — ${safeText(pull.user?.login ?? "unknown author", 80)}`;
}

function pullSection(pull: OpenPullRequest, text = pullText(pull)): SectionBuilder {
	return new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text)).setButtonAccessory(pullButton(pull));
}

export function formatDigest(pulls: readonly OpenPullRequest[]): MessageCreateOptions[] {
	const sorted = [...pulls].sort((a, b) => (a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : a.number - b.number));
	const groups: { pull: OpenPullRequest; text: string; heading?: string }[][] = [];
	let components = 0;
	let length = 0;
	let repository = "";
	for (const pull of sorted) {
		const text = pullText(pull);
		const heading = `**${safeText(pull.repository, 160)}**`;
		let withHeading = repository !== pull.repository;
		const cost = (withHeading ? 1 : 0) + PULL_COMPONENTS;
		const textCost = (withHeading ? heading.length : 0) + text.length;
		// Never split a PR across messages; repeat the repository heading at the start of the next one.
		if (!groups.length || components + cost > MAX_COMPONENTS - 1 || length + textCost > MAX_TEXT - HEADER_TEXT) {
			groups.push([]);
			components = 0;
			length = 0;
			withHeading = true;
		}
		components += (withHeading ? 1 : 0) + PULL_COMPONENTS;
		length += (withHeading ? heading.length : 0) + text.length;
		repository = pull.repository;
		groups[groups.length - 1].push({ pull, text, heading: withHeading ? heading : undefined });
	}
	return groups.map((group, index) => {
		const components: (TextDisplayBuilder | SectionBuilder)[] = [
			new TextDisplayBuilder().setContent(`${DIGEST_HEADER} — Part ${index + 1}/${groups.length}**`),
		];
		for (const { pull, text, heading } of group) {
			if (heading) components.push(new TextDisplayBuilder().setContent(heading));
			components.push(pullSection(pull, text));
		}
		return { components, flags: MessageFlags.IsComponentsV2, allowedMentions: NO_MENTIONS };
	});
}

/** A single-PR message in the digest's row format, so the Merge button and refresh command work on it. */
export function formatPullRequestAlert(pull: OpenPullRequest): MessageCreateOptions {
	return {
		components: [new TextDisplayBuilder().setContent(`${ALERT_HEADER} in ${safeText(pull.repository, 160)}**`), pullSection(pull)],
		flags: MessageFlags.IsComponentsV2,
		allowedMentions: NO_MENTIONS,
	};
}

export function createDigestRunner(options: {
	collect: () => Promise<OpenPullRequest[]>;
	send: (message: MessageCreateOptions) => Promise<unknown>;
	logError: (message: string) => void;
}): () => Promise<void> {
	let running = false;
	return async () => {
		if (running) return;
		running = true;
		let stage = "collection";
		let sent = 0;
		let total = 0;
		try {
			// Collect and validate the entire snapshot before any Discord side effects.
			const messages = formatDigest(await options.collect());
			total = messages.length;
			stage = "delivery";
			for (const message of messages) {
				await options.send(message);
				sent++;
			}
		} catch {
			// Axios errors contain request headers (including the token); never log raw errors.
			options.logError(`GithubPrStatus: ${stage} failed (${sent}/${total} parts delivered); digest incomplete.`);
		} finally {
			running = false;
		}
	};
}

const repositorySchema = z.object({
	full_name: z
		.string()
		.max(160)
		.regex(/^Team-Sneakymouse\/[A-Za-z0-9_.-]+$/i),
});
const pullRequestSchema = z.object({
	number: z.number().int().positive(),
	title: z.string(),
	user: z.object({ login: z.string() }).nullable(),
	draft: z.boolean(),
	head: z.object({ sha: z.string() }),
});
export type OpenPullRequest = z.infer<typeof pullRequestSchema> & { repository: string; advisedAgainst?: boolean };

const pullRequestEventSchema = z.object({ action: z.string(), pull_request: pullRequestSchema, repository: repositorySchema });

/** Actions that change what a PR row shows. */
const ROW_ACTIONS = new Set(["closed", "reopened", "converted_to_draft", "ready_for_review", "edited", "synchronize"]);

/**
 * Handler for GitHub `pull_request` webhook events: returns how to announce a newly opened PR (except
 * Dependabot's) or update the rows of a changed one, or undefined for actions that do neither. Throws a
 * ZodError for malformed payloads.
 */
export function pullRequestAlert(client: Client, api: { get: GithubGet }) {
	return (payload: unknown): { send(): Promise<unknown> } | undefined => {
		const event = pullRequestEventSchema.parse(payload);
		const pull = { repository: event.repository.full_name, ...event.pull_request };
		if (ROW_ACTIONS.has(event.action)) return { send: () => updatePullRows(client, api, pull) };
		// Dependabot PRs still appear in the daily digest; they are just not announced one by one.
		if (event.action !== "opened" || pull.user?.login === "dependabot[bot]") return;
		// Formatted when posted, so a review that started meanwhile already blocks the button.
		return { send: () => oneAtATime(async () => (await devUpdateThread(client)).send(formatPullRequestAlert(pull))) };
	};
}

const statusEventSchema = z.object({
	id: z.number().int(),
	sha: z.string(),
	context: z.string(),
	state: z.string(),
	created_at: z.string(),
	sender: z.object({ login: z.string() }),
	repository: repositorySchema,
});

/**
 * Handler for GitHub `status` webhook events: blocks the Merge buttons of the PRs at a commit while our
 * reviewer has it in line or in review. Returns undefined for every other status. Throws a ZodError for
 * malformed payloads.
 */
export function reviewStatusAlert(client: Client, api: { get: GithubGet }) {
	return (payload: unknown): { send(): Promise<unknown> } | undefined => {
		const { repository, ...status } = statusEventSchema.parse(payload);
		if (status.context !== REVIEW_STATUS || status.sender.login !== REVIEWER) return;
		return {
			send: async () => {
				const key = commitKey(repository.full_name, status.sha);
				// Events can arrive out of order; an older "pending" must not block the button again.
				if (status.id > (reviewStatuses.get(key)?.id ?? 0)) {
					reviewStatuses.set(key, { id: status.id, pending: status.state === "pending", since: Date.parse(status.created_at) });
				}
				// The event names no PR.
				const pulls = await pages(api, `/repos/${repository.full_name}/pulls`, { state: "open" }, pullRequestSchema);
				for (const { number, head } of pulls) {
					if (head.sha === status.sha) await updatePullRows(client, api, { repository: repository.full_name, number });
				}
			},
		};
	};
}

const reviewEventSchema = z.object({
	review: reviewPostSchema,
	pull_request: z.object({ number: z.number().int().positive() }),
	repository: repositorySchema,
});

/**
 * Handler for GitHub `pull_request_review` webhook events: updates the PR's rows when our reviewer posts a
 * verdict. Returns undefined for every other review. Throws a ZodError for malformed payloads.
 */
export function reviewAlert(client: Client, api: { get: GithubGet }) {
	return (payload: unknown): { send(): Promise<unknown> } | undefined => {
		const { review, pull_request: pull, repository } = reviewEventSchema.parse(payload);
		if (!reviewVerdict(review)) return;
		return { send: () => updatePullRows(client, api, { repository: repository.full_name, number: pull.number }) };
	};
}

const commentEventSchema = z.object({
	issue: z.object({ number: z.number().int().positive(), pull_request: z.unknown().optional() }),
	comment: reviewPostSchema,
	repository: repositorySchema,
});

/**
 * Handler for GitHub `issue_comment` webhook events: our reviewer reports in a plain comment that it did not
 * review a PR. Returns undefined for every other comment. Throws a ZodError for malformed payloads.
 */
export function reviewCommentAlert(client: Client, api: { get: GithubGet }) {
	return (payload: unknown): { send(): Promise<unknown> } | undefined => {
		const { issue, comment, repository } = commentEventSchema.parse(payload);
		if (!issue.pull_request || !reviewVerdict(comment)) return;
		return { send: () => updatePullRows(client, api, { repository: repository.full_name, number: issue.number }) };
	};
}

const issueEventSchema = z.object({
	action: z.string(),
	issue: z.object({
		number: z.number().int().positive(),
		title: z.string(),
		body: z.string().nullish(),
		user: z.object({ login: z.string(), avatar_url: z.string().optional() }).nullable(),
		labels: z.array(z.object({ name: z.string() })).optional(),
	}),
	repository: repositorySchema,
});
export type OpenIssue = z.infer<typeof issueEventSchema>["issue"] & { repository: string };

const ISSUE_COLOR = 0x1f883d; // GitHub's "open issue" green
const EXCERPT_LENGTH = 300;
const MAX_LABELS = 5;
const AVATAR = /^https:\/\/avatars\.githubusercontent\.com\/[A-Za-z0-9/_.?=&-]+$/;
const EXCERPT_LINES = 8;
// Inline formatting renders as on GitHub. Headings would outgrow the card title and masked links hide
// where they lead, so those stay escaped; mentions and HTML are neutralised by safeText.
const EXCERPT_ESCAPES = {
	codeBlock: false,
	inlineCode: false,
	bold: false,
	italic: false,
	underline: false,
	strikethrough: false,
	spoiler: false,
	codeBlockContent: false,
	inlineCodeContent: false,
	heading: true,
	maskedLink: true,
};

/** The start of an issue body as a quote, without issue template comments; undefined when empty. */
export function issueExcerpt(body: string | null | undefined, limit = EXCERPT_LENGTH): string | undefined {
	const text = (body ?? "")
		.replace(/<!--[\s\S]*?(-->|$)/g, "")
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!text) return;
	const characters = Array.from(text);
	const lines = characters.slice(0, limit).join("").trimEnd().split("\n");
	const cut = characters.length > limit || lines.length > EXCERPT_LINES;
	return (
		lines
			.slice(0, EXCERPT_LINES)
			.map((line) => `> ${safeText(line, limit, EXCERPT_ESCAPES)}`)
			.join("\n") + (cut ? "…" : "")
	);
}

export function formatIssueAlert(issue: OpenIssue): MessageCreateOptions {
	const url = `https://github.com/${issue.repository}/issues/${issue.number}`;
	const labels = (issue.labels ?? []).slice(0, MAX_LABELS).map((label) => safeText(label.name, 40));
	if ((issue.labels?.length ?? 0) > MAX_LABELS) labels.push("…");
	const byline = `-# Opened by **${safeText(issue.user?.login ?? "unknown author", 80)}**${labels.length ? ` · ${labels.join(", ")}` : ""}`;
	const heading = [
		new TextDisplayBuilder().setContent(`-# ${ISSUE_HEADER.slice(2)} in ${safeText(issue.repository, 160)}`),
		new TextDisplayBuilder().setContent(`### #${issue.number} · ${safeText(issue.title, 200)}`),
		new TextDisplayBuilder().setContent(byline),
	];
	const card = new ContainerBuilder().setAccentColor(ISSUE_COLOR);
	const avatar = issue.user?.avatar_url;
	if (avatar && AVATAR.test(avatar)) {
		card.addSectionComponents(
			new SectionBuilder().addTextDisplayComponents(...heading).setThumbnailAccessory(new ThumbnailBuilder().setURL(avatar).setDescription("Author avatar")),
		);
	} else {
		card.addTextDisplayComponents(...heading);
	}
	card
		.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
		.addTextDisplayComponents(new TextDisplayBuilder().setContent(issueExcerpt(issue.body) ?? "-# No description provided."))
		.addActionRowComponents(
			new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Open issue").setURL(url)),
		);
	return { components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: NO_MENTIONS };
}

/**
 * Handler for GitHub `issues` webhook events: returns how to announce a newly opened issue in the PR
 * channel, or undefined for every other action. Throws a ZodError for malformed payloads.
 */
export function issueAlert(client: Client) {
	return (payload: unknown): { send(): Promise<unknown> } | undefined => {
		const event = issueEventSchema.parse(payload);
		if (event.action !== "opened") return;
		const message = formatIssueAlert({ repository: event.repository.full_name, ...event.issue });
		return { send: () => sendToPrChannel(client, message) };
	};
}

type GithubGet = (path: string, options: { params: Record<string, string | number> }) => Promise<{ data: unknown }>;
type MergeApi = { get: GithubGet; put(path: string): Promise<{ data: unknown }> };
type GithubApi = { get: GithubGet; put?: MergeApi["put"] };

async function pages<T>(api: { get: GithubGet }, path: string, params: Record<string, string | number>, schema: z.ZodType<T>): Promise<T[]> {
	const result: T[] = [];
	for (let page = 1; ; page++) {
		const response = await api.get(path, { params: { ...params, per_page: 100, page } });
		const items = z.array(schema).parse(response.data);
		result.push(...items);
		if (items.length < 100) return result;
	}
}

export async function collectOpenPullRequests(api: GithubApi): Promise<OpenPullRequest[]> {
	const repositories = await pages(api, "/orgs/Team-Sneakymouse/repos", { type: "all", sort: "full_name", direction: "asc" }, repositorySchema);
	const result: OpenPullRequest[] = [];
	for (const repository of repositories) {
		const pulls = await pages(api, `/repos/${repository.full_name}/pulls`, { state: "open", sort: "created", direction: "asc" }, pullRequestSchema);
		for (const item of pulls) {
			const pull = { repository: repository.full_name, ...item };
			result.push(pull.draft ? pull : { ...pull, advisedAgainst: await isAdvisedAgainst(api, pull) });
		}
	}
	return result;
}

const mergeResponseSchema = z.object({ merged: z.boolean() });

export async function mergePullRequest(api: MergeApi, repository: string, number: number): Promise<void> {
	const response = await api.put(`/repos/${repository}/pulls/${number}/merge`);
	if (!mergeResponseSchema.parse(response.data).merged) throw new Error("GitHub did not merge the pull request");
}

class MergeTargetError extends Error {}

/** Expand the repository named by a button id, looking up the full name when the id had to truncate it. */
async function resolveRepository(api: MergeApi, target: { name: string; truncated: boolean }): Promise<string> {
	if (!target.truncated) return `${ORGANIZATION}/${target.name}`;
	const prefix = `${ORGANIZATION}/${target.name}`.toLowerCase();
	const matches = (await pages(api, `/orgs/${ORGANIZATION}/repos`, { type: "all" }, repositorySchema)).filter((repository) =>
		repository.full_name.toLowerCase().startsWith(prefix),
	);
	if (matches.length !== 1) throw new MergeTargetError(`the shortened repository name matches ${matches.length} repositories, so nothing was merged.`);
	return matches[0].full_name;
}

function canMerge(interaction: ButtonInteraction): boolean {
	if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
	const roles = interaction.member?.roles;
	return Array.isArray(roles) ? roles.includes(TECH_TEAM_ROLE) : !!roles?.cache.has(TECH_TEAM_ROLE);
}

function mergeFailureReason(error: unknown): string {
	if (error instanceof MergeTargetError) return error.message;
	// Never include raw errors: axios errors carry request headers, including the token.
	if (!axios.isAxiosError(error) || !error.response) return "the GitHub request failed.";
	const { status, data } = error.response;
	if (status === 401 || status === 403 || status === 404) return `GitHub refused the request (HTTP ${status}); the token may lack access to it.`;
	const message = z.object({ message: z.string() }).safeParse(data);
	return message.success ? `${safeText(message.data.message, 200)} (HTTP ${status})` : `GitHub returned HTTP ${status}.`;
}

function doneLabel(verb: string, user: string | undefined): string {
	return user ? `${verb} by ${Array.from(user).slice(0, 60).join("")}` : verb;
}

/** Grey out the clicked Merge button in place, leaving the rest of the message untouched. */
export function markMerged(node: unknown, customId: string, mergedBy: string): unknown {
	if (Array.isArray(node)) return node.map((child) => markMerged(child, customId, mergedBy));
	if (node === null || typeof node !== "object") return node;
	const record = node as Record<string, unknown>;
	if (record.custom_id === customId) {
		return { ...record, style: ButtonStyle.Secondary, label: doneLabel("Merged", mergedBy), disabled: true };
	}
	return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, markMerged(value, customId, mergedBy)]));
}

export async function handleMergeButton(interaction: ButtonInteraction, api: MergeApi): Promise<void> {
	const target = parseMergeId(interaction.customId);
	if (!target) return;
	const allowedMentions = { parse: [] as [] };
	if (!canMerge(interaction)) {
		await interaction.reply({
			content: "You need the Tech Team role (or Administrator) to merge pull requests.",
			flags: MessageFlags.Ephemeral,
			allowedMentions,
		});
		return;
	}
	await interaction.deferUpdate();
	const label = `${ORGANIZATION}/${target.name}${target.truncated ? "…" : ""}#${target.number}`;
	let key: string | undefined;
	try {
		const repository = await resolveRepository(api, target);
		// Recorded first: GitHub's "closed" event can arrive before the merge request returns.
		key = pullKey({ repository, number: target.number });
		clickedMerges.set(key, interaction.user.username);
		await mergePullRequest(api, repository, target.number);
	} catch (error) {
		if (key) clickedMerges.delete(key);
		console.error(`GithubPrStatus: merge of ${label} failed.`);
		await interaction.followUp({
			content: `Could not merge ${safeText(label, 200)}: ${mergeFailureReason(error)}`,
			flags: MessageFlags.Ephemeral,
			allowedMentions,
		});
		return;
	}
	await oneAtATime(async () => {
		// Re-read the message: other rows may have changed since the click.
		const components = (await interaction.message.fetch()).components.map((component) => component.toJSON());
		await interaction.editReply({ components: markMerged(components, interaction.customId, interaction.user.username) as APIMessageTopLevelComponent[] });
	});
}

// Who clicked Merge, by PR. GitHub only knows the bot's own account as the merger.
const clickedMerges = new Map<string, string>();

const livePullSchema = pullRequestSchema.extend({
	state: z.enum(["open", "closed"]),
	merged: z.boolean(),
	merged_by: z.object({ login: z.string() }).nullable(),
});
const closedIssueSchema = z.object({ closed_by: z.object({ login: z.string() }).nullable() });
// The PR link at the start of each digest row; it always holds the full repository name, even for drafts.
const PULL_LINK = /\(https:\/\/github\.com\/(Team-Sneakymouse\/[A-Za-z0-9_.-]+)\/pull\/([0-9]+)\)/i;

type PullState = "open" | "draft" | "merged" | "closed";
type Section = { type: number; components: { content: string }[]; accessory: Record<string, unknown> };
type RowUpdate = { state: PullState; text: string; button: APIButtonComponent };

/** The PR a top-level digest section links to, if it is a PR row. */
function rowPull(component: unknown): PullRef | undefined {
	const section = component as Partial<Section>;
	if (section.type !== 9 || section.accessory?.type !== 2 || typeof section.components?.[0]?.content !== "string") return;
	const match = PULL_LINK.exec(section.components[0].content);
	return match ? { repository: match[1], number: Number(match[2]) } : undefined;
}

// Merging is final, so a row that already names who merged it is kept as is.
const isMergedButton = (button: Record<string, unknown>) => button.disabled === true && typeof button.label === "string" && button.label.startsWith("Merged");

async function liveRow(api: { get: GithubGet }, pull: PullRef): Promise<RowUpdate> {
	const live = livePullSchema.parse((await api.get(`/repos/${pull.repository}/pulls/${pull.number}`, { params: {} })).data);
	const text = pullText({ ...live, repository: pull.repository });
	const done = new ButtonBuilder().setCustomId(mergeId(pull)).setDisabled(true);
	if (live.merged) {
		const mergedBy = clickedMerges.get(pullKey(pull)) ?? live.merged_by?.login;
		return { state: "merged", text, button: done.setStyle(ButtonStyle.Secondary).setLabel(doneLabel("Merged", mergedBy)).toJSON() };
	}
	if (live.state === "closed") {
		// GitHub only reports who closed a PR on its issue.
		const issue = closedIssueSchema.parse((await api.get(`/repos/${pull.repository}/issues/${pull.number}`, { params: {} })).data);
		return { state: "closed", text, button: done.setStyle(ButtonStyle.Danger).setLabel(doneLabel("Closed", issue.closed_by?.login)).toJSON() };
	}
	const advisedAgainst = !live.draft && (await isAdvisedAgainst(api, { ...pull, head: live.head }));
	return { state: live.draft ? "draft" : "open", text, button: pullButton({ ...pull, draft: live.draft, head: live.head, advisedAgainst }).toJSON() };
}

/** Look up the live state of every PR in one digest message that is not already marked merged. */
export async function fetchRowUpdates(api: { get: GithubGet }, components: readonly unknown[]): Promise<Map<string, RowUpdate>> {
	const updates = new Map<string, RowUpdate>();
	for (const component of components) {
		const pull = rowPull(component);
		if (pull && !isMergedButton((component as Section).accessory)) updates.set(pullKey(pull), await liveRow(api, pull));
	}
	return updates;
}

/** Swap in the looked-up texts and buttons. Rows that became merged meanwhile are left alone. */
export function applyRowUpdates(components: readonly unknown[], updates: ReadonlyMap<string, RowUpdate>): unknown[] {
	return components.map((component) => {
		const pull = rowPull(component);
		const update = pull && updates.get(pullKey(pull));
		const section = component as Section;
		if (!update || isMergedButton(section.accessory)) return component;
		const [text, ...rest] = section.components;
		const { id } = section.accessory;
		return {
			...section,
			components: [{ ...text, content: update.text }, ...rest],
			// Keep Discord's component id, so an unchanged row compares equal.
			accessory: id === undefined ? update.button : { ...update.button, id },
		};
	});
}

function isDigest(components: readonly unknown[]): boolean {
	const first = components[0] as { type?: number; content?: unknown } | undefined;
	return first?.type === 10 && typeof first.content === "string" && (first.content.startsWith(DIGEST_HEADER) || first.content.startsWith(ALERT_HEADER));
}

type History = { messages: { fetch(options: { limit: number; before?: string }): Promise<ReadonlyMap<string, Message>> } };

/** The latest messages, newest first. Discord returns at most 100 per request. */
async function latestMessages(channel: History, count: number): Promise<Message[]> {
	const result: Message[] = [];
	while (result.length < count) {
		const page = [...(await channel.messages.fetch({ limit: 100, before: result.at(-1)?.id })).values()];
		result.push(...page);
		if (page.length < 100) break;
	}
	return result;
}

const DIGEST_HISTORY = 100;
// Every push posts a message in the thread too, so a PR's alert moves up quickly.
const ALERT_HISTORY = 500;

/** Bring every row of one PR in recent digests and alerts up to date with GitHub. */
export function updatePullRows(client: Client, api: { get: GithubGet }, pull: PullRef): Promise<void> {
	return oneAtATime(async () => {
		const key = pullKey(pull);
		const isLiveRow = (component: unknown) => {
			const row = rowPull(component);
			return !!row && pullKey(row) === key && !isMergedButton((component as Section).accessory);
		};
		const history = [
			...(await latestMessages(await prChannel(client), DIGEST_HISTORY)),
			...(await latestMessages(await devUpdateThread(client), ALERT_HISTORY)),
		];
		const targets = history
			.filter((message) => message.author.id === client.user?.id)
			.map((message) => ({ message, components: message.components.map((component) => component.toJSON()) }))
			.filter(({ components }) => isDigest(components) && components.some(isLiveRow));
		if (!targets.length) return;
		const updates = new Map([[key, await liveRow(api, pull)]]);
		let failed = 0;
		for (const { message, components } of targets) {
			// As sent: discord.js leaves undefined keys in, which would make every row look changed.
			const updated = JSON.parse(JSON.stringify(applyRowUpdates(components, updates)));
			if (isDeepStrictEqual(updated, components)) continue;
			try {
				await message.edit({ components: updated as APIMessageTopLevelComponent[], allowedMentions: { parse: [] } });
			} catch {
				failed++;
			}
		}
		if (failed) throw new Error(`could not edit ${failed} of ${targets.length} messages showing ${key}`);
	});
}

/** Refresh only the right-clicked digest message; other parts of the same digest are not touched. */
export async function handleRefreshCommand(interaction: MessageContextMenuCommandInteraction, api: { get: GithubGet }): Promise<void> {
	const allowedMentions = { parse: [] as [] };
	const target = interaction.targetMessage;
	const components = target.components.map((component) => component.toJSON());
	if (target.author.id !== interaction.client.user.id || !isDigest(components)) {
		await interaction.reply({ content: "That is not a PR digest message.", flags: MessageFlags.Ephemeral, allowedMentions });
		return;
	}
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	await oneAtATime(() => refreshMessage(interaction, api, components));
}

async function refreshMessage(interaction: MessageContextMenuCommandInteraction, api: { get: GithubGet }, components: readonly unknown[]): Promise<void> {
	const allowedMentions = { parse: [] as [] };
	const target = interaction.targetMessage;
	let updates: Map<string, RowUpdate>;
	try {
		updates = await fetchRowUpdates(api, components);
	} catch (error) {
		// Never include raw errors: axios errors carry request headers, including the token.
		console.error("GithubPrStatus: refresh lookup failed.");
		const reason = error instanceof z.ZodError ? "GitHub returned an unexpected response." : mergeFailureReason(error);
		await interaction.editReply({ content: `Could not refresh, nothing was changed: ${reason}`, allowedMentions });
		return;
	}
	// Re-read the message so a Merge click during the lookups is not overwritten.
	const latest = (await target.fetch()).components.map((component) => component.toJSON());
	await target.edit({ components: applyRowUpdates(latest, updates) as APIMessageTopLevelComponent[], allowedMentions });
	const counts = { open: 0, draft: 0, merged: 0, closed: 0 };
	for (const { state } of updates.values()) counts[state]++;
	const summary = Object.entries(counts)
		.filter(([, count]) => count)
		.map(([state, count]) => `${count} ${state}`)
		.join(", ");
	await interaction.editReply({ content: updates.size ? `Refreshed ${updates.size} PRs: ${summary}.` : "Nothing to refresh.", allowedMentions });
}
