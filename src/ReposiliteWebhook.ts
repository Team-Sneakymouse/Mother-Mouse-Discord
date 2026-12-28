import { timingSafeEqual } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { type Client, MessageFlags } from "discord.js";
import express, { type Express } from "express";
import { z } from "zod";
import { createGithubApi } from "./GithubPrStatus.js";
import { acquireDeploymentLock } from "./utils/DeploymentLock.js";
import {
	type Artifact,
	type ArtifactSource,
	type Deployment,
	isProxy,
	LoadLoopError,
	mavenOptions,
	PluginDeployment,
	type Server,
} from "./utils/PluginDeployment.js";
import { storedDescriptors } from "./utils/PluginDescriptors.js";

export const DEV_UPDATE_THREAD = "1561330944395313255";
export const DEV_SCOPE = ["Lords of Minecraft", "Dev Server"];
export const RESOURCEBUILDER_SCOPE = ["Lords of Minecraft", "Resource Builder"];
/** Resource builders only receive these Paper plugins (exact artifact IDs). */
export const RESOURCEBUILDER_PLUGINS = ["sneakydb", "SneakyResourceOps"];
/**
 * Repositories whose uploads are deployed. `sneakymouse` is the new name of `releases` and both serve the same
 * files, so artifacts are read through the configured `MAVEN_REPOSITORY`, not through the event's name.
 */
export const UPLOAD_REPOSITORIES = ["releases", "sneakymouse"];
/** Milliseconds between looks for a new upload's POM, 3.75 s in total. */
const POM_WAITS = [250, 500, 1000, 2000];
const eventSchema = z.object({
	event: z.literal("artifact.uploaded"),
	schemaVersion: z.literal(1),
	id: z.uuid(),
	timestamp: z.iso.datetime(),
	repository: z.string().max(100),
	path: z.string().max(2048),
	uploadedBy: z.string().max(500),
});
export type UploadEvent = z.infer<typeof eventSchema>;
/** What the load-order check says about one server. */
type ServerNote = { server: string; text: string };
export type WebhookJob = {
	id: string;
	payload: UploadEvent;
	status: string;
	attempts: number;
	next_attempt: string;
	/** `scope` is re-checked against the client API description right before each upload. */
	targets: (Pick<Server, "identifier" | "name"> & { scope: string[] })[] | null;
	completed: string[];
	notified: boolean;
	last_error: string;
	/** The servers that refused the jar for a load-order loop at the last attempt, and why. */
	refusals?: ServerNote[];
	/** What the load-order check left out on the completed servers. */
	unchecked?: ServerNote[];
	message_id?: string;
	/** GitHub origin of the uploaded artifact; null when its POM has none. Undefined until resolved. */
	source?: ArtifactSource | null;
};
export type DeploymentStatus = "running" | "success" | "failure" | "skipped";
/** Shows deployment progress on the message of the push that produced the artifact. */
export interface DeploymentTracker {
	/** Returns false when no tracked push matches; the worker then posts its own message. */
	artifact(source: ArtifactSource, update: { id: string; status: DeploymentStatus; text: string }): Promise<boolean>;
}
/** First line of a commit's message, or undefined when it cannot be looked up. */
export type CommitSubject = (source: ArtifactSource) => Promise<string | undefined>;

export function githubCommitSubject(token: string): CommitSubject {
	const api = createGithubApi(token);
	return async ({ repository, commit }) => {
		const response = await api.get(`/repos/${repository}/commits/${commit}`, { timeout: 5000 });
		const message = (response.data as { commit?: { message?: unknown } })?.commit?.message;
		return typeof message === "string" ? message.split(/\r?\n/)[0] : undefined;
	};
}

export interface EventStore {
	accept(event: UploadEvent): Promise<boolean>;
	next(): Promise<WebhookJob | undefined>;
	update(id: string, patch: Partial<WebhookJob>): Promise<void>;
}

export function uploadedArtifact(event: UploadEvent): { id: string; version: string } | undefined {
	if (!UPLOAD_REPOSITORIES.includes(event.repository)) return;
	const parts = event.path.split("/");
	if (parts.length !== 6 || parts.slice(0, 3).join("/") !== "io/github/team-sneakymouse") return;
	const [, , , id, version, filename] = parts;
	const segment = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
	if (!segment.test(id) || !segment.test(version) || version.endsWith("-SNAPSHOT") || filename !== `${id}-${version}.jar`) return;
	return { id, version };
}

export function newJob(event: UploadEvent): WebhookJob {
	return {
		id: event.id,
		payload: structuredClone(event),
		status: "pending",
		attempts: 0,
		next_attempt: new Date().toISOString(),
		targets: null,
		completed: [],
		notified: false,
		last_error: "",
	};
}

