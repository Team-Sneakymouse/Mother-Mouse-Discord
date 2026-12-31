import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { Client } from "discord.js";
import GithubPrStatus, {
	applyRowUpdates,
	collectOpenPullRequests,
	createDigestRunner,
	createGithubApi,
	fetchRowUpdates,
	formatDigest,
	formatIssueAlert,
	formatPullRequestAlert,
	handleMergeButton,
	handleRefreshCommand,
	issueAlert,
	issueExcerpt,
	markMerged,
	pullRequestAlert,
	reviewAlert,
	reviewCommentAlert,
	reviewStatusAlert,
	reviewVerdict,
} from "../src/GithubPrStatus.ts";
import { DEV_UPDATE_THREAD } from "../src/utils/DevUpdateThread.ts";

const PR_CHANNEL = "808030927937994772";

test("real HTTP authentication, rate-limit, server and timeout failures are logged without posting or leaking credentials", async () => {
	let status = 401;
	let hang = false;
	const server = createServer((request, response) => {
		assert.equal(request.headers.authorization, "Bearer test-only-not-a-real-token");
		if (hang) return;
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ message: "private diagnostic" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const api = createGithubApi("test-only-not-a-real-token");
	api.defaults.baseURL = `http://127.0.0.1:${address.port}`;
	api.defaults.proxy = false;
	api.defaults.timeout = 100;
	const errors: string[] = [];
	const sent: unknown[] = [];
	const run = createDigestRunner({
		collect: () => collectOpenPullRequests(api),
		send: async (message) => {
			sent.push(message);
		},
		logError: (message) => errors.push(message),
	});
	try {
		for (status of [401, 403, 429, 500]) await run();
		hang = true;
		await run();
		assert.equal(errors.length, 5);
		assert.deepEqual(sent, []);
		assert.ok(errors.every((message) => message.includes("collection failed") && !message.includes("test-only") && !message.includes("private diagnostic")));
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
			server.closeAllConnections();
		});
	}
});

test("missing configuration logs once without registering a schedule", () => {
	const client = new Client({ intents: [] });
	const errors: unknown[][] = [];
	const originalError = console.error;
	console.error = (...args) => {
		errors.push(args);
	};
	try {
		assert.equal(GithubPrStatus(client, ""), undefined);
		assert.equal(client.listenerCount("clientReady"), 0);
		assert.equal(errors.length, 1);
	} finally {
		console.error = originalError;
	}
});

test("empty organization needs only one request and returns an empty snapshot", async () => {
	let calls = 0;
	assert.deepEqual(
		await collectOpenPullRequests({
			get: async () => {
				calls++;
				return { data: [] };
			},
		}),
		[],
	);
	assert.equal(calls, 1);
});

test("accepts organization case variants without changing repository identifiers", async () => {
	for (const full_name of ["team-sneakymouse/MixedCase.Repo", "tEaM-SnEaKyMoUsE/MixedCase.Repo"]) {
		const calls: string[] = [];
		const result = await collectOpenPullRequests({
			get: async (path) => {
				calls.push(path);
				return { data: path.startsWith("/orgs/") ? [{ full_name }] : [pr(1)] };
			},
		});
		assert.deepEqual(result, [{ repository: full_name, ...pr(1) }]);
		assert.deepEqual(calls, ["/orgs/Team-Sneakymouse/repos", `/repos/${full_name}/pulls`]);
	}
});

test("rejects repositories from a foreign organization regardless of case", async () => {
	for (const full_name of ["OtherOrg/repo", "otherorg/repo"]) {
		await assert.rejects(collectOpenPullRequests({ get: async () => ({ data: [{ full_name }] }) }));
	}
});

test("rejects oversized repository names before producing invalid Discord chunks", async () => {
	await assert.rejects(collectOpenPullRequests({ get: async (path) => ({ data: path.startsWith("/orgs/") ? [repo("x".repeat(2000))] : [pr(1)] }) }));
});

test("GitHub client uses authenticated fixed-origin requests, bounded timeout and no redirects", () => {
	const api = createGithubApi("test-only-not-a-real-token");
	assert.equal(api.defaults.baseURL, "https://api.github.com");
	assert.equal(api.defaults.headers.Authorization, "Bearer test-only-not-a-real-token");
	assert.equal(api.defaults.timeout, 15000);
	assert.equal(api.defaults.maxRedirects, 0);
	assert.equal(api.defaults.headers["X-GitHub-Api-Version"], "2022-11-28");
});

test("production wiring schedules noon UTC after Discord ready, targets the exact channel and stays DST-independent", async () => {
	const client = new Client({ intents: [] });
	const sent: unknown[] = [];
	client.channels.fetch = async (id) => {
		assert.equal(id, "808030927937994772");
		return {
			isSendable: () => true,
			send: async (message: unknown) => {
				sent.push(message);
			},
		} as never;
	};
	const api = { get: async (path: string) => ({ data: path.startsWith("/orgs/") ? [repo("test")] : [pr(1)] }) };
	const job = GithubPrStatus(client, "test-only-not-a-real-token", api);
	assert.ok(job);
	try {
		assert.equal(job.running, false);
		assert.equal(job.cronTime.timeZone, "Etc/UTC");
		for (const date of ["2026-03-28T12:01:00Z", "2026-10-24T12:01:00Z"]) {
			const next = job.cronTime.getNextDateFrom(new Date(date), "Etc/UTC");
			assert.equal(next.hour, 12);
			assert.equal(next.minute, 0);
			assert.equal(next.second, 0);
			assert.equal(next.day, new Date(date).getUTCDate() + 1);
		}
		client.emit("clientReady", client as never);
		assert.equal(job.running, true);
		await job.fireOnTick();
		assert.equal(sent.length, 1);
	} finally {
		job.stop();
	}
	const bot = readFileSync(new URL("../src/bot.ts", import.meta.url), "utf8");
	assert.match(bot, /if \(process.env.PRODUCTION === "TRUE"\) \{[\s\S]*GithubPrStatus\(client\);/);
});

test("runner is silent for no PRs and reports unchanged PRs on successive days without mentions or embeds", async () => {
	const sent: unknown[] = [];
	const errors: string[] = [];
	let entries = [] as Awaited<ReturnType<typeof collectOpenPullRequests>>;
	const run = createDigestRunner({
		collect: async () => entries,
		send: async (message) => {
			sent.push(message);
		},
		logError: (message) => errors.push(message),
	});
	await run();
	assert.deepEqual(sent, []);
	entries = [{ repository: "Team-Sneakymouse/test", ...pr(1) }];
	await run();
	await run();
	assert.equal(sent.length, 2);
	assert.deepEqual(sent[0], sent[1]);
	assert.deepEqual(sent[0], formatDigest(entries)[0]);
	assert.deepEqual(JSON.parse(JSON.stringify(sent[0])).allowedMentions, { parse: [], users: [], roles: [], repliedUser: false });
	assert.equal((sent[0] as { flags: number }).flags, 1 << 15);
	assert.deepEqual(errors, []);
});

test("runner logs failed collection separately, sends no partial digest and releases its overlap guard", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let calls = 0;
	const sent: unknown[] = [];
	const errors: string[] = [];
	const run = createDigestRunner({
		collect: async () => {
			calls++;
			await gate;
			throw new Error("secret token must not be logged");
		},
		send: async (message) => {
			sent.push(message);
		},
		logError: (message) => errors.push(message),
	});
	const first = run();
	await run();
	assert.equal(calls, 1);
	release();
	await first;
	await run();
	assert.equal(calls, 2);
	assert.deepEqual(sent, []);
	assert.equal(errors.length, 2);
	assert.ok(errors.every((message) => message.includes("collection failed") && !message.includes("secret")));
});

