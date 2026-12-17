import {
	type DeploymentType,
	deploymentTypes,
	type Fetch,
	GROUP,
	MAVEN,
	type MavenOptions,
	mavenAuthorization,
	mavenRepository,
	parseXml,
	segment,
} from "../utils/PluginDeployment.js";
import { IN_HOUSE, THIRD_PARTY } from "./pluginList.js";

const THIRD_PARTY_REPOSITORY = "thirdparty";
const THIRD_PARTY_PATH = "com/sneakyrp/thirdparty";
export const THIRD_PARTY_UNREADABLE = "Mother Mouse can't read the thirdparty Maven repository yet.";
const LISTING_TTL = 5 * 60_000;
const METADATA_TTL = 60_000;

export class MavenError extends Error {
	constructor(
		readonly status: number,
		message = `Maven request failed (HTTP ${status})`,
	) {
		super(message);
	}
}

/** Reads what Staging can run: published versions of both groups, and in-house POMs and jars. */
export class StagingMaven {
	private repository: string;
	private authorization?: string;
	private listing?: { at: number; names: Promise<string[]> };
	private metadata = new Map<string, { at: number; versions: Promise<string[]> }>();

	constructor(
		maven: MavenOptions,
		private request: Fetch = fetch,
		private now: () => number = Date.now,
	) {
		this.repository = mavenRepository(maven);
		this.authorization = mavenAuthorization(maven);
	}

	private base(group: string): string {
		if (group === IN_HOUSE) return `${MAVEN}/${this.repository}/${GROUP}`;
		if (group === THIRD_PARTY) return `${MAVEN}/${THIRD_PARTY_REPOSITORY}/${THIRD_PARTY_PATH}`;
		throw new Error(`Unknown group ${group}`);
	}

	private async get(url: string, group: string): Promise<Response> {
		let response: Response;
		try {
			response = await this.request(url, {
				signal: AbortSignal.timeout(60_000),
				...(this.authorization ? { headers: { Authorization: this.authorization } } : {}),
			});
		} catch {
			throw new Error("Maven could not be reached");
		}
		if (group === THIRD_PARTY && (response.status === 401 || response.status === 403)) throw new MavenError(response.status, THIRD_PARTY_UNREADABLE);
		if (!response.ok) throw new MavenError(response.status);
		return response;
	}

	/** In-house artifact names, from one directory listing. Cached for a few minutes. */
	async inHouseArtifacts(): Promise<string[]> {
		if (!this.listing || this.now() - this.listing.at > LISTING_TTL) {
			const names = this.get(`${MAVEN}/api/maven/details/${this.repository}/${GROUP}`, IN_HOUSE)
				.then((response) => response.json() as Promise<{ files: { name: string; type: string }[] }>)
				.then((listing) => listing.files.filter((file) => file.type === "DIRECTORY").map((file) => file.name));
			this.listing = { at: this.now(), names };
			names.catch(() => {
				if (this.listing?.names === names) this.listing = undefined;
			});
		}
		return this.listing.names;
	}

	/**
	 * Published release versions in publish order (last is newest). An artifact that was never published has none.
	 * Autocomplete reads a cached copy for a minute; `fresh` reads Maven again.
	 */
	async versions(group: string, artifact: string, fresh = false): Promise<string[]> {
		const key = `${group}:${artifact}`;
		const cached = this.metadata.get(key);
		if (!fresh && cached && this.now() - cached.at <= METADATA_TTL) return cached.versions;
		const versions = this.get(`${this.base(group)}/${segment(artifact)}/maven-metadata.xml`, group).then(
			async (response) => {
				const listed = parseXml(await response.text()).metadata?.versioning?.versions?.version ?? [];
				return (Array.isArray(listed) ? listed : [listed])
					.map((value: unknown) => String(value).trim())
					.filter((value) => value && !value.endsWith("-SNAPSHOT"));
			},
			(error) => {
				if (error instanceof MavenError && error.status === 404) return [] as string[];
				throw error;
			},
		);
		this.metadata.set(key, { at: this.now(), versions });
		versions.catch(() => {
			if (this.metadata.get(key)?.versions === versions) this.metadata.delete(key);
		});
		return versions;
	}

	private release(artifact: string, version: string): string {
		return `${this.base(IN_HOUSE)}/${segment(artifact)}/${segment(version)}/${segment(artifact)}-${segment(version)}`;
	}

	async deploymentTypes(artifact: string, version: string): Promise<DeploymentType[] | undefined> {
		return deploymentTypes(await (await this.get(`${this.release(artifact, version)}.pom`, IN_HOUSE)).text());
	}

	async jar(artifact: string, version: string): Promise<Uint8Array> {
		return new Uint8Array(await (await this.get(`${this.release(artifact, version)}.jar`, IN_HOUSE)).arrayBuffer());
	}
}
