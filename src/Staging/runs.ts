import { type Job, LOM_RELEASE, type LomRelease, type WorkflowRun } from "../utils/LomRelease.js";

export type Report = { ok: boolean; outcome: string; drift: string[] };
type RunReader = Pick<LomRelease, "runs" | "run" | "jobs" | "jobLog">;
const MAX_DRIFT = 10;

function clip(text: string, length = 300): string {
	return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

/** Reads the release tool's report from a job log, whose lines start with an ISO timestamp. */
export function parseReport(log: string): Report | undefined {
	const lines = log.split("\n").map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, "").replace(/\r$/, ""));
	const heading = lines.lastIndexOf("### Result");
	if (heading < 0) return;
	const result = /^\*\*(OK|FAILED)\*\*:\s*(.*)$/.exec(lines.slice(heading + 1).find((line) => line.trim()) ?? "");
	if (!result) return;
	const drift: string[] = [];
	const start = lines.lastIndexOf("### Drift", heading);
	if (start >= 0) {
		for (const line of lines.slice(start + 1, heading)) {
			if (line.startsWith("### ")) break;
			if (line.startsWith("- ")) drift.push(line.slice(2));
		}
	}
	return { ok: result[1] === "OK", outcome: result[2].trim(), drift };
}

export function runLink(run: WorkflowRun): string {
	return `[run #${run.run_number}](<${run.html_url}>)`;
}

export function commitLink(sha: string): string {
	return `[\`${sha.slice(0, 7)}\`](<https://github.com/${LOM_RELEASE}/commit/${sha}>)`;
}

export function renderReport(report: Report, run: WorkflowRun): string {
	const lines = [`${report.ok ? "✅ **OK**" : "❌ **FAILED**"}: ${clip(report.outcome)} · ${runLink(run)}`];
	if (!report.ok && report.outcome.startsWith("drift:")) {
		lines.push("Someone changed Staging by hand, outside lom-release, so nothing was applied. The differences:");
		lines.push(...report.drift.slice(0, MAX_DRIFT).map((item) => `- ${clip(item, 150)}`));
		if (report.drift.length > MAX_DRIFT) lines.push(`- …and ${report.drift.length - MAX_DRIFT} more (see the run)`);
	}
	return lines.join("\n");
}

/** The outcome of a finished run: its report's Result line, or what failed before the release tool reported. */
export async function runOutcome(github: RunReader, run: WorkflowRun): Promise<string> {
	const jobs = await github.jobs(run.id);
	const apply = jobs.find((job) => job.name === "apply");
	if (apply?.status === "completed" && apply.conclusion !== "skipped") {
		let report: Report | undefined;
		try {
			report = parseReport(await github.jobLog(apply.id));
		} catch (error) {
			return `The run ended **${run.conclusion}**, but its log could not be read (${(error as Error).message}). ${runLink(run)}`;
		}
		if (report) return renderReport(report, run);
	}
	if (run.conclusion === "success") return `The run succeeded without applying anything to Staging. ${runLink(run)}`;
	return `❌ **FAILED**: ${failure(jobs, run)}, before the release tool reported a result. ${runLink(run)}`;
}

function failure(jobs: Job[], run: WorkflowRun): string {
	const job = jobs.find((item) => item.conclusion === "failure") ?? jobs.find((item) => item.conclusion && item.conclusion !== "success");
	if (!job) return `the run ended ${run.conclusion ?? "without a conclusion"}`;
	const step = job.steps?.find((item) => item.conclusion === "failure");
	return `job \`${job.name}\` ${job.conclusion === "failure" ? "failed" : `ended ${job.conclusion}`}${step ? ` at step \`${step.name}\`` : ""}`;
}

/** One line for a run that may still be going. */
export async function runStatus(github: RunReader, run: WorkflowRun): Promise<string> {
	if (run.status === "completed") return runOutcome(github, run);
	return `⏳ Apply to Staging ${runLink(run)} is ${run.status.replace(/_/g, " ")}.`;
}

export type FollowOptions = {
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	interval?: number;
	limit?: number;
};

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * Follows the Staging run of a commit until it finishes, calling `update` with a status text whenever it changes.
 * A cancelled run (usually superseded: a newer queued run cancels a pending one) hands over to the newest later run on
 * main, which includes the commit because main only moves forward. Gives up after `limit` milliseconds; a failing `update` (the message is gone) rejects.
 */
export async function followRun(github: RunReader, sha: string, update: (status: string) => Promise<void>, options: FollowOptions = {}): Promise<void> {
	const { sleep = wait, now = Date.now, interval = 20_000, limit = 2 * 60 * 60_000 } = options;
	const deadline = now() + limit;
	const notes: string[] = [];
	let shown = "";
	const show = async (status: string) => {
		const text = [...notes, status].join("\n");
		if (text === shown) return;
		shown = text;
		await update(text);
	};
	let run: WorkflowRun | undefined;
	while (now() < deadline) {
		await sleep(interval);
		let status: string;
		let done = false;
		try {
			if (run) run = await github.run(run.id);
			else run = (await github.runs({ head_sha: sha })).sort((a, b) => b.id - a.id)[0];
			if (!run) status = "⏳ Waiting for the Apply to Staging run to start.";
			else if (run.status !== "completed") status = await runStatus(github, run);
			else {
				if (run.conclusion === "cancelled") {
					const current = run;
					const later = (await github.runs({ branch: "main" }))
						.filter((item) => item.run_number > current.run_number)
						.sort((a, b) => b.run_number - a.run_number)[0];
					if (later) {
						notes.push(`${runLink(current)} was cancelled. Following ${runLink(later)}, the newest later run on main, which includes this change.`);
						run = later;
						continue;
					}
				}
				status = await runOutcome(github, run);
				done = true;
			}
		} catch {
			// GitHub hiccups are retried on the next poll; the deadline bounds them.
			continue;
		}
		await show(status);
		if (done) return;
	}
	await show(`Stopped following the run after ${Math.round(limit / 60_000)} minutes. Use \`/staging status\` for its outcome.`);
}
