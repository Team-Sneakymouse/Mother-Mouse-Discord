import { setTimeout } from "node:timers/promises";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { DescriptorStore, readDescriptor } from "./PluginDescriptors.js";
import { closedLoop, explainLoop, nextStart, type PluginDescriptor } from "./PluginLoadOrder.js";
import type { ReadRange } from "./ZipEntries.js";

export const MAVEN = "https://maven.sneakyrp.com";
/** The in-house group's Maven path. */
export const GROUP = "io/github/team-sneakymouse";
const UPDATE_FOLDER = "/plugins/.update";
const announcementTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/Toronto", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, processEntities: false });
export type DeploymentType = "paper-plugin" | "ignite-mod" | "velocity-plugin";
const TYPES: DeploymentType[] = ["paper-plugin", "ignite-mod", "velocity-plugin"];
// Velocity proxies are identified by this case-sensitive phrase in their panel description.
export const PROXY_PHRASE = "Proxy";
export type ArtifactSource = { repository: string; commit: string };
export type Artifact = {
	id: string;
	version: string;
	types: DeploymentType[];
	versions: string[];
	url: string;
	filename: string;
	source?: ArtifactSource;
	lastUpdated?: string;
};
export type Server = { identifier: string; name: string; description: string };
export type DeploymentOptions = { version?: string; scope?: string[] };
export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
/** How the Maven server is read. Requests are anonymous unless both credentials are set. */
export type MavenOptions = { username?: string; password?: string; repository?: string };
type Listing<T> = { data: { attributes: T }[]; meta?: { pagination?: { current_page: number; total_pages: number } } };
type RemoteFile = { name: string; is_file: boolean; size: number; modified_at?: string };
/** Milliseconds a request waits in total while the host answers "too many requests". */
const RATE_LIMIT_WAIT = 180_000;
/** Milliseconds the load-order check may take; meanwhile the server's lock is held and later uploads wait. */
const CHECK_LIMIT = 300_000;

/** The jar was not delivered, and trying again gives the same answer until a jar changes. */
export class LoadLoopError extends Error {
	/** `reason` explains the loop, the closing link and the fix. */
	constructor(readonly reason: string) {
		super(`Not delivered. ${reason}`);
	}
}

export function segment(value: string): string {
	if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(value)) throw new Error("Invalid Maven path segment");
	return encodeURIComponent(value);
}

/** Maven settings from environment variables; pass `process.env` where the service is constructed. */
export function mavenOptions(env: Record<string, string | undefined>): MavenOptions {
	return { username: env.MAVEN_USERNAME, password: env.MAVEN_PASSWORD, repository: env.MAVEN_REPOSITORY };
}

/** The repository the in-house group is read from, `releases` by default. */
export function mavenRepository(maven: MavenOptions): string {
	const repository = maven.repository || "releases";
	// The message leaves the value out, in case a secret was put in the wrong variable.
	if (!/^[A-Za-z0-9_-]+$/.test(repository)) throw new Error("MAVEN_REPOSITORY must be a single path segment of letters, digits, _ or -");
	return repository;
}

/** Basic credentials for the Maven server only; undefined reads anonymously. */
export function mavenAuthorization(maven: MavenOptions): string | undefined {
	if (maven.username && maven.password) return `Basic ${Buffer.from(`${maven.username}:${maven.password}`).toString("base64")}`;
}

export function parseXml(xml: string): any {
	if (xml.includes("<!DOCTYPE") || XMLValidator.validate(xml) !== true) throw new Error("Invalid Maven XML");
	return parser.parse(xml);
}

