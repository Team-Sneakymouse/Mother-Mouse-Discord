import { SQL } from "bun";
import { type Client, ContainerBuilder, MessageFlags, SeparatorBuilder, SeparatorSpacingSize, TextDisplayBuilder } from "discord.js";
import type { Express } from "express";
import { z } from "zod";
import { createGithubApi } from "../GithubPrStatus.js";
import { DEV_UPDATE_THREAD, type EventStore } from "../ReposiliteWebhook.js";
import type { ArtifactSource } from "../utils/PluginDeployment.js";
import { migrate, PostgresPushStore } from "./postgres.js";
import type { PushMessage } from "./render.js";
import { registerPushTrackingRoutes, type WebhookAlerts } from "./routes.js";
import { type ArtifactUpdate, type MessageSink, PushTracker, type RunJobs, type RunLookup } from "./tracker.js";
import { PostgresEventStore } from "./uploads.js";

const RAWBTV = "391355330241757205";
/** How often runs that still look unfinished are checked with GitHub. */
const RECOVER_MS = 2 * 60_000;
/** Watchtower cannot report this bot's own update (it is restarting), so the bot reports it on startup. */
export const SELF = { repo: "Team-Sneakymouse/Mother-Mouse-Discord", container: "mother-mouse-discord" };

export function threadSink(client: Client, threadId = DEV_UPDATE_THREAD): MessageSink {
	const thread = async () => {
		const channel = await client.channels.fetch(threadId);
		if (!channel?.isThread() || !channel.isSendable()) throw new Error("Dev update thread is unavailable");
		if (channel.archived) await channel.setArchived(false);
		return channel;
	};
	const payload = ({ color, sections }: PushMessage) => {
		const container = new ContainerBuilder().setAccentColor(color);
		sections.forEach((text, index) => {
			if (index) container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
			container.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
		});
		return { components: [container], allowedMentions: { parse: [] as const }, flags: MessageFlags.IsComponentsV2 as const };
	};
	return {
		async send(message) {
			return (await (await thread()).send(payload(message))).id;
		},
		async edit(id, message) {
			// Clearing `content` lets Discord convert older plain-text messages into containers.
			await (await thread()).messages.edit(id, { ...payload(message), content: null });
		},
		link: (id) => `https://discord.com/channels/${RAWBTV}/${threadId}/${id}`,
	};
}

const outcome = z.object({ name: z.string(), conclusion: z.string().nullable() });
const jobsSchema = z.object({ jobs: z.array(outcome.extend({ steps: z.array(outcome).optional() })) });

/** Job lookup through the Actions API. Short timeout: it runs while GitHub waits for the webhook response. */
export function githubRunJobs(token: string): RunJobs {
	const api = createGithubApi(token);
	return async (repo, run, attempt) => {
		const response = await api.get(`/repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs`, { params: { per_page: 100 }, timeout: 5000 });
		return jobsSchema.parse(response.data).jobs;
	};
}

export function githubRun(token: string): RunLookup {
	const api = createGithubApi(token);
	return async (repo, run) => (await api.get(`/repos/${repo}/actions/runs/${run}`)).data;
}

export type PushTracking = {
	/** The stored upload queue. Resolves undefined when the database is unavailable. */
	uploads: Promise<EventStore | undefined>;
	/** Hook for the Reposilite worker. Resolves false when tracking is unavailable or no push matches. */
	artifact(source: ArtifactSource, update: ArtifactUpdate): Promise<boolean>;
	stop(): Promise<void>;
};

/** Must be called before the global JSON body parser is installed. */
export default function PushTracking(client: Client, server: Express, alerts: WebhookAlerts = {}): PushTracking {
	let sql: SQL | undefined;
	const timers: ReturnType<typeof setInterval>[] = [];
	const feature = (async () => {
		if (!process.env.PGHOST) {
			console.log("PushTracking: disabled until PGHOST, PGUSER, PGPASSWORD and PGDATABASE are configured");
			return undefined;
		}
		try {
			sql = new SQL();
			await migrate(sql);
			const store = new PostgresPushStore(sql);
			await store.pruneDeliveries(30);
			const uploads = new PostgresEventStore(sql);
			await uploads.prune(30);
			const token = process.env.GITHUB_TOKEN?.trim();
			if (!token) console.log("PushTracking: docs-only runs show as success and missed run events are not recovered until GITHUB_TOKEN is configured");
			const tracker = new PushTracker(store, threadSink(client), Date.now, token ? githubRunJobs(token) : undefined, token ? githubRun(token) : undefined);
			return { store, uploads, tracker };
		} catch (error) {
			console.error(`PushTracking: database setup failed; tracking is disabled: ${(error as Error)?.message ?? error}`);
			return undefined;
		}
	})();
	registerPushTrackingRoutes(server, () => feature, undefined, alerts);
	if (!process.env.GITHUB_WEBHOOK_SECRET) console.log("PushTracking: GitHub webhook disabled until GITHUB_WEBHOOK_SECRET is configured");
	if (!process.env.WATCHTOWER_WEBHOOK_TOKEN) console.log("PushTracking: Watchtower webhook disabled until WATCHTOWER_WEBHOOK_TOKEN is configured");

	const start = async () => {
		const ready = await feature;
		if (!ready) return;
		const revision = process.env.GIT_SHA;
		if (revision) {
			try {
				await ready.tracker.container(SELF.repo, revision, SELF.container, "success");
			} catch {
				console.error("PushTracking: could not record this bot's own deployment");
			}
		}
		const tick = () => void ready.tracker.flush().catch(() => console.error("PushTracking: message rendering failed; will retry"));
		const recover = () => void ready.tracker.recoverRuns().catch(() => console.error("PushTracking: could not list open runs; will retry"));
		timers.push(setInterval(tick, 1000), setInterval(recover, RECOVER_MS));
		for (const timer of timers) timer.unref();
		tick();
		recover();
	};
	if (client.isReady()) void start();
	else client.once("clientReady", () => void start());

	return {
		uploads: feature.then((ready) => ready?.uploads),
		async artifact(source, update) {
			const ready = await feature;
			return ready ? ready.tracker.artifact(source, update) : false;
		},
		async stop() {
			for (const timer of timers) clearInterval(timer);
			await sql?.close({ timeout: 5 });
		},
	};
}