/** Throws when `event` repeats the ID of `existing` with other contents. */
export function rejectReusedId(existing: WebhookJob, event: UploadEvent): void {
	if (Object.keys(event).some((key) => existing.payload[key as keyof UploadEvent] !== event[key as keyof UploadEvent]))
		throw new Error("Event ID was reused with a different payload");
}

/** Used only without a database: a restart clears it. */
export class MemoryEventStore implements EventStore {
	private records = new Map<string, WebhookJob>();
	get jobs(): WebhookJob[] {
		return [...this.records.values()];
	}
	async accept(event: UploadEvent): Promise<boolean> {
		const existing = this.records.get(event.id);
		if (existing) {
			rejectReusedId(existing, event);
			return false;
		}
		if (this.records.size >= 10_000) {
			const finished = this.jobs.find((job) => job.status !== "pending");
			if (!finished) throw new Error("Webhook queue is full");
			this.records.delete(finished.id);
		}
		this.records.set(event.id, newJob(event));
		return true;
	}
	async next(): Promise<WebhookJob | undefined> {
		return this.jobs.find((job) => job.status === "pending");
	}
	async update(id: string, patch: Partial<WebhookJob>): Promise<void> {
		Object.assign(this.records.get(id)!, patch);
	}
}

/** The notes with equal text together: each text once, with the servers it holds for. */
function byText(notes: ServerNote[] = []): { text: string; servers: string }[] {
	return [...Map.groupBy(notes, ({ text }) => text)].map(([text, on]) => ({ text, servers: on.map(({ server }) => server).join(", ") }));
}
const refusalText = (jar: string, refusals?: ServerNote[]): string =>
	byText(refusals)
		.map(({ text, servers }) => `${jar} was not delivered to ${servers}. ${text}`)
		.join(" ");
const uncheckedText = (unchecked?: ServerNote[]): string =>
	byText(unchecked)
		.map(({ text, servers }) => `${servers}: ${text}`)
		.join(" ");

