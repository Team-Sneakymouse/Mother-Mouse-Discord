import assert from "node:assert/strict";
import { test } from "node:test";
import { followRun, parseReport, runOutcome } from "../src/Staging/runs.ts";
import type { Job, WorkflowRun } from "../src/utils/LomRelease.ts";

const stamp = (lines: string[]) => lines.map((line, index) => `2026-12-17T10:00:${String(index).padStart(2, "0")}.1234567Z ${line}`).join("\r\n");
const report = (drift: string[], result: string) =>
	stamp([
		"Resolved 150 jars from Maven (2 disabled by the overlay).",
		"",
		"## lom-release: `staging`",
		"",
		"### Drift",
		"",
		...(drift.length ? drift.map((item) => `- ${item}`) : ["No drift: the server matches the record."]),
		"",
		"### Plan",
		"",
		"149 kept, 1 to upload, 0 to rename, 1 to move to the backup.",
		"- upload `plugins/SneakyMisc-2.jar` (`io.github.team-sneakymouse:SneakyMisc:2`)",
		"",
		"### Result",
		"",
		result,
	]);

function run(id: number, fields: Partial<WorkflowRun> = {}): WorkflowRun {
	return {
		id,
		run_number: id,
		event: "push",
		status: "completed",
		conclusion: "success",
		head_sha: `sha${id}`,
		head_branch: "main",
		html_url: `https://github.com/Team-Sneakymouse/lom-release/actions/runs/${id}`,
		created_at: "2026-12-17T10:00:00Z",
		...fields,
	};
}
const applyJob = (conclusion = "success"): Job => ({ id: 99, name: "apply", status: "completed", conclusion });

test("the report's Result line and drift bullets are read from a timestamped job log", () => {
	assert.deepEqual(parseReport(report([], "**OK**: applied the plan; the server started healthy.")), {
		ok: true,
		outcome: "applied the plan; the server started healthy.",
		drift: [],
	});
	assert.deepEqual(
		parseReport(
			report(
				["added `plugins/Hand-1.jar`", "changed `plugins/SneakyMisc-1.jar`"],
				"**FAILED**: drift: 2 differences between the server and the record; add the change to this repo or undo it on the server, then run again",
			),
		)?.drift,
		["added `plugins/Hand-1.jar`", "changed `plugins/SneakyMisc-1.jar`"],
	);
	assert.equal(parseReport(stamp(["Run java tool/Release.java staging", "Error: Process completed with exit code 1."])), undefined);
});

test("a drift failure says Staging was changed by hand and lists at most ten differences", async () => {
	const drift = Array.from({ length: 12 }, (_, index) => `added \`plugins/Hand${index}.jar\``);
	const github = {
		jobs: async () => [{ id: 1, name: "test", status: "completed", conclusion: "success" }, applyJob("failure")],
		jobLog: async () => report(drift, "**FAILED**: drift: 12 differences between the server and the record"),
	};
	const text = await runOutcome(github as never, run(5, { conclusion: "failure" }));
	assert.match(text, /^❌ \*\*FAILED\*\*: drift: 12 differences/);
	assert.match(text, /changed Staging by hand, outside lom-release, so nothing was applied/);
	assert.match(text, /Hand9\.jar/);
	assert.doesNotMatch(text, /Hand10\.jar/);
	assert.match(text, /and 2 more/);
});

test("a run that fails before the release tool reports names the failed job and step", async () => {
	const github = {
		jobs: async () => [
			{ id: 1, name: "test", status: "completed", conclusion: "success" },
			{ ...applyJob("failure"), steps: [{ name: "Check secrets", status: "completed", conclusion: "failure" }] },
		],
		jobLog: async () => stamp(["PANEL_URL: Infisical must provide PANEL_URL"]),
	};
	const text = await runOutcome(github as never, run(6, { conclusion: "failure" }));
	assert.match(text, /FAILED\*\*: job `apply` failed at step `Check secrets`, before the release tool reported a result/);
	assert.match(text, /runs\/6/);
});

test("a run cancelled by a later push hands over to the newest later run on main", async () => {
	const updates: string[] = [];
	const queries: Record<string, string>[] = [];
	const github = {
		async runs(query: Record<string, string>) {
			queries.push(query);
			if (query.head_sha) return [run(10, { conclusion: "cancelled", head_sha: "mine" })];
			return [run(12, { status: "queued", conclusion: null }), run(11, { conclusion: "cancelled" }), run(10, { conclusion: "cancelled" }), run(9)];
		},
		run: async (id: number) => run(id),
		jobs: async () => [applyJob()],
		jobLog: async () => report([], "**OK**: applied the plan; the server started healthy."),
	};
	let clock = 0;
	await followRun(github as never, "mine", async (text) => void updates.push(text), {
		sleep: async (ms) => {
			clock += ms;
		},
		now: () => clock,
	});
	assert.deepEqual(queries, [{ head_sha: "mine" }, { branch: "main", event: "push" }]);
	assert.equal(updates.length, 1);
	assert.match(updates[0], /run #10\].*was cancelled: a later push superseded it\. Following \[run #12\]/);
	assert.match(updates[0], /✅ \*\*OK\*\*: applied the plan/);
});

test("following gives up after the time limit and points to /staging status", async () => {
	const updates: string[] = [];
	let clock = 0;
	const github = {
		runs: async () => [run(3, { status: "in_progress", conclusion: null })],
		run: async () => run(3, { status: "in_progress", conclusion: null }),
	};
	await followRun(github as never, "sha", async (text) => void updates.push(text), {
		sleep: async (ms) => {
			clock += ms;
		},
		now: () => clock,
		limit: 60_000,
		interval: 20_000,
	});
	assert.deepEqual(updates, [
		"⏳ Apply to Staging [run #3](<https://github.com/Team-Sneakymouse/lom-release/actions/runs/3>) is in progress.",
		"Stopped following the run after 1 minutes. Use `/staging status` for its outcome.",
	]);
});