test("collection propagates later-page and malformed response errors rather than returning partial results", async () => {
	for (const data of [null, { message: "rate limited" }, [{ full_name: "OtherOrg/repo" }], [repo("x".repeat(2000))]]) {
		await assert.rejects(collectOpenPullRequests({ get: async () => ({ data }) }));
	}
	await assert.rejects(
		collectOpenPullRequests({
			get: async (path, options) => {
				if (path.startsWith("/orgs/")) return { data: [repo("test")] };
				if (options.params.page === 1) return { data: Array.from({ length: 100 }, (_, i) => pr(i + 1)) };
				throw new Error("page 2 failed");
			},
		}),
		/page 2 failed/,
	);
});

test("send failures stop remaining parts, log delivery stage, and allow the next run", async () => {
	const entries = Array.from({ length: 100 }, (_, i) => ({ repository: "Team-Sneakymouse/test", ...pr(i + 1) }));
	let sends = 0;
	const errors: string[] = [];
	const run = createDigestRunner({
		collect: async () => entries,
		send: async () => {
			sends++;
			throw new Error("Discord denied");
		},
		logError: (message) => errors.push(message),
	});
	await run();
	await run();
	assert.equal(sends, 2);
	assert.equal(errors.length, 2);
	assert.ok(errors.every((message) => message.includes("delivery failed (0/") && !message.includes("denied")));
});

// Flatten a built message into its text contents and buttons.
function inspect(message: unknown) {
	const json = JSON.parse(JSON.stringify(message)) as { components: unknown[] };
	const texts: string[] = [];
	const buttons: { custom_id?: string; url?: string; label: string; disabled?: boolean; style: number }[] = [];
	let count = 0;
	const walk = (node: unknown) => {
		if (Array.isArray(node)) return node.forEach(walk);
		if (!node || typeof node !== "object") return;
		count++;
		const record = node as Record<string, unknown>;
		if (record.type === 10) texts.push(record.content as string);
		if (record.type === 2) buttons.push(record as never);
		walk(record.components);
		walk(record.accessory);
	};
	walk(json.components);
	return { texts, buttons, count };
}

test("formats deterministic repository groups, safe titles/authors, draft labels, complete links and a merge button per PR", () => {
	const entries = [
		{ repository: "Team-Sneakymouse/z", ...pr(8), draft: false },
		{ repository: "Team-Sneakymouse/a", ...pr(2), title: "@everyone **hi**\n<@123>", user: null },
		{ repository: "Team-Sneakymouse/a", ...pr(1), title: "😀".repeat(2000) },
	];
	const messages = formatDigest(entries);
	assert.deepEqual(JSON.parse(JSON.stringify(messages)), JSON.parse(JSON.stringify(formatDigest([...entries].reverse()))));
	assert.deepEqual(formatDigest([]), []);
	assert.equal(messages.length, 1);
	assert.equal(messages[0].content, undefined);
	const { texts, buttons } = inspect(messages[0]);
	const text = texts.join("\n");
	assert.ok(text.indexOf("Team-Sneakymouse/a") < text.indexOf("Team-Sneakymouse/z"));
	assert.ok(text.indexOf("/a/pull/1") < text.indexOf("/a/pull/2"));
	assert.ok(text.includes("[DRAFT]"));
	assert.ok(text.includes("unknown author"));
	assert.ok(!text.includes("@everyone"));
	assert.ok(!text.includes("<@123>"));
	assert.ok(!text.includes("**hi**"));
	for (const entry of entries) assert.ok(text.includes(`https://github.com/${entry.repository}/pull/${entry.number}`));
	assert.deepEqual(
		buttons.map((button) => [button.custom_id, button.url, button.label, button.style, button.disabled ?? false]),
		[
			[undefined, "https://github.com/Team-Sneakymouse/a/pull/1", "Open draft", 5, false],
			[undefined, "https://github.com/Team-Sneakymouse/a/pull/2", "Open draft", 5, false],
			["ghpr-merge:z:8", undefined, "Merge", 3, false],
		],
	);
});

test("splits into messages within Discord's Components V2 limits without splitting a PR", () => {
	const many = formatDigest(Array.from({ length: 100 }, (_, i) => ({ repository: "Team-Sneakymouse/a", ...pr(i + 1) })));
	assert.ok(many.length > 1);
	let buttons = 0;
	many.forEach((message, i) => {
		const view = inspect(message);
		assert.ok(view.count <= 40);
		assert.ok(view.texts.join("").length <= 4000);
		assert.ok(view.texts[0].includes(`Part ${i + 1}/${many.length}`));
		assert.ok(view.texts[1].includes("Team-Sneakymouse/a"));
		buttons += view.buttons.length;
	});
	assert.equal(buttons, 100);
	const long = formatDigest(Array.from({ length: 12 }, (_, i) => ({ repository: "Team-Sneakymouse/a", ...pr(i + 1), title: "x".repeat(1000) })));
	assert.ok(long.every((message) => inspect(message).texts.join("").length <= 4000));
});

test("repository names that overflow the custom id are truncated, keeping the merge button", () => {
	const name = "r".repeat(100);
	const { buttons } = inspect(formatDigest([{ repository: `Team-Sneakymouse/${name}`, ...pr(12345), draft: false }])[0]);
	const id = buttons[0].custom_id as string;
	assert.equal(id.length, 100);
	assert.ok(id.endsWith("~:12345"));
	assert.ok(`Team-Sneakymouse/${name}`.toLowerCase().startsWith(`team-sneakymouse/${id.slice("ghpr-merge:".length, -"~:12345".length)}`));
	assert.equal(buttons[0].label, "Merge");
	assert.equal(buttons[0].url, undefined);
});