// The property is a comma-separated list, e.g. "paper-plugin,velocity-plugin" for a JAR that runs on both.
export function deploymentTypes(pom: string): DeploymentType[] | undefined {
	const value = parseXml(pom).project?.properties?.["sneakyrp.deployment.type"];
	if (typeof value !== "string") return;
	const types = [...new Set(value.split(",").map((type) => type.trim()))];
	if (!types.every((type): type is DeploymentType => TYPES.includes(type as DeploymentType))) return;
	// A Paper server needs exactly one destination for the JAR.
	if (types.includes("paper-plugin") && types.includes("ignite-mod")) return;
	return types;
}

export function isProxy(server: Pick<Server, "description">): boolean {
	return server.description?.includes(PROXY_PHRASE) ?? false;
}

// Proxies only take Velocity plugins; other servers only take Paper plugins and Ignite mods.
function typeFor(types: DeploymentType[], server: Pick<Server, "description">): DeploymentType | undefined {
	return types.find((type) => (type === "velocity-plugin") === isProxy(server));
}

export function compatible(types: DeploymentType[], server: Pick<Server, "description">): boolean {
	return typeFor(types, server) !== undefined;
}

// The destination depends on the server being deployed to, not on the artifact.
export function destination(types: DeploymentType[], server: Pick<Server, "description">): string {
	const type = typeFor(types, server);
	if (!type) throw new Error(`${types.join(", ")} releases cannot be deployed to ${isProxy(server) ? "a proxy" : "a non-proxy server"}`);
	if (type === "ignite-mod") return "/mods";
	// Velocity has no update folder; the new JAR loads on the next proxy restart.
	if (type === "velocity-plugin") return "/plugins";
	// Paper consumes staged updates on startup and needs the installed JAR to find them.
	// deploy() switches to /plugins when the plugin is not installed yet.
	return UPDATE_FOLDER;
}

export function artifactSource(pom: string, version: string): ArtifactSource | undefined {
	const project = parseXml(pom).project;
	const url = project?.scm?.url ?? project?.url;
	if (typeof url !== "string") return;
	const repository = /^https:\/\/github\.com\/(Team-Sneakymouse\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url.trim())?.[1];
	const tag = project?.scm?.tag;
	const commit = (typeof tag === "string" && /^[a-f0-9]{7,40}$/i.test(tag.trim()) ? tag.trim() : undefined) ?? /-([a-f0-9]{7,40})$/i.exec(version)?.[1];
	if (repository && commit) return { repository, commit };
}

export function oldFiles(files: RemoteFile[], artifact: Artifact): string[] {
	const known = new Set(artifact.versions.filter((version) => version !== artifact.version).map((version) => `${artifact.id}-${version}.jar`));
	return files.filter((file) => file.is_file && known.has(file.name)).map((file) => file.name);
}

// Every published copy of the artifact, including the version being deployed.
function publishedFiles(files: RemoteFile[], artifact: Artifact): string[] {
	return [...oldFiles(files, artifact), ...files.filter((file) => file.is_file && file.name === artifact.filename).map((file) => file.name)];
}

/** `unchecked` says what the load-order check had to leave out; empty when it was complete. */
export type Deployment = Artifact & { firstInstall: boolean; unchecked: string };

function unreadNote(unread: string[]): string {
	if (!unread.length) return "";
	const names = unread
		.slice(0, 3)
		.map((name) => `\`${name}\``)
		.join(", ");
	return `Load order not checked against ${unread.length} unreadable JAR(s): ${names}${unread.length > 3 ? ", …" : ""}.`;
}
/**
 * Whether the exact release JAR is in the server's live folder or staged for Paper's next restart,
 * and whether an older published version is in either. All false means the plugin is missing.
 */
export type Presence = { installed: boolean; staged: boolean; outdated: boolean };

