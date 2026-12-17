import type { Fetch } from "./PluginDeployment.js";

/** The repository that manages Staging's plugin jars. See docs/staging.md. */
export const LOM_RELEASE = "Team-Sneakymouse/lom-release";
export const STAGING_WORKFLOW = "staging.yml";
const API = "https://api.github.com";

export class GithubError extends Error {
	constructor(
		readonly status: number,
		/** GitHub's message, for deciding what went wrong; never shown or logged. */
		readonly reason = "",
	) {
		super(`GitHub refused the request (HTTP ${status})`);
	}
}

/** plugins.txt changed between reading and writing it. */
export class ConflictError extends Error {
	constructor() {
		super("plugins.txt changed while committing");
	}
}

export type RepoFile = { text: string; sha: string };
export type Commit = { sha: string; url: string };
export type WorkflowRun = {
	id: number;
	run_number: number;
	event: string;
	status: string;
	conclusion: string | null;
	head_sha: string;
	head_branch: string | null;
	html_url: string;
	created_at: string;
	head_commit?: { message?: string } | null;
};
export type Job = {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	steps?: { name: string; status: string; conclusion: string | null }[];
};
export type Overlay = { file: string; server?: string; disabled: string[] };

/** Reads a `servers/<name>.txt` overlay; `#` starts a comment anywhere on a line, like the release tool. */
export function parseOverlay(file: string, text: string): Overlay {
	const overlay: Overlay = { file, disabled: [] };
	for (const raw of text.split("\n")) {
		const [keyword, value, ...rest] = raw.replace(/#.*/, "").trim().split(/\s+/);
		if (!value || rest.length) continue;
		if (keyword === "server") overlay.server = value;
		else if (keyword === "disable") overlay.disabled.push(value);
	}
	return overlay;
}

/** lom-release through the GitHub REST API. Errors never carry the token or response bodies. */
export class LomRelease {
	constructor(
		private token: string,
		private request: Fetch = fetch,
		private timeout = 15_000,
	) {}

	private async call(path: string, init: RequestInit = {}): Promise<Response> {
		let response: Response;
		try {
			response = await this.request(`${API}/repos/${LOM_RELEASE}${path}`, {
				...init,
				redirect: "manual",
				signal: AbortSignal.timeout(this.timeout),
				headers: {
					Authorization: `Bearer ${this.token}`,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
					...(init.body ? { "Content-Type": "application/json" } : {}),
				},
			});
		} catch {
			throw new Error("GitHub could not be reached");
		}
		if (response.status >= 300 && response.status < 400 && response.headers.has("location")) return response;
		if (!response.ok) {
			const body = (await response.json().catch(() => undefined)) as { message?: unknown } | undefined;
			throw new GithubError(response.status, typeof body?.message === "string" ? body.message : "");
		}
		return response;
	}

	private async json<T>(path: string): Promise<T> {
		return (await (await this.call(path)).json()) as T;
	}

	async file(path: string): Promise<RepoFile> {
		const file = await this.json<{ content?: string; encoding?: string; sha: string }>(`/contents/${path}?ref=main`);
		if (file.encoding !== "base64" || typeof file.content !== "string") throw new Error(`${path} could not be read from GitHub`);
		return { text: Buffer.from(file.content, "base64").toString("utf8"), sha: file.sha };
	}

	/** Commits `text` to main if the file is still at `sha`; throws ConflictError otherwise. */
	async write(path: string, text: string, sha: string, message: string): Promise<Commit> {
		let response: Response;
		try {
			response = await this.call(`/contents/${path}`, {
				method: "PUT",
				body: JSON.stringify({ message, content: Buffer.from(text, "utf8").toString("base64"), sha, branch: "main" }),
			});
		} catch (error) {
			if (error instanceof GithubError && error.status === 409) throw new ConflictError();
			// GitHub answers a stale sha with 422 "plugins.txt does not match <sha>"; other 422s are real errors.
			if (error instanceof GithubError && error.status === 422 && /does not match|\bsha\b/i.test(error.reason)) throw new ConflictError();
			throw error;
		}
		const result = (await response.json()) as { commit: { sha: string; html_url: string } };
		return { sha: result.commit.sha, url: result.commit.html_url };
	}

	async overlays(): Promise<Overlay[]> {
		const entries = await this.json<{ name: string; path: string; type: string }[]>("/contents/servers?ref=main");
		const files = entries.filter((entry) => entry.type === "file" && entry.name.endsWith(".txt"));
		return Promise.all(files.map(async (entry) => parseOverlay(entry.path, (await this.file(entry.path)).text)));
	}

	/** Pelican identifiers of the servers lom-release applies to. */
	async managedServers(): Promise<Set<string>> {
		return new Set((await this.overlays()).flatMap((overlay) => (overlay.server ? [overlay.server] : [])));
	}

	/** Runs of the Staging workflow, newest first. */
	async runs(query: Record<string, string>): Promise<WorkflowRun[]> {
		const params = new URLSearchParams({ per_page: "20", ...query });
		return (await this.json<{ workflow_runs: WorkflowRun[] }>(`/actions/workflows/${STAGING_WORKFLOW}/runs?${params}`)).workflow_runs;
	}

	async run(id: number): Promise<WorkflowRun> {
		return this.json<WorkflowRun>(`/actions/runs/${id}`);
	}

	async jobs(run: number): Promise<Job[]> {
		return (await this.json<{ jobs: Job[] }>(`/actions/runs/${run}/jobs?per_page=100`)).jobs;
	}

	/** GitHub redirects to a signed download URL, which gets no token. */
	async jobLog(job: number): Promise<string> {
		const response = await this.call(`/actions/jobs/${job}/logs`);
		if (response.status < 300) return response.text();
		const location = new URL(response.headers.get("location")!, API);
		if (location.protocol !== "https:") throw new Error("GitHub returned an unexpected log location");
		let download: Response;
		try {
			download = await this.request(location.toString(), { signal: AbortSignal.timeout(this.timeout) });
		} catch {
			throw new Error("The job log could not be downloaded");
		}
		if (!download.ok) throw new Error(`The job log could not be downloaded (HTTP ${download.status})`);
		return download.text();
	}
}

export function lomReleaseFromEnv(): LomRelease | undefined {
	const token = process.env.GITHUB_TOKEN?.trim();
	return token ? new LomRelease(token) : undefined;
}

/** Reads the managed servers, refusing when that's impossible rather than offering a server lom-release manages. */
export async function managedServersFromEnv(): Promise<Set<string>> {
	const github = lomReleaseFromEnv();
	if (!github) throw new Error("Mother Mouse can't check which servers lom-release manages: GITHUB_TOKEN is not configured. No server is offered.");
	try {
		return await github.managedServers();
	} catch (error) {
		throw new Error(`Mother Mouse can't check which servers lom-release manages (${(error as Error).message}). No server is offered.`);
	}
}