function clickHarness(options: { admin?: boolean; roles?: unknown; customId?: string; repos?: string[]; put?: () => Promise<{ data: unknown }> } = {}) {
	const message = formatDigest([
		{ repository: "Team-Sneakymouse/a", ...pr(1), draft: false },
		{ repository: "Team-Sneakymouse/a", ...pr(2), draft: false },
	])[0];
	const wire = JSON.parse(JSON.stringify(message)).components as unknown[];
	const calls: string[] = [];
	const puts: string[] = [];
	const gets: string[] = [];
	const interaction = {
		customId: options.customId ?? "ghpr-merge:a:2",
		memberPermissions: { has: () => options.admin ?? true },
		member: { roles: options.roles ?? [] },
		user: { username: "dani" },
		message: { fetch: async () => ({ components: wire.map((component) => ({ toJSON: () => component })) }) },
		reply: async (payload: unknown) => calls.push(`reply:${JSON.stringify(payload)}`),
		deferUpdate: async () => calls.push("deferUpdate"),
		followUp: async (payload: { content: string }) => calls.push(`followUp:${payload.content}`),
		editReply: async (payload: unknown) => calls.push(`editReply:${JSON.stringify(payload)}`),
	};
	const api = {
		get: async (path: string) => {
			gets.push(path);
			return { data: (options.repos ?? []).map((full_name) => ({ full_name })) };
		},
		put: async (path: string) => {
			puts.push(path);
			return options.put ? options.put() : { data: { merged: true } };
		},
	};
	return { interaction, api, calls, puts, gets, wire };
}

test("merge button merges using only the custom id and greys out just that button in place", async () => {
	const { interaction, api, calls, puts, wire } = clickHarness();
	await handleMergeButton(interaction as never, api);
	assert.deepEqual(puts, ["/repos/Team-Sneakymouse/a/pulls/2/merge"]);
	assert.equal(calls[0], "deferUpdate");
	assert.equal(calls.length, 2);
	const edited = JSON.parse(calls[1].slice("editReply:".length)).components;
	const before = inspect({ components: wire });
	const after = inspect({ components: edited });
	assert.deepEqual(after.buttons[0], before.buttons[0]);
	assert.equal(after.buttons[1].disabled, true);
	assert.equal(after.buttons[1].style, 2);
	assert.equal(after.buttons[1].label, "Merged by dani");
	assert.deepEqual(after.texts, before.texts);
});

test("merge button refuses members who are neither Tech Team nor administrators without calling GitHub", async () => {
	for (const roles of [[], ["1"], { cache: new Map() }]) {
		const { interaction, api, calls, puts } = clickHarness({ admin: false, roles });
		await handleMergeButton(interaction as never, api);
		assert.deepEqual(puts, []);
		assert.equal(calls.length, 1);
		assert.ok(calls[0].startsWith("reply:") && calls[0].includes("Tech Team"));
	}
});

test("the Tech Team role may merge, whether roles arrive as ids or as a cached manager", async () => {
	for (const roles of [["1", "816744626751799366"], { cache: new Map([["816744626751799366", {}]]) }]) {
		const { interaction, api, puts } = clickHarness({ admin: false, roles });
		await handleMergeButton(interaction as never, api);
		assert.deepEqual(puts, ["/repos/Team-Sneakymouse/a/pulls/2/merge"]);
	}
});

test("a truncated id is resolved to the single matching repository before merging", async () => {
	const full = `Team-Sneakymouse/${"r".repeat(100)}`;
	const { interaction, api, puts, gets } = clickHarness({ customId: `ghpr-merge:${"r".repeat(80)}~:7`, repos: ["Team-Sneakymouse/other", full] });
	await handleMergeButton(interaction as never, api);
	assert.deepEqual(gets, ["/orgs/Team-Sneakymouse/repos"]);
	assert.deepEqual(puts, [`/repos/${full}/pulls/7/merge`]);
});

test("an ambiguous or unknown truncated id merges nothing and says why", async () => {
	for (const repos of [[], ["Team-Sneakymouse/rrrr-1", "Team-Sneakymouse/rrrr-2"]]) {
		const { interaction, api, calls, puts } = clickHarness({ customId: "ghpr-merge:rrrr~:7", repos });
		const originalError = console.error;
		console.error = () => {};
		try {
			await handleMergeButton(interaction as never, api);
		} finally {
			console.error = originalError;
		}
		assert.deepEqual(puts, []);
		assert.ok(calls.at(-1)?.startsWith("followUp:") && calls.at(-1)?.includes(`matches ${repos.length} repositories`));
		assert.ok(calls.every((call) => !call.startsWith("editReply:")));
	}
});

