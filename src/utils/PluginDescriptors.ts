import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DESCRIPTORS, type DescriptorFile, type PluginDescriptor, parseDescriptor } from "./PluginLoadOrder.js";
import { type ReadRange, zipText } from "./ZipEntries.js";

/** Raise when `PluginDescriptor` or its parsing changes, so stored descriptors are read again. */
const FORMAT = 2;
/** Far more than the jars of every server together; the oldest go first. */
const LIMIT = 5000;
/** Our published jars: the commit in the name makes name and size enough to know the content. */
const PUBLISHED = /-\d{4}\.\d{2}\.\d{2}-[0-9a-f]{12}\.jar$/;
type JarFile = { name: string; size: number; modified_at?: string };

/** The descriptor of a jar, or null when it has none (then Paper doesn't load it). */
export async function readDescriptor(read: ReadRange, size: number): Promise<PluginDescriptor | null> {
	const found = await zipText(read, size, [...DESCRIPTORS]);
	return found ? parseDescriptor(found.name as DescriptorFile, found.text) : null;
}

/**
 * The descriptors of jars read before, so a delivery only reads jars that are new on the server. Kept in a file when
 * given one; losing it costs one slow delivery.
 */
export class DescriptorStore {
	private known?: Map<string, PluginDescriptor | null>;
	constructor(private path?: string) {}

	private entries(): Map<string, PluginDescriptor | null> {
		if (this.known) return this.known;
		this.known = new Map();
		if (this.path) {
			try {
				const stored = JSON.parse(readFileSync(this.path, "utf8")) as { format: number; jars: [string, PluginDescriptor | null][] };
				if (stored.format === FORMAT) this.known = new Map(stored.jars);
			} catch {
				// Missing or damaged: the jars are read again.
			}
		}
		return this.known;
	}

	private key(jar: JarFile): string {
		return PUBLISHED.test(jar.name) ? `${jar.name}:${jar.size}` : `${jar.name}:${jar.size}:${jar.modified_at ?? ""}`;
	}

	get(jar: JarFile): PluginDescriptor | null | undefined {
		return this.entries().get(this.key(jar));
	}

	set(jar: JarFile, descriptor: PluginDescriptor | null): void {
		this.entries().set(this.key(jar), descriptor);
	}

	save(): void {
		const entries = this.entries();
		for (const key of [...entries.keys()].slice(0, Math.max(0, entries.size - LIMIT))) entries.delete(key);
		if (!this.path) return;
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			writeFileSync(`${this.path}.tmp`, JSON.stringify({ format: FORMAT, jars: [...entries] }));
			renameSync(`${this.path}.tmp`, this.path);
		} catch (error) {
			console.error("PluginDescriptors: could not store the descriptors; they are read again after a restart", error);
		}
	}
}

/** The bot's own store, on its persistent volume. */
export const storedDescriptors = new DescriptorStore("share/plugin-descriptors.json");
