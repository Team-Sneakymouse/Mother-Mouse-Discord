import type { SQL } from "bun";
import { type EventStore, newJob, rejectReusedId, type UploadEvent, type WebhookJob } from "../ReposiliteWebhook.js";

/** The Reposilite upload queue, kept across restarts. Its table is created by the push tracking migrations. */
export class PostgresEventStore implements EventStore {
	constructor(private sql: SQL) {}

	async accept(event: UploadEvent): Promise<boolean> {
		const added = await this.sql`
			insert into discord_push_tracking.uploads (id, job) values (${event.id}, ${newJob(event)}::jsonb)
			on conflict (id) do nothing returning id`;
		if (added.length > 0) return true;
		const [existing] = await this.sql<Array<{ job: WebhookJob }>>`select job from discord_push_tracking.uploads where id = ${event.id}`;
		if (existing) rejectReusedId(existing.job, event);
		return false;
	}
	async next(): Promise<WebhookJob | undefined> {
		const [row] = await this.sql<Array<{ job: WebhookJob }>>`
			select job from discord_push_tracking.uploads where job->>'status' = 'pending' order by position limit 1`;
		return row?.job;
	}
	async update(id: string, patch: Partial<WebhookJob>): Promise<void> {
		await this.sql`update discord_push_tracking.uploads set job = job || ${patch}::jsonb where id = ${id}`;
	}
	/** Deletes finished uploads; the newer ones still recognise a repeated event. */
	async prune(days: number): Promise<void> {
		await this.sql`
			delete from discord_push_tracking.uploads
			where job->>'status' <> 'pending' and accepted_at < now() - make_interval(days => ${days})`;
	}
}