test("failed merges leave the message untouched and report privately without leaking credentials", async () => {
	const server = createServer((_request, response) => {
		response.writeHead(405, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ message: "Pull Request is not mergeable" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const real = createGithubApi("test-only-not-a-real-token");
	real.defaults.baseURL = `http://127.0.0.1:${address.port}`;
	real.defaults.proxy = false;
	const { interaction, calls } = clickHarness();
	const originalError = console.error;
	const logged: string[] = [];
	console.error = (...args) => {
		logged.push(args.join(" "));
	};
	try {
		await handleMergeButton(interaction as never, { get: (path, options) => real.get(path, options), put: (path) => real.put(path) });
	} finally {
		console.error = originalError;
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
			server.closeAllConnections();
		});
	}
	assert.equal(calls.length, 2);
	assert.equal(calls[0], "deferUpdate");
	assert.ok(calls[1].startsWith("followUp:") && calls[1].includes("Pull Request is not mergeable") && calls[1].includes("405"));
	assert.ok([...calls, ...logged].every((entry) => !entry.includes("test-only")));
});

test("a 200 response that did not merge is treated as a failure", async () => {
	const { interaction, api, calls } = clickHarness({ put: async () => ({ data: { merged: false } }) });
	const originalError = console.error;
	console.error = () => {};
	try {
		await handleMergeButton(interaction as never, api);
	} finally {
		console.error = originalError;
	}
	assert.ok(calls.every((call) => !call.startsWith("editReply:")));
});

test("markMerged only touches the matching button", () => {
	const tree = {
		components: [
			{ type: 9, accessory: { type: 2, custom_id: "a", label: "Merge", style: 3 } },
			{ type: 9, accessory: { type: 2, custom_id: "b", label: "Merge", style: 3 } },
		],
	};
	const result = markMerged(tree, "a", "x") as typeof tree;
	assert.equal((result.components[0].accessory as { disabled?: boolean }).disabled, true);
	assert.deepEqual(result.components[1], tree.components[1]);
});

const repo = (name: string) => ({ full_name: `Team-Sneakymouse/${name}`, private: true });
const pr = (number: number) => ({ number, title: `Change ${number}`, user: { login: "author" }, draft: true, head: { sha: "abc123" } });

test("collects every repository and open PR page, including private repositories and drafts", async () => {
	const calls: { path: string; params: Record<string, unknown> }[] = [];
	const api = {
		async get(path: string, options: { params: Record<string, unknown> }) {
			calls.push({ path, params: options.params });
			const page = options.params.page;
			if (path === "/orgs/Team-Sneakymouse/repos") return { data: page === 1 ? Array.from({ length: 100 }, (_, i) => repo(`repo${i}`)) : [repo("last")] };
			if (path.endsWith("/last/pulls")) return { data: page === 1 ? Array.from({ length: 100 }, (_, i) => pr(i + 1)) : [pr(101)] };
			return { data: [] };
		},
	};
	const result = await collectOpenPullRequests(api);
	assert.equal(result.length, 101);
	assert.deepEqual(result[100], { repository: "Team-Sneakymouse/last", ...pr(101) });
	assert.equal(calls.filter((call) => call.path.endsWith("/pulls")).length, 102);
	assert.ok(calls.every((call) => call.params.per_page === 100));
	assert.ok(calls.filter((call) => call.path.endsWith("/pulls")).every((call) => call.params.state === "open"));
	assert.equal(calls[0].params.type, "all");
});

function refreshHarness(live: Record<number, { state?: string; merged?: boolean; draft?: boolean; merged_by?: string; closed_by?: string | null }>) {
	const message = formatDigest([1, 2, 3, 4, 5].map((number) => ({ repository: "Team-Sneakymouse/a", ...pr(number), draft: number === 2 })))[0];
	const wire = JSON.parse(JSON.stringify(message)).components as unknown[];
	const gets: string[] = [];
	const api = {
		get: async (path: string) => {
			if (path.endsWith("/comments") || path.endsWith("/reviews")) return { data: [] };
			gets.push(path);
			const number = Number(path.split("/").at(-1));
			const pull = live[number];
			if (!pull) throw new Error("unexpected request");
			if (path.includes("/issues/")) return { data: { closed_by: pull.closed_by ? { login: pull.closed_by } : null } };
			return {
				data: {
					...pr(number),
					state: pull.state ?? "open",
					merged: !!pull.merged,
					draft: !!pull.draft,
					merged_by: pull.merged_by ? { login: pull.merged_by } : null,
				},
			};
		},
	};
	return { wire, api, gets };
}

test("refresh mirrors live PR state, keeps a recorded Discord merger and only asks for closers of closed PRs", async () => {
	const { wire, api, gets } = refreshHarness({
		1: { draft: true },
		2: {},
		3: { state: "closed", merged: true, merged_by: "gh-merger" },
		4: { state: "closed", closed_by: "gh-closer" },
	});
	const clicked = markMerged(wire, "ghpr-merge:a:5", "dani") as unknown[];
	const updates = await fetchRowUpdates(api, clicked);
	assert.deepEqual(gets, [
		"/repos/Team-Sneakymouse/a/pulls/1",
		"/repos/Team-Sneakymouse/a/pulls/2",
		"/repos/Team-Sneakymouse/a/pulls/3",
		"/repos/Team-Sneakymouse/a/pulls/4",
		"/repos/Team-Sneakymouse/a/issues/4",
	]);
	const { buttons, texts } = inspect({ components: applyRowUpdates(clicked, updates) });
	assert.deepEqual(
		buttons.map(({ label, style, disabled }) => [label, style, !!disabled]),
		[
			["Open draft", 5, false],
			["Merge", 3, false],
			["Merged by gh-merger", 2, true],
			["Closed by gh-closer", 4, true],
			["Merged by dani", 2, true],
		],
	);
	assert.equal(buttons[0].url, "https://github.com/Team-Sneakymouse/a/pull/1");
	assert.equal(buttons[1].custom_id, "ghpr-merge:a:2");
	const rows = texts.filter((text) => text.includes("/pull/"));
	assert.ok(rows[0].startsWith("[DRAFT] [#1]"));
	assert.ok(rows[1].startsWith("[#2]"));
	assert.equal(texts[0], (inspect({ components: wire }).texts as string[])[0]);
});

test("a reopened PR gets its Merge button back and an unknown closer still shows Closed", async () => {
	const { wire, api } = refreshHarness({ 1: { state: "closed", closed_by: null }, 2: {}, 3: {}, 4: {}, 5: {} });
	const closed = applyRowUpdates(wire, await fetchRowUpdates(api, wire));
	assert.equal(inspect({ components: closed }).buttons[0].label, "Closed");
	const reopened = refreshHarness({ 1: {}, 2: {}, 3: {}, 4: {}, 5: {} });
	const { buttons } = inspect({ components: applyRowUpdates(closed, await fetchRowUpdates(reopened.api, closed)) });
	assert.deepEqual([buttons[0].label, buttons[0].style, !!buttons[0].disabled], ["Merge", 3, false]);
});

function refreshInteraction(wire: unknown[], options: { author?: string; latest?: unknown[] } = {}) {
	const calls: string[] = [];
	const toMessage = (components: unknown[]) => components.map((component) => ({ toJSON: () => component }));
	const interaction = {
		client: { user: { id: "bot" } },
		targetMessage: {
			author: { id: options.author ?? "bot" },
			components: toMessage(wire),
			fetch: async () => ({ components: toMessage(options.latest ?? wire) }),
			edit: async (payload: unknown) => calls.push(`edit:${JSON.stringify(payload)}`),
		},
		reply: async (payload: { content: string }) => calls.push(`reply:${payload.content}`),
		deferReply: async () => calls.push("deferReply"),
		editReply: async (payload: { content: string }) => calls.push(`editReply:${payload.content}`),
	};
	return { interaction, calls };
}

test("refresh command edits only the targeted part and does not overwrite a merge clicked meanwhile", async () => {
	const { wire, api } = refreshHarness({ 1: {}, 2: {}, 3: {}, 4: {}, 5: { state: "closed", merged: true, merged_by: "gh" } });
	const latest = markMerged(wire, "ghpr-merge:a:5", "dani") as unknown[];
	const { interaction, calls } = refreshInteraction(wire, { latest });
	await handleRefreshCommand(interaction as never, api);
	assert.equal(calls.length, 3);
	assert.equal(calls[0], "deferReply");
	const { buttons } = inspect(JSON.parse(calls[1].slice("edit:".length)));
	assert.equal(buttons[4].label, "Merged by dani");
	assert.equal(buttons[1].label, "Merge");
	assert.equal(calls[2], "editReply:Refreshed 5 PRs: 4 open, 1 merged.");
});

test("refresh command refuses other messages and leaves the digest untouched when GitHub fails", async () => {
	const { wire, api, gets } = refreshHarness({});
	for (const target of [refreshInteraction(wire, { author: "someone" }), refreshInteraction([{ type: 10, content: "hello" }])]) {
		await handleRefreshCommand(target.interaction as never, api);
		assert.deepEqual(target.calls, ["reply:That is not a PR digest message."]);
	}
	assert.deepEqual(gets, []);
	const failing = refreshInteraction(wire);
	const originalError = console.error;
	console.error = () => {};
	try {
		await handleRefreshCommand(failing.interaction as never, api);
	} finally {
		console.error = originalError;
	}
	assert.equal(failing.calls.length, 2);
	assert.ok(failing.calls[1].startsWith("editReply:Could not refresh, nothing was changed"));
});

const pullRequestEvent = (action: string, overrides: Record<string, unknown> = {}) => ({
	action,
	pull_request: { ...pr(7), draft: false, title: "@everyone Add **mail**" },
	repository: repo("SneakyMail"),
	...overrides,
});

test("pull request alerts announce only newly opened PRs, in the dev update thread, with a Merge button", async () => {
	const sent: { channel: string; message: unknown }[] = [];
	const client = {
		channels: {
			fetch: async (id: string) => ({
				isThread: () => true,
				isSendable: () => true,
				send: async (message: unknown) => sent.push({ channel: id, message }),
			}),
		},
	};
	const alert = pullRequestAlert(client as never, { get: async () => assert.fail("announcing needs no lookup") });
	for (const action of ["labeled", "assigned"]) assert.equal(alert(pullRequestEvent(action)), undefined);
	const dependabot = pullRequestEvent("opened");
	dependabot.pull_request.user = { login: "dependabot[bot]" };
	assert.equal(alert(dependabot), undefined, "Dependabot PRs are left to the daily digest");
	assert.throws(() => alert({ action: "opened" }));
	assert.throws(() => alert(pullRequestEvent("opened", { repository: { full_name: "Elsewhere/SneakyMail" } })));
	const pending = alert(pullRequestEvent("opened"));
	assert.equal(sent.length, 0, "Nothing is posted until the delivery is claimed");
	await pending?.send();
	assert.equal(sent.length, 1);
	assert.equal(sent[0].channel, DEV_UPDATE_THREAD);
	const { texts, buttons } = inspect(sent[0].message);
	assert.equal(texts[0], "**New pull request in Team-Sneakymouse/SneakyMail**");
	assert.ok(texts[1].startsWith("[#7](https://github.com/Team-Sneakymouse/SneakyMail/pull/7) "));
	assert.ok(!texts[1].includes("@everyone") && !texts[1].includes("**mail**"));
	assert.deepEqual(
		buttons.map((button) => [button.custom_id, button.label]),
		[["ghpr-merge:SneakyMail:7", "Merge"]],
	);
	const draft = inspect(formatPullRequestAlert({ repository: "Team-Sneakymouse/a", ...pr(1) }));
	assert.ok(draft.texts[1].startsWith("[DRAFT] "));
	assert.equal(draft.buttons[0].label, "Open draft");
});

test("the refresh command works on pull request alerts", async () => {
	const wire = JSON.parse(JSON.stringify(formatPullRequestAlert({ repository: "Team-Sneakymouse/a", ...pr(3), draft: false }))).components as unknown[];
	const { api } = refreshHarness({ 3: { state: "closed", closed_by: "gh" } });
	const { interaction, calls } = refreshInteraction(wire);
	await handleRefreshCommand(interaction as never, api);
	assert.equal(calls[2], "editReply:Refreshed 1 PRs: 1 closed.");
	assert.equal(inspect(JSON.parse(calls[1].slice("edit:".length))).buttons[0].label, "Closed by gh");
});

/** The PR channel and the dev update thread, holding real wire-format messages, and a GitHub API serving one mutable PR. */
function liveChannel(number: number) {
	type Wire = { id?: number; [key: string]: unknown };
	const messages: {
		id: string;
		channel: string;
		author: { id: string };
		components: { toJSON(): unknown }[];
		edits: number;
		edit(payload: unknown): Promise<void>;
	}[] = [];
	// Discord assigns every component an id and returns it with the message.
	const receive = (payload: unknown) => {
		let next = 1;
		const assign = (node: unknown): unknown => {
			if (Array.isArray(node)) return node.map(assign);
			if (!node || typeof node !== "object") return node;
			const record = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, assign(value)])) as Wire;
			return "type" in record ? { ...record, id: record.id ?? next++ } : record;
		};
		const components = assign(JSON.parse(JSON.stringify((payload as { components: unknown }).components))) as unknown[];
		return components.map((component) => ({ toJSON: () => component }));
	};
	const post = (payload: unknown, author = "bot", channel = DEV_UPDATE_THREAD) => {
		const message = {
			id: String(messages.length + 1),
			channel,
			author: { id: author },
			components: receive(payload),
			edits: 0,
			edit: async (update: unknown) => {
				message.edits++;
				message.components = receive(update);
			},
		};
		messages.push(message);
		return message;
	};
	const client = {
		user: { id: "bot" },
		channels: {
			fetch: async (id: string) => {
				assert.ok([PR_CHANNEL, DEV_UPDATE_THREAD].includes(id));
				return {
					isThread: () => id === DEV_UPDATE_THREAD,
					isSendable: () => true,
					send: async (payload: unknown) => post(payload, "bot", id),
					messages: {
						fetch: async ({ limit, before }: { limit: number; before?: string }) => {
							const older = messages.filter((message) => message.channel === id && (!before || Number(message.id) < Number(before)));
							return new Map(
								older
									.reverse()
									.slice(0, limit)
									.map((message) => [message.id, message]),
							);
						},
					},
				};
			},
		},
	};
	const live: Record<string, unknown> = { ...pr(number), draft: false, state: "open", merged: false, merged_by: null };
	const reviews: { user: { login: string }; body: string; submitted_at?: string }[] = [];
	const comments: { user: { login: string }; body: string; created_at: string }[] = [];
	const api = {
		get: async (path: string) => {
			if (path === `/repos/Team-Sneakymouse/a/issues/${number}/comments`) return { data: comments };
			if (path === `/repos/Team-Sneakymouse/a/pulls/${number}/reviews`) return { data: reviews };
			if (path === "/repos/Team-Sneakymouse/a/pulls") return { data: live.state === "open" ? [{ ...pr(1), draft: false, head: { sha: "other" } }, live] : [] };
			if (path === `/repos/Team-Sneakymouse/a/issues/${number}`) return { data: { closed_by: { login: "gh-closer" } } };
			assert.equal(path, `/repos/Team-Sneakymouse/a/pulls/${number}`);
			return { data: live };
		},
	};
	const event = (action: string) => ({ action, pull_request: live, repository: repo("a") });
	const row = (index: number) => {
		const { texts, buttons } = inspect({ components: messages[index].components.map((component) => component.toJSON()) });
		const position = texts.filter((text) => text.includes("/pull/")).findIndex((text) => text.includes(`/pull/${number})`));
		return { text: texts.filter((text) => text.includes("/pull/"))[position], button: buttons[position] };
	};
	return { client: client as never, api, live, reviews, comments, messages, post, event, row };
}