export class PluginDeployment {
	private repository: string;
	/** Basic credentials for the Maven server; undefined reads anonymously. */
	private mavenAuthorization?: string;
	constructor(
		private host: string,
		private applicationKey: string,
		private clientKey: string,
		private request: Fetch = fetch,
		maven: MavenOptions = {},
		private descriptors: DescriptorStore = new DescriptorStore(),
		private sleep: (ms: number) => Promise<unknown> = setTimeout,
		private checkLimit = CHECK_LIMIT,
	) {
		const url = new URL(host);
		if (url.protocol !== "https:") throw new Error("PELICAN_API_HOST must use HTTPS");
		this.host = host.replace(/\/+$/, "");
		this.repository = mavenRepository(maven);
		this.mavenAuthorization = mavenAuthorization(maven);
	}

	private async get(url: string, init: RequestInit = {}): Promise<Response> {
		for (let waited = 0; ; ) {
			const response = await this.request(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(init.signal ? [init.signal] : [])]) });
			if (response.ok) return response;
			// The panel allows 256 requests a minute, and reading every jar of a server for the first time takes more. Every
			// request waits, because the ones after such a check meet the same limit.
			const wait = Math.min(60, Math.max(1, Number(response.headers.get("Retry-After")) || 10)) * 1000;
			if (response.status !== 429 || waited + wait > RATE_LIMIT_WAIT) throw new Error(`Request failed (HTTP ${response.status})`, { cause: response.status });
			waited += wait;
			await this.sleep(wait);
			init.signal?.throwIfAborted();
		}
	}

	/** Reads from the Maven server, the only origin that receives the Maven credentials. */
	private async maven(url: string): Promise<Response> {
		if (!url.startsWith(`${MAVEN}/`)) throw new Error("Not a Maven URL");
		return this.get(url, this.mavenAuthorization ? { headers: { Authorization: this.mavenAuthorization } } : {});
	}

	private async api<T>(path: string, body?: unknown, api: "client" | "application" = "client", signal?: AbortSignal): Promise<T> {
		const response = await this.get(`${this.host}/${api}${path}`, {
			method: body === undefined ? "GET" : "POST",
			signal,
			headers: {
				Authorization: `Bearer ${api === "application" ? this.applicationKey : this.clientKey}`,
				Accept: "application/json",
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
	}

	async servers(scope: string[] = ["Lords of Minecraft"]): Promise<Server[]> {
		const servers: Server[] = [];
		let page = 1;
		while (true) {
			const listing = await this.api<Listing<Server>>(`/servers?page=${page}`, undefined, "application");
			servers.push(...listing.data.map((item) => item.attributes).filter((server) => scope.every((phrase) => server.description?.includes(phrase))));
			if (page >= (listing.meta?.pagination?.total_pages ?? 1)) break;
			page++;
		}
		return servers.sort((a, b) => a.name.localeCompare(b.name));
	}

	async artifact(id: string, requestedVersion?: string): Promise<Artifact | undefined> {
		const base = `${MAVEN}/${this.repository}/${GROUP}/${segment(id)}`;
		const readMetadata = async () => parseXml(await (await this.maven(`${base}/maven-metadata.xml`)).text()).metadata?.versioning;
		let metadata = requestedVersion === undefined ? await readMetadata() : undefined;
		const version = requestedVersion ?? (metadata?.release || metadata?.latest)?.trim();
		if (!version || version.endsWith("-SNAPSHOT")) return;
		const filename = `${id}-${version}.jar`;
		const release = `${base}/${segment(version)}/${segment(id)}-${segment(version)}`;
		const pom = await (await this.maven(`${release}.pom`)).text();
		const types = deploymentTypes(pom);
		if (!types) return;
		// Exact-version webhooks can reject libraries before metadata is published or readable.
		metadata ??= await readMetadata();
		const published = metadata.versions?.version ?? [];
		const versions: string[] = (Array.isArray(published) ? published : [published]).map((value: string) => value.trim());
		versions.forEach(segment);
		const source = artifactSource(pom, version);
		const lastUpdated = metadata.lastUpdated?.trim();
		return {
			id,
			version,
			types,
			versions,
			filename,
			url: `${release}.jar`,
			...(source ? { source } : {}),
			...(typeof lastUpdated === "string" && /^\d{14}$/.test(lastUpdated) ? { lastUpdated } : {}),
		};
	}

	async catalog(): Promise<{ artifacts: Artifact[]; failures: string[] }> {
		const listing = (await (await this.maven(`${MAVEN}/api/maven/details/${this.repository}/${GROUP}`)).json()) as {
			files: { name: string; type: string }[];
		};
		const artifacts: Artifact[] = [];
		const failures: string[] = [];
		const directories = listing.files.filter((file) => file.type === "DIRECTORY");
		// Bound repository traffic while reading every artifact's latest POM.
		for (let offset = 0; offset < directories.length; offset += 5) {
			await Promise.all(
				directories.slice(offset, offset + 5).map(async ({ name }) => {
					try {
						const artifact = await this.artifact(name);
						if (artifact) artifacts.push(artifact);
					} catch {
						failures.push(name);
					}
				}),
			);
		}
		return {
			artifacts: artifacts.sort(
				(a, b) => (b.lastUpdated ?? "").localeCompare(a.lastUpdated ?? "") || b.version.localeCompare(a.version) || a.id.localeCompare(b.id),
			),
			failures,
		};
	}

	private async files(server: string, directory: string): Promise<RemoteFile[]> {
		const result = await this.api<Listing<RemoteFile>>(`/servers/${encodeURIComponent(server)}/files/list?directory=${encodeURIComponent(directory)}`);
		return result.data.map((file) => file.attributes);
	}

	private async ensureDirectory(server: string, directory: string): Promise<void> {
		let root = "/";
		for (const name of directory.split("/").filter(Boolean)) {
			const existing = (await this.files(server, root)).find((file) => file.name === name);
			if (existing?.is_file) throw new Error(`${root}${name} is a file`);
			if (!existing) await this.api(`/servers/${encodeURIComponent(server)}/files/create-folder`, { root, name });
			root = `${root}${name}/`;
		}
	}

	/** The descriptor of a jar on the server, reading only the parts of the file that hold it. */
	private async remoteDescriptor(server: string, directory: string, file: RemoteFile, signal: AbortSignal): Promise<PluginDescriptor | null> {
		const known = this.descriptors.get(file);
		if (known !== undefined) return known;
		const signed = await this.api<{ attributes: { url: string } }>(
			`/servers/${encodeURIComponent(server)}/files/download?file=${encodeURIComponent(`${directory}/${file.name}`)}`,
			undefined,
			"client",
			signal,
		);
		if (new URL(signed.attributes.url).protocol !== "https:") throw new Error("Download URL must use HTTPS");
		let whole: Uint8Array | undefined;
		const read: ReadRange = async (start, end) => {
			if (!whole) {
				const response = await this.get(signed.attributes.url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal });
				const bytes = new Uint8Array(await response.arrayBuffer());
				if (response.status === 206) return bytes;
				// The node ignored the range and sent the file.
				whole = bytes;
			}
			return whole.subarray(start, end);
		};
		const descriptor = await readDescriptor(read, file.size);
		this.descriptors.set(file, descriptor);
		return descriptor;
	}

	/**
	 * Refuses a Paper plugin that closes a load-order loop among the plugins of the server's next start. Jars that can't be
	 * read, in time or at all, are left out of the check instead of blocking every delivery; the result names them.
	 */
	private async checkLoadOrder(
		server: string,
		installed: RemoteFile[],
		staged: RemoteFile[],
		jar: { name: string; bytes: Uint8Array; firstInstall: boolean; deletes: string[] },
	): Promise<string> {
		let plugin: PluginDescriptor | null;
		try {
			plugin = await readDescriptor(async (start, end) => jar.bytes.subarray(start, end), jar.bytes.length);
		} catch {
			plugin = null;
		}
		if (!plugin) return "The JAR's own load order was not checked: its plugin descriptor can't be read.";
		this.descriptors.set({ name: jar.name, size: jar.bytes.length }, plugin);
		const unread: string[] = [];
		const limit = AbortSignal.timeout(this.checkLimit);
		const expired = new Promise<never>((_, reject) => limit.addEventListener("abort", () => reject(limit.reason), { once: true }));
		expired.catch(() => {});
		const read = (directory: string, file: RemoteFile) =>
			limit.aborted && this.descriptors.get(file) === undefined ? expired : Promise.race([this.remoteDescriptor(server, directory, file, limit), expired]);
		const readAll = async (directory: string, files: RemoteFile[]): Promise<PluginDescriptor[]> => {
			const jars = files.filter((file) => file.is_file && file.name.endsWith(".jar"));
			const found: (PluginDescriptor | null)[] = [];
			for (let offset = 0; offset < jars.length; offset += 5) {
				const batch = jars.slice(offset, offset + 5).map((file) =>
					read(directory, file).catch(() => {
						unread.push(file.name);
						return null;
					}),
				);
				found.push(...(await Promise.all(batch)));
			}
			return found.filter((descriptor) => descriptor !== null);
		};
		const plugins = await readAll("/plugins", installed);
		const deleted = (file: RemoteFile) => jar.deletes.includes(file.name);
		const remaining = await readAll(
			UPDATE_FOLDER,
			staged.filter((file) => !deleted(file)),
		);
		const updates = [...remaining, ...(await readAll(UPDATE_FOLDER, staged.filter(deleted)))];
		this.descriptors.save();
		const before = nextStart(plugins, updates);
		// A first install loads beside whatever is there, and may itself be replaced by a staged jar of its plugin. An update
		// takes the place of what is staged for its plugin, and counts too when the installed jar couldn't be read.
		const others = updates.filter((other) => other.name !== plugin.name);
		const installedPlugins = plugins.some((other) => other.name === plugin.name) ? plugins : [...plugins, plugin];
		const after = jar.firstInstall ? nextStart([...plugins, plugin], remaining) : nextStart(installedPlugins, [plugin, ...others]);
		const loop = closedLoop(before, after, plugin);
		if (loop) throw new LoadLoopError(explainLoop(loop));
		return unreadNote(unread);
	}

	/** Checks which releases already have their exact JAR on the server. Unreadable folders count as empty. */
	async presence(server: Server, artifacts: Artifact[]): Promise<Map<string, Presence>> {
		const types = artifacts.map((artifact) => typeFor(artifact.types, server));
		const directories = new Set<string>();
		for (const type of types) {
			if (type === "ignite-mod") directories.add("/mods");
			else if (type) directories.add("/plugins");
			if (type === "paper-plugin") directories.add(UPDATE_FOLDER);
		}
		const listings = new Map(
			await Promise.all(
				[...directories].map(async (directory) => {
					const names = await this.files(server.identifier, directory).then(
						(files) => new Set(files.filter((file) => file.is_file).map((file) => file.name)),
						() => new Set<string>(),
					);
					return [directory, names] as const;
				}),
			),
		);
		const has = (directory: string, name: string) => listings.get(directory)?.has(name) ?? false;
		const result = new Map<string, Presence>();
		artifacts.forEach((artifact, index) => {
			const type = types[index];
			if (!type) return;
			const live = type === "ignite-mod" ? "/mods" : "/plugins";
			const folders = type === "paper-plugin" ? [live, UPDATE_FOLDER] : [live];
			const older = artifact.versions.filter((version) => version !== artifact.version).map((version) => `${artifact.id}-${version}.jar`);
			result.set(artifact.id, {
				installed: has(live, artifact.filename),
				staged: type === "paper-plugin" && has(UPDATE_FOLDER, artifact.filename),
				outdated: folders.some((directory) => older.some((name) => has(directory, name))),
			});
		});
		return result;
	}

	/** `subject` is the first line of the release's commit message; without it the message asks for a restart. */
	async announceUpdate(
		server: string,
		artifact: Pick<Artifact, "id" | "version"> & { firstInstall?: boolean; subject?: string },
		now = new Date(),
	): Promise<void> {
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Strip controls and legacy § formatting from commit text.
		const subject = artifact.subject
			?.replace(/§.?|[\u0000-\u001f\u007f]/gsu, "")
			.trim()
			.slice(0, 200);
		const message = [
			"",
			{ text: "[Plugin] ", color: "gold" },
			{ text: artifact.id, color: "aqua" },
			{ text: ` ${artifact.firstInstall ? "installed" : "updated"} at ${announcementTime.format(now)}: `, color: "gray" },
			subject ? { text: subject, color: "white" } : { text: "Restart the server to load it", color: "yellow" },
		];
		await this.api(`/servers/${encodeURIComponent(server)}/command`, { command: `tellraw @a ${JSON.stringify(message)}` });
	}

	async deploy(server: string, id: string, options: DeploymentOptions = {}): Promise<Deployment> {
		const current = await this.api<{ attributes: Server }>(`/servers/${encodeURIComponent(server)}`);
		if (!(options.scope ?? ["Lords of Minecraft"]).every((phrase) => current.attributes.description?.includes(phrase)))
			throw new Error("Client server description does not confirm deployment scope");
		const artifact = await this.artifact(id, options.version);
		if (!artifact) throw new Error("Latest release is no longer eligible for deployment");
		// Checked before downloading or touching any server files.
		let directory = destination(artifact.types, current.attributes);
		const jar = await (await this.maven(artifact.url)).arrayBuffer();
		const bytes = new Uint8Array(jar);
		if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("Release is not a JAR archive");
		let firstInstall = false;
		let staleStaged: string[] = [];
		let unchecked = "";
		if (directory === UPDATE_FOLDER) {
			// Paper ignores staged JARs without an installed copy, so new plugins go straight into plugins.
			await this.ensureDirectory(server, "/plugins");
			const installed = await this.files(server, "/plugins");
			const staged = installed.some((file) => !file.is_file && file.name === ".update") ? await this.files(server, UPDATE_FOLDER) : [];
			firstInstall = !publishedFiles(installed, artifact).length;
			if (firstInstall) {
				directory = "/plugins";
				// Leftover staged copies would replace the new install on the next restart. They are deleted below.
				staleStaged = publishedFiles(staged, artifact);
			}
			unchecked = await this.checkLoadOrder(server, installed, staged, { name: artifact.filename, bytes, firstInstall, deletes: staleStaged });
		}
		await this.ensureDirectory(server, directory);
		const signed = await this.api<{ attributes: { url: string } }>(`/servers/${encodeURIComponent(server)}/files/upload`);
		const upload = new URL(signed.attributes.url);
		if (upload.protocol !== "https:") throw new Error("Upload URL must use HTTPS");
		upload.searchParams.set("directory", directory);
		const form = new FormData();
		form.append("files", new Blob([jar], { type: "application/java-archive" }), artifact.filename);
		await this.get(upload.toString(), { method: "POST", body: form });
		const uploaded = await this.files(server, directory);
		if (!uploaded.some((file) => file.is_file && file.name === artifact.filename && file.size === jar.byteLength)) {
			throw new Error("Upload could not be verified; previous versions were kept");
		}
		try {
			const previous = oldFiles(uploaded, artifact);
			if (previous.length) await this.api(`/servers/${encodeURIComponent(server)}/files/delete`, { root: directory, files: previous });
			if (staleStaged.length) await this.api(`/servers/${encodeURIComponent(server)}/files/delete`, { root: UPDATE_FOLDER, files: staleStaged });
		} catch {
			throw new Error(`${artifact.version} uploaded, but cleanup failed; check for older JARs before restarting`);
		}
		return { ...artifact, firstInstall, unchecked };
	}
}