export class ReposiliteWorker {
	private running = false;
	constructor(
		private store: EventStore,
		private service: () => PluginDeployment,
		private notify: (content: string, job: WebhookJob) => Promise<void>,
		private now: () => number = Date.now,
		private tracker?: DeploymentTracker,
		private commitSubject?: CommitSubject,
		private sleep: (ms: number) => Promise<unknown> = setTimeout,
	) {}
	/** Processes jobs until the queue is empty or the next job waits for its retry time. */
	async tick(): Promise<void> {
		if (this.running) return;
		this.running = true;
		try {
			while (true) {
				// Keep acceptance order, including delayed retries, so an older release cannot overtake a newer event.
				const job = await this.store.next();
				if (!job || new Date(job.next_attempt).getTime() > this.now()) return;
				await this.attempt(job);
			}
		} finally {
			this.running = false;
		}
	}
	private async attempt(job: WebhookJob): Promise<void> {
		try {
			await this.process(job);
		} catch (error) {
			const attempts = job.attempts + 1;
			const terminal = attempts >= 12;
			const lastError = error instanceof Error ? error.message : "Unexpected deployment error";
			await this.store.update(job.id, {
				attempts,
				status: terminal ? "failed" : "pending",
				last_error: lastError,
				next_attempt: new Date(this.now() + Math.min(300_000, 5000 * 2 ** (attempts - 1))).toISOString(),
			});
			if (terminal) {
				console.error(`Reposilite: deployment failed for ${job.payload.path}: ${lastError}`);
				if (job.notified) {
					await this.report(
						job,
						"failure",
						// The refusal comes first: a tracked push shows only the first 600 characters.
						[
							refusalText(`\`${job.payload.path}\``, job.refusals),
							`Automatic deployment failed for \`${job.payload.path}\` after ${attempts} attempts. ${job.completed.length} server(s) completed. Check the bot logs before retrying.`,
							uncheckedText(job.unchecked),
						]
							.filter(Boolean)
							.join(" "),
					);
				}
			} else if (job.notified) {
				// Eligibility checks also retry; only update Discord after deployment preparation succeeded.
				await this.report(
					job,
					"running",
					`Automatic deployment of \`${job.payload.path}\` is waiting to retry (attempt ${attempts}/12). ${job.completed.length}/${job.targets?.length ?? "?"} server(s) completed.`,
				);
			}
		}
	}
	/**
	 * Gradle uploads the POM just after the JAR whose event started this job, so the first attempt waits for it briefly
	 * instead of failing into the retry schedule. Only "not found" means it is still on its way.
	 */
	private async artifact(service: PluginDeployment, job: WebhookJob, id: string, version: string): Promise<Artifact | undefined> {
		for (const wait of job.attempts === 0 ? POM_WAITS : []) {
			try {
				return await service.artifact(id, version);
			} catch (error) {
				if ((error as Error).cause !== 404) throw error;
				await this.sleep(wait);
			}
		}
		return service.artifact(id, version);
	}
	private async process(job: WebhookJob): Promise<void> {
		const uploaded = uploadedArtifact(job.payload);
		if (!uploaded) {
			await this.store.update(job.id, { status: "ignored" });
			return;
		}
		const service = this.service();
		// A missing POM or metadata throws and gets retried; an explicit unsupported/missing property is ignored.
		const artifact = await this.artifact(service, job, uploaded.id, uploaded.version);
		// Velocity plugins are deployed manually until there is a dev proxy; dual-platform JARs still reach Paper dev servers.
		if (!artifact || artifact.types.every((type) => type === "velocity-plugin")) {
			await this.store.update(job.id, { status: "ignored" });
			return;
		}
		if (job.targets === null) {
			const targets = new Map<string, NonNullable<WebhookJob["targets"]>[number]>();
			const add = (servers: Server[], scope: string[]) => {
				for (const { identifier, name, description } of servers)
					if (!isProxy({ description }) && !targets.has(identifier)) targets.set(identifier, { identifier, name, scope });
			};
			add(await service.servers(DEV_SCOPE), DEV_SCOPE);
			if (RESOURCEBUILDER_PLUGINS.includes(uploaded.id) && artifact.types.includes("paper-plugin"))
				add(await service.servers(RESOURCEBUILDER_SCOPE), RESOURCEBUILDER_SCOPE);
			job.targets = [...targets.values()];
			await this.store.update(job.id, { targets: job.targets });
		}
		if (job.source === undefined) {
			job.source = artifact.source ?? null;
			await this.store.update(job.id, { source: job.source });
		}
		if (!job.notified) {
			job.notified = true;
			await this.store.update(job.id, { notified: true });
			await this.report(
				job,
				"running",
				`Deploying **${uploaded.id}** \`${uploaded.version}\` (${artifact.types.join(", ")}) to ${job.targets.length} server(s).`,
			);
		}
		const subject = await this.subject(job);
		const failures: string[] = [];
		// Not retried by itself: a waiting job would hold back the push that repairs the loop.
		const refusals: ServerNote[] = [];
		job.unchecked ??= [];
		for (const server of job.targets) {
			if (job.completed.includes(server.identifier)) continue;
			const release = acquireDeploymentLock(server.identifier);
			if (!release) {
				failures.push(`${server.name}: another deployment is running`);
				continue;
			}
			try {
				let deployed: Deployment;
				try {
					deployed = await service.deploy(server.identifier, uploaded.id, { version: uploaded.version, scope: server.scope });
				} catch (error) {
					if (error instanceof LoadLoopError) {
						refusals.push({ server: server.name, text: error.reason });
						continue;
					}
					failures.push(`${server.name}: ${error instanceof Error ? error.message : "Unexpected error"}`);
					continue;
				}
				if (deployed.unchecked) job.unchecked.push({ server: server.name, text: deployed.unchecked });
				try {
					await service.announceUpdate(server.identifier, { ...deployed, subject });
				} catch {
					console.error(`Reposilite: update announcement failed for ${server.name}; deployment processing continues`);
				}
				job.completed.push(server.identifier);
				await this.store.update(job.id, { completed: job.completed, unchecked: job.unchecked });
			} finally {
				release();
			}
		}
		if (refusals.length || job.refusals?.length) {
			job.refusals = refusals;
			await this.store.update(job.id, { refusals });
		}
		if (failures.length) throw new Error(failures.join("; "));
		const name = `**${uploaded.id}** \`${uploaded.version}\``;
		if (refusals.length) {
			const text = refusalText(name, refusals);
			await this.store.update(job.id, { status: "refused", last_error: text });
			const delivered = job.targets.filter((server) => job.completed.includes(server.identifier)).map((server) => server.name);
			await this.report(
				job,
				"failure",
				[
					text,
					delivered.length ? `It was uploaded to ${delivered.join(", ")}.` : "",
					uncheckedText(job.unchecked),
					"Push the fix, or run `/plugins update` once another plugin's fix is delivered.",
				]
					.filter(Boolean)
					.join(" "),
			);
			return;
		}
		await this.store.update(job.id, { status: "completed", last_error: "" });
		await this.report(
			job,
			job.targets.length ? "success" : "skipped",
			job.targets.length
				? [`Uploaded ${name} to ${job.targets.map((server) => server.name).join(", ")}.`, uncheckedText(job.unchecked)].filter(Boolean).join(" ")
				: `Skipped **${uploaded.id}** \`${uploaded.version}\`: no matching servers.`,
		);
	}
	/** Lookup failures only cost the in-game announcement its commit subject. */
	private async subject(job: WebhookJob): Promise<string | undefined> {
		if (!job.source || !this.commitSubject || !job.targets?.some((server) => !job.completed.includes(server.identifier))) return;
		try {
			return await this.commitSubject(job.source);
		} catch {
			console.error("Reposilite: commit message lookup failed; announcing without it");
		}
	}
	/** Updates the tracked push's message, or this upload's own message when no push matches. */
	private async report(job: WebhookJob, status: DeploymentStatus, content: string): Promise<void> {
		const uploaded = uploadedArtifact(job.payload);
		if (this.tracker && job.source && uploaded) {
			try {
				if (await this.tracker.artifact(job.source, { id: uploaded.id, status, text: content.slice(0, 600) })) return;
			} catch {
				console.error("Reposilite: push tracking update failed; posting a separate message instead");
			}
		}
		try {
			await this.notify(content.slice(0, 2000), job);
		} catch {
			console.error("Reposilite: Discord notification failed; deployment processing continues");
		}
	}
}