test("pull request events update every message showing that PR and leave other rows and messages alone", async () => {
	const { client, api, live, messages, post, event, row } = liveChannel(41);
	const pull = { repository: "Team-Sneakymouse/a", ...pr(41), draft: false };
	const other = { repository: "Team-Sneakymouse/a", ...pr(40), draft: false };
	post(formatPullRequestAlert(pull)); // 0
	post(formatDigest([other, pull])[0], "bot", PR_CHANNEL); // 1
	post(formatPullRequestAlert(other)); // 2
	post(formatPullRequestAlert(pull), "someone else"); // 3
	const alert = pullRequestAlert(client, api);

	await alert(event("edited"))?.send();
	assert.deepEqual(
		messages.map((message) => message.edits),
		[0, 0, 0, 0],
		"Nothing visible changed",
	);

	live.title = "Better title";
	live.draft = true;
	await alert(event("converted_to_draft"))?.send();
	for (const index of [0, 1]) {
		assert.ok(row(index).text.startsWith("[DRAFT] [#41]") && row(index).text.includes("Better title"));
		assert.equal(row(index).button.label, "Open draft");
	}

	Object.assign(live, { draft: false, state: "closed" });
	await alert(event("closed"))?.send();
	for (const index of [0, 1]) assert.equal(row(index).button.label, "Closed by gh-closer");
	Object.assign(live, { merged: true, merged_by: { login: "gh-merger" } });
	await alert(event("closed"))?.send();
	for (const index of [0, 1]) assert.equal(row(index).button.label, "Merged by gh-merger");

	const digest = inspect({ components: messages[1].components.map((component) => component.toJSON()) });
	assert.equal(digest.buttons[0].label, "Merge", "The other PR in the digest is untouched");
	assert.deepEqual(
		messages.map((message) => message.edits),
		[3, 3, 0, 0],
	);
});

test("an alert is still updated after many pushes were posted below it in the thread", async () => {
	const { client, api, live, post, event, row } = liveChannel(47);
	post(formatPullRequestAlert({ repository: "Team-Sneakymouse/a", ...pr(47), draft: false }));
	for (let push = 0; push < 250; push++) post({ components: [] });
	live.state = "closed";
	await pullRequestAlert(client, api)(event("closed"))?.send();
	assert.equal(row(0).button.label, "Closed by gh-closer");
});

const marker = (verdict: string, head: string | null = "abc123", v: unknown = 1) =>
	`<!-- pr-review ${JSON.stringify({ v, verdict, head })} -->\n**Findings**\n\nDo not merge.`;
const reviewer = { login: "MotherMouse" };

test("only our reviewer's marker at the very start of the text counts as a verdict", () => {
	for (const verdict of ["pass", "block", "incomplete", "skipped"]) {
		assert.deepEqual(reviewVerdict({ user: reviewer, body: marker(verdict) }), { v: 1, verdict, head: "abc123" });
	}
	assert.deepEqual(reviewVerdict({ user: reviewer, body: marker("failed", null) }), { v: 1, verdict: "failed", head: null });
	for (const user of [{ login: "dani" }, { login: "MotherMouse[bot]" }, null]) assert.equal(reviewVerdict({ user, body: marker("block") }), undefined);
	for (const body of [
		null,
		"",
		`> quoted\n${marker("block")}`,
		` ${marker("block")}`,
		marker("block", "abc123", 2),
		marker("maybe"),
		'<!-- pr-review {"v":1,"verdict":"block"} -->',
		"<!-- pr-review {broken} -->",
		'<!-- pr-review {"v":1,\n"verdict":"block","head":"abc123"} -->',
	]) {
		assert.equal(reviewVerdict({ user: reviewer, body }), undefined, String(body));
	}
});