export function createDevUpdateNotifier(client: Client, store: EventStore) {
	return async (content: string, job: WebhookJob): Promise<void> => {
		const thread = await client.channels.fetch(DEV_UPDATE_THREAD);
		if (!thread?.isThread() || !thread.isSendable()) throw new Error("Dev update thread is unavailable");
		if (thread.archived) await thread.setArchived(false);
		const payload = { content, allowedMentions: { parse: [] as const }, flags: MessageFlags.SuppressEmbeds as const };
		if (job.message_id) {
			try {
				await thread.messages.edit(job.message_id, payload);
				return;
			} catch (error) {
				// Recreate a deleted message, but do not duplicate posts after transient errors.
				if ((error as { code?: number }).code !== 10008) throw error;
			}
		}
		const message = await thread.send(payload);
		job.message_id = message.id;
		await store.update(job.id, { message_id: message.id });
	};
}

export function registerReposiliteRoute(
	server: Express,
	store: EventStore,
	token: () => string | undefined = () => process.env.REPOSILITE_WEBHOOK_TOKEN,
	/** Called after a new event was queued and answered. */
	accepted: () => void = () => {},
): void {
	server.post("/reposilite", express.json({ limit: "16kb" }), async (req, res) => {
		const expected = token();
		if (!expected) {
			res.sendStatus(503);
			return;
		}
		const supplied = req.get("Authorization") ?? "";
		const wanted = `Bearer ${expected}`;
		if (Buffer.byteLength(supplied) !== Buffer.byteLength(wanted) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(wanted))) {
			res.sendStatus(401);
			return;
		}
		const result = eventSchema.safeParse(req.body);
		if (!result.success || req.get("X-Reposilite-Event-Id") !== result.data.id) {
			res.sendStatus(400);
			return;
		}
		if (!uploadedArtifact(result.data)) {
			res.sendStatus(204);
			return;
		}
		try {
			const queued = await store.accept(result.data);
			res.sendStatus(queued ? 202 : 200);
			if (queued) accepted();
		} catch (error) {
			console.error("Reposilite: could not queue webhook event");
			res.sendStatus(error instanceof Error && error.message.startsWith("Event ID") ? 409 : 503);
		}
	});
}

/** Lets the route register right away while the database is still being set up. */
function whenReady(store: Promise<EventStore>): EventStore {
	return {
		accept: async (event) => (await store).accept(event),
		next: async () => (await store).next(),
		update: async (id, patch) => (await store).update(id, patch),
	};
}

export default function ReposiliteWebhook(client: Client, server: Express, tracker?: DeploymentTracker & { uploads: Promise<EventStore | undefined> }): void {
	const store = whenReady(Promise.resolve(tracker?.uploads).then((uploads) => uploads ?? new MemoryEventStore()));
	const worker = new ReposiliteWorker(
		store,
		() => {
			const host = process.env.PELICAN_API_HOST,
				app = process.env.PELICAN_APPLICATION_KEY,
				key = process.env.PELICAN_CLIENT_KEY;
			if (!host || !app || !key) throw new Error("Pelican API credentials are missing");
			return new PluginDeployment(host, app, key, fetch, mavenOptions(process.env), storedDescriptors);
		},
		createDevUpdateNotifier(client, store),
		Date.now,
		tracker,
		process.env.GITHUB_TOKEN?.trim() ? githubCommitSubject(process.env.GITHUB_TOKEN.trim()) : undefined,
	);
	const tick = () => {
		// Uploads left over from before a restart wait until their messages can be sent.
		if (!client.isReady()) return;
		void worker.tick().catch(() => console.error("Reposilite: queue processing failed; will retry"));
	};
	registerReposiliteRoute(server, store, undefined, tick);
	if (!process.env.REPOSILITE_WEBHOOK_TOKEN) {
		console.log("Reposilite: webhook disabled until REPOSILITE_WEBHOOK_TOKEN is configured");
		return;
	}
	// New events start the worker themselves; the interval picks up retries and what a restart interrupted.
	setInterval(tick, 5000).unref();
}