test("a blocking review turns the button into a red, working Merge anyway until a push or a newer verdict", async () => {
	const { client, api, live, reviews, comments, post, event, row } = liveChannel(46);
	post(formatPullRequestAlert({ repository: "Team-Sneakymouse/a", ...pr(46), draft: false }));
	const shown = () => [row(0).button.label, row(0).button.style, !!row(0).button.disabled];
	const review = async (body: string, submitted_at: string) => {
		reviews.push({ user: reviewer, body, submitted_at });
		await reviewAlert(client, api)({ action: "submitted", review: { user: reviewer, body }, pull_request: { number: 46 }, repository: repo("a") })?.send();
	};
	const comment = async (body: string, created_at: string) => {
		comments.push({ user: reviewer, body, created_at });
		const issue = { number: 46, pull_request: {} };
		await reviewCommentAlert(client, api)({ action: "created", issue, comment: { user: reviewer, body }, repository: repo("a") })?.send();
	};

	await review(marker("block"), "2026-12-28T14:00:00Z");
	assert.deepEqual(shown(), ["Merge anyway", 4, false]);
	assert.equal(row(0).button.custom_id, "ghpr-merge:a:46");

	// Reviews do not run again after a push, so the push counts as the fix.
	live.head = { sha: "def456" };
	await pullRequestAlert(client, api)(event("synchronize"))?.send();
	assert.deepEqual(shown(), ["Merge", 3, false]);

	for (const verdict of ["pass", "incomplete"]) {
		await review(marker("block", "def456"), "2026-12-28T15:00:00Z");
		assert.deepEqual(shown(), ["Merge anyway", 4, false]);
		await review(marker(verdict, "def456"), "2026-12-28T15:01:00Z");
		assert.deepEqual(shown(), ["Merge", 3, false], verdict);
		reviews.length = 0;
	}

	// The latest verdict wins across reviews and comments, in both directions.
	for (const body of [marker("skipped", "def456"), marker("failed", null)]) {
		await review(marker("block", "def456"), "2026-12-28T16:00:00Z");
		await comment(body, "2026-12-28T16:01:00Z");
		assert.deepEqual(shown(), ["Merge", 3, false], body);
		await review(marker("block", "def456"), "2026-12-28T16:02:00Z");
		assert.deepEqual(shown(), ["Merge anyway", 4, false]);
		reviews.length = comments.length = 0;
	}

	// Neither other people's texts nor a review still being written replace the verdict.
	reviews.push({ user: reviewer, body: marker("block", "def456"), submitted_at: "2026-12-28T17:00:00Z" });
	reviews.push({ user: { login: "dani" }, body: marker("pass", "def456"), submitted_at: "2026-12-28T17:01:00Z" });
	reviews.push({ user: reviewer, body: marker("pass", "def456") });
	comments.push({ user: reviewer, body: marker("pass", "def456", 2), created_at: "2026-12-28T17:02:00Z" });
	await pullRequestAlert(client, api)(event("edited"))?.send();
	assert.deepEqual(shown(), ["Merge anyway", 4, false]);

	// A verdict that arrives after the PR was merged must not bring the button back.
	Object.assign(live, { state: "closed", merged: true, merged_by: { login: "gh" } });
	await review(marker("block", "def456"), "2026-12-28T18:00:00Z");
	assert.equal(row(0).button.label, "Merged by gh");
});

test("review and comment events without a verdict change nothing", () => {
	const api = { get: async () => assert.fail("nothing to look up") };
	const review = (user: unknown, body: string | null) =>
		reviewAlert({} as never, api)({ action: "submitted", review: { user, body }, pull_request: { number: 46 }, repository: repo("a") });
	const comment = (user: unknown, body: string, issue: Record<string, unknown> = { number: 46, pull_request: {} }) =>
		reviewCommentAlert({} as never, api)({ action: "created", issue, comment: { user, body }, repository: repo("a") });
	assert.equal(review({ login: "dani" }, marker("block")), undefined);
	assert.equal(review(reviewer, null), undefined);
	assert.equal(comment({ login: "dani" }, marker("skipped")), undefined);
	assert.equal(comment(reviewer, "/review"), undefined);
	assert.equal(comment(reviewer, marker("skipped"), { number: 46 }), undefined, "Comments on issues are ignored");
	assert.throws(() => reviewAlert({} as never, api)({ action: "submitted" }));
	assert.throws(() => reviewCommentAlert({} as never, api)({ action: "created" }));
});

const statusEvent = (id: number, state: string, sha: string, overrides: Record<string, unknown> = {}) => ({
	id,
	sha,
	state,
	context: "MotherMouse review",
	created_at: new Date().toISOString(),
	sender: reviewer,
	repository: repo("a"),
	...overrides,
});

test("the Merge button is blocked while the PR's commit waits for or is in review, also in messages posted meanwhile", async () => {
	const { client, api, live, reviews, post, event, row } = liveChannel(42);
	live.head = { sha: "first" };
	const alert = reviewStatusAlert(client, api);
	const status = async (...args: Parameters<typeof statusEvent>) => alert(statusEvent(...args))?.send();
	const shown = (index = 0) => [row(index).button.label, row(index).button.style, !!row(index).button.disabled];
	const blocked = ["Merge (in review)", 3, true];
	const open = ["Merge", 3, false];
	post(formatPullRequestAlert({ repository: "Team-Sneakymouse/a", ...pr(42), draft: false, head: { sha: "first" } }));

	assert.equal(alert(statusEvent(1, "pending", "first", { context: "ci" })), undefined, "Other statuses do not block merging");
	assert.equal(alert(statusEvent(1, "pending", "first", { sender: { login: "dani" } })), undefined);
	assert.throws(() => alert({ state: "pending" }));

	await status(10, "pending", "first");
	assert.deepEqual(shown(), blocked);
	await status(11, "pending", "first");
	await pullRequestAlert(client, api)(event("opened"))?.send();
	assert.deepEqual(shown(1), blocked);

	// The review is posted just before the final status, which then settles the button.
	reviews.push({ user: reviewer, body: marker("block", "first"), submitted_at: "2026-12-28T14:00:00Z" });
	await reviewAlert(client, api)({ review: reviews[0], pull_request: { number: 42 }, repository: repo("a") })?.send();
	assert.deepEqual(shown(), blocked);
	await status(12, "failure", "first");
	for (const index of [0, 1]) assert.deepEqual(shown(index), ["Merge anyway", 4, false]);
	await status(11, "pending", "first");
	assert.deepEqual(shown(), ["Merge anyway", 4, false], "An older event arriving late changes nothing");

	// Another review of the same commit blocks the button again until it passes.
	await status(13, "pending", "first");
	assert.deepEqual(shown(), blocked);
	reviews.push({ user: reviewer, body: marker("pass", "first"), submitted_at: "2026-12-28T15:00:00Z" });
	await status(14, "success", "first");
	assert.deepEqual(shown(), open);

	// Pushes are not reviewed, so a push during a review unblocks the button.
	await status(15, "pending", "first");
	assert.deepEqual(shown(), blocked);
	live.head = { sha: "second" };
	await pullRequestAlert(client, api)(event("synchronize"))?.send();
	assert.deepEqual(shown(), open);
	await status(16, "failure", "first");
	assert.deepEqual(shown(), open);
});

test("a review whose end was never reported stops blocking the button", async () => {
	const { client, api, live, post, row } = liveChannel(43);
	live.head = { sha: "stuck" };
	post(formatPullRequestAlert({ repository: "Team-Sneakymouse/a", ...pr(43), draft: false, head: { sha: "stuck" } }));
	const minutesAgo = (minutes: number) => ({ created_at: new Date(Date.now() - minutes * 60 * 1000).toISOString() });
	await reviewStatusAlert(client, api)(statusEvent(1, "pending", "stuck", minutesAgo(29)))?.send();
	assert.equal(row(0).button.disabled, true);
	await reviewStatusAlert(client, api)(statusEvent(2, "pending", "stuck", minutesAgo(31)))?.send();
	assert.deepEqual([row(0).button.label, !!row(0).button.disabled], ["Merge", false]);
});

test("the daily digest shows the review verdict too", async () => {
	const open = { ...pr(1), draft: false };
	const pulls = await collectOpenPullRequests({
		get: async (path) => {
			if (path.startsWith("/orgs/")) return { data: [repo("a")] };
			if (path.endsWith("/pulls")) return { data: [open, { ...open, number: 2 }] };
			return { data: path.endsWith("/pulls/1/reviews") ? [{ user: reviewer, body: marker("block"), submitted_at: "2026-12-28T14:00:00Z" }] : [] };
		},
	});
	assert.deepEqual(
		inspect(formatDigest(pulls)[0]).buttons.map(({ label, style }) => [label, style]),
		[
			["Merge anyway", 4],
			["Merge", 3],
		],
	);
});

test("a merge clicked in Discord names that member in the PR's other messages too", async () => {
	const { client, api, live, event, post, row } = liveChannel(44);
	post(formatPullRequestAlert({ repository: "Team-Sneakymouse/a", ...pr(44), draft: false }));
	const { interaction, api: mergeApi } = clickHarness({
		customId: "ghpr-merge:a:44",
		put: async () => {
			Object.assign(live, { state: "closed", merged: true, merged_by: { login: "MotherMouse" } });
			// GitHub's event can overtake its response to the merge request.
			await pullRequestAlert(client, api)(event("closed"))?.send();
			return { data: { merged: true } };
		},
	});
	await handleMergeButton(interaction as never, mergeApi);
	assert.equal(row(0).button.label, "Merged by dani");
});

test("a message that cannot be edited is reported without holding up the others", async () => {
	const { client, api, live, messages, event, post, row } = liveChannel(45);
	const pull = { repository: "Team-Sneakymouse/a", ...pr(45), draft: false };
	post(formatPullRequestAlert(pull));
	post(formatPullRequestAlert(pull));
	messages[1].edit = async () => {
		throw new Error("Discord denied");
	};
	live.state = "closed";
	await assert.rejects(async () => pullRequestAlert(client, api)(event("closed"))?.send(), /could not edit 1 of 2 messages/);
	assert.equal(row(0).button.label, "Closed by gh-closer");
});

const issueEvent = (action: string, overrides: Record<string, unknown> = {}) => ({
	action,
	issue: {
		number: 12,
		title: "@everyone Crash on **login**",
		body: "<!-- template hint -->\r\nSteps: **click** login",
		user: { login: "reporter", avatar_url: "https://avatars.githubusercontent.com/u/1?v=4" },
		labels: [{ name: "bug" }, { name: "crash" }],
	},
	repository: repo("SneakyMail"),
	...overrides,
});

test("issue alerts announce only newly opened issues, as a card in the PR channel", async () => {
	const sent: { channel: string; message: unknown }[] = [];
	const client = {
		channels: { fetch: async (id: string) => ({ isSendable: () => true, send: async (message: unknown) => sent.push({ channel: id, message }) }) },
	};
	const alert = issueAlert(client as never);
	for (const action of ["closed", "reopened", "edited", "labeled", "assigned"]) assert.equal(alert(issueEvent(action)), undefined);
	assert.throws(() => alert({ action: "opened" }));
	assert.throws(() => alert(issueEvent("opened", { repository: { full_name: "Elsewhere/SneakyMail" } })));
	const pending = alert(issueEvent("opened"));
	assert.equal(sent.length, 0, "Nothing is posted until the delivery is claimed");
	await pending?.send();
	assert.equal(sent.length, 1);
	assert.equal(sent[0].channel, "808030927937994772");
	const json = JSON.parse(JSON.stringify(sent[0].message));
	assert.equal(json.components.length, 1);
	assert.equal(json.components[0].type, 17, "One container card");
	assert.equal(json.components[0].accent_color, 0x1f883d);
	assert.equal(json.components[0].components[0].accessory.media.url, "https://avatars.githubusercontent.com/u/1?v=4");
	const { texts, buttons } = inspect(sent[0].message);
	assert.deepEqual(texts, [
		"-# New issue in Team-Sneakymouse/SneakyMail",
		"### #12 · @\u200beveryone Crash on \\*\\*login\\*\\*",
		"-# Opened by **reporter** · bug, crash",
		"> Steps: **click** login",
	]);
	assert.deepEqual(
		buttons.map((button) => [button.label, button.url]),
		[["Open issue", "https://github.com/Team-Sneakymouse/SneakyMail/issues/12"]],
	);
});

test("issue cards fall back without a body, labels or a trusted avatar", () => {
	const base = { repository: "Team-Sneakymouse/a", number: 1, title: "x" };
	const card = (issue: Record<string, unknown>) => JSON.parse(JSON.stringify(formatIssueAlert({ ...base, ...issue } as never))).components[0];
	const bare = card({ body: null, user: null });
	assert.equal(bare.components[0].type, 10, "No section without an avatar");
	const { texts } = inspect({ components: [bare] });
	assert.equal(texts[2], "-# Opened by **unknown author**");
	assert.equal(texts[3], "-# No description provided.");
	assert.equal(card({ body: "<!-- only a template -->\n\n", user: { login: "u", avatar_url: "https://evil.example/a.png" } }).components[0].type, 10);
	const many = inspect({ components: [card({ user: null, labels: "abcdef".split("").map((name) => ({ name })) })] });
	assert.equal(many.texts[2], "-# Opened by **unknown author** · a, b, c, d, e, …");
});

test("issue excerpts keep inline formatting but neutralise headings, masked links, mentions and HTML, and stay short", () => {
	assert.equal(issueExcerpt(undefined), undefined);
	assert.equal(issueExcerpt("  \n<!-- unterminated template"), undefined);
	assert.equal(
		issueExcerpt("## Title\r\n- see [docs](https://evil.example) @here <b>`x`</b>\n\n\n\nend"),
		"> \\## Title\n> - see \\[docs](https://evil.example) @\u200bhere ‹b›`x`‹/b›\n> \n> end",
	);
	assert.equal(issueExcerpt("a".repeat(400)), `> ${"a".repeat(300)}…`);
	assert.equal(issueExcerpt("😀".repeat(301))?.length, 2 + 600 + 1, "Cut by characters, not UTF-16 units");
	assert.equal(issueExcerpt(Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n")), `${Array.from({ length: 8 }, (_, i) => `> line ${i}`).join("\n")}…`);
});
