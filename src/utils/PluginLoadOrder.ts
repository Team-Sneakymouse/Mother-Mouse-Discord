/**
 * The order Paper loads plugins in, and the loops in it. Follows Paper 26.2 (LoadOrderTree, SpigotLoadOrderConfiguration,
 * PaperPluginMeta, ModernPluginLoadingStrategy). lom-release's `tool/LoadOrder.java` implements the same rules; both run
 * the cases in `load-order-cases.json`, so change that file in both repositories together.
 */

export const DESCRIPTORS = ["paper-plugin.yml", "plugin.yml"] as const;
export type DescriptorFile = (typeof DESCRIPTORS)[number];
/** One declared link: `setting` is how the descriptor states it, for example `load: BEFORE` or `softdepend`. */
type Link = { plugin: string; setting: string };
/** What a jar's descriptor says about load order. */
export type PluginDescriptor = {
	name: string;
	file: DescriptorFile;
	provides: string[];
	/** Plugins that load before this one. */
	after: Link[];
	/** Plugins that load after this one. */
	before: Link[];
	/** Plugins whose classes this one can use: a `plugin.yml` plugin drops its order towards a plugin that names it here. */
	uses: string[];
};
/** `from` waits for `to`, as declared by the plugin `by`. */
export type OrderLink = { from: string; to: string; by: PluginDescriptor; target: string; setting: string };
/** Each plugin waits for the next one, and the last for the first. */
export type LoadLoop = { plugins: string[]; closing: OrderLink };

const record = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
/** Paper's own file also takes one name without a list, and these words for false. */
const stringOrList = (value: unknown): string[] => (typeof value === "string" ? [value] : strings(value));
const isFalse = (value: unknown): boolean => /^(false|no|off|n|f|0)$/i.test(String(value));

/** Throws when the text is not a plugin descriptor. */
export function parseDescriptor(file: DescriptorFile, text: string): PluginDescriptor {
	const yaml = record(Bun.YAML.parse(text));
	if (typeof yaml.name !== "string" && typeof yaml.name !== "number") throw new Error(`${file} has no name`);
	if (file === "plugin.yml") {
		// Bukkit replaces spaces in the names it reads.
		const names = (key: string) => strings(yaml[key]).map((name) => name.replaceAll(" ", "_"));
		const links = (key: string): Link[] => names(key).map((plugin) => ({ plugin, setting: key }));
		return {
			name: String(yaml.name).replaceAll(" ", "_"),
			file,
			provides: names("provides"),
			after: [...links("depend"), ...links("softdepend")],
			before: links("loadbefore"),
			uses: [...names("depend"), ...names("softdepend")],
		};
	}
	const dependencies = Object.entries(record(record(yaml.dependencies).server)).map(([plugin, value]) => ({ ...record(value), plugin }) as DependencyEntry);
	const ordered = (load: string): Link[] =>
		dependencies.filter((entry) => String(entry.load).toUpperCase() === load).map(({ plugin }) => ({ plugin, setting: `load: ${load}` }));
	return {
		name: String(yaml.name),
		file,
		provides: stringOrList(yaml.provides),
		after: ordered("BEFORE"),
		before: ordered("AFTER"),
		uses: dependencies.filter((entry) => !isFalse(entry["join-classpath"])).map(({ plugin }) => plugin),
	};
}
type DependencyEntry = { plugin: string; load?: unknown; "join-classpath"?: unknown };

/**
 * Who waits for whom when exactly these plugins load. Two jars with one plugin name both count, as in Paper. Unlike in
 * Paper, so does a plugin that won't load because a required plugin is missing.
 */
export function orderLinks(plugins: PluginDescriptor[]): OrderLink[] {
	const named = new Map(plugins.map((plugin) => [plugin.name, plugin]));
	const installed = new Map(named);
	for (const plugin of named.values()) for (const name of plugin.provides) if (!installed.has(name)) installed.set(name, plugin);
	const links: OrderLink[] = [];
	const add = (from: string, to: string, by: PluginDescriptor, target: string, setting: string) => {
		if (from !== to) links.push({ from, to, by, target, setting });
	};
	for (const plugin of plugins) {
		for (const { plugin: target, setting } of plugin.after) {
			const other = installed.get(target);
			if (!other) continue;
			if (plugin.file === "plugin.yml") {
				if (plugin.before.some((link) => link.plugin === target)) continue;
				if (other === plugin || other.uses.includes(plugin.name)) continue;
			}
			add(plugin.name, target, plugin, target, setting);
		}
		for (const { plugin: target, setting } of plugin.before) if (installed.has(target)) add(target, plugin.name, plugin, target, setting);
		// A provided name is a step of its own that waits for its provider, also when a plugin really has that name.
		for (const name of plugin.provides) add(name, plugin.name, plugin, name, "provides");
	}
	return links;
}

/** The shortest way from `from` to `to`, both included. */
function path(links: OrderLink[], from: string, to: string): string[] | undefined {
	const next = Map.groupBy(links, (link) => link.from);
	const previous = new Map<string, string | undefined>([[from, undefined]]);
	const queue = [from];
	for (const at of queue) {
		if (at === to) {
			const steps: string[] = [];
			for (let step: string | undefined = to; step !== undefined; step = previous.get(step)) steps.unshift(step);
			return steps;
		}
		for (const link of next.get(at) ?? []) {
			if (previous.has(link.to)) continue;
			previous.set(link.to, at);
			queue.push(link.to);
		}
	}
}

/**
 * The plugins that load at the next start: a jar in the update folder replaces one installed jar of its plugin. A second
 * installed jar of the same plugin stays and loads too.
 */
export function nextStart(installed: PluginDescriptor[], staged: PluginDescriptor[]): PluginDescriptor[] {
	const waiting = [...staged];
	return installed.map((plugin) => {
		const index = waiting.findIndex((update) => update.name === plugin.name);
		return index < 0 ? plugin : waiting.splice(index, 1)[0];
	});
}

/**
 * The loop that `jar` closes: one among the plugins of the next start with it (`after`) that isn't there without it
 * (`before`). Loops that are there already block neither other jars nor the one that repairs them.
 */
export function closedLoop(before: PluginDescriptor[], after: PluginDescriptor[], jar: PluginDescriptor): LoadLoop | undefined {
	const key = (link: OrderLink) => `${link.from}\n${link.to}`;
	const known = new Set(orderLinks(before).map(key));
	const links = orderLinks(after);
	const real = new Set(after.map((plugin) => plugin.name));
	let found: LoadLoop | undefined;
	let best = Infinity;
	for (const closing of links) {
		if (known.has(key(closing))) continue;
		const back = path(links, closing.to, closing.from);
		if (!back) continue;
		// Start at the plugin that waits; names that are only provided are steps of their provider.
		const plugins = [closing.from, ...back.slice(0, -1)].filter((name) => real.has(name));
		// Name a link of the jar itself where there is one, then the shortest loop.
		const rank = plugins.length + (closing.by === jar ? 0 : after.length);
		if (rank < best) {
			found = { plugins, closing };
			best = rank;
		}
	}
	return found;
}

/** `A → B → A`; a long loop is shortened in the middle. */
export function describeLoop(plugins: string[]): string {
	const shown = plugins.length > 9 ? [...plugins.slice(0, 5), `… ${plugins.length - 8} more …`, ...plugins.slice(-3)] : plugins;
	return [...shown, plugins[0]].join(" → ");
}

/** What the pusher is told: the loop, the link that closes it and the usual fix. */
export function explainLoop({ plugins, closing }: LoadLoop): string {
	const { by, target, setting } = closing;
	const link = by.file === "plugin.yml" || setting === "provides" ? `\`${setting}: ${target}\`` : `\`${target}\` with \`${setting}\``;
	const fix =
		by.file === "plugin.yml"
			? "`plugin.yml` can't leave the order out, so change another link of the loop: usual fix `load: OMIT` with `join-classpath: true` in place of a `load: BEFORE`."
			: setting === "provides"
				? "Usual fix: `load: OMIT` with `join-classpath: true` in place of a `load: BEFORE` in the loop."
				: "Usual fix: `load: OMIT` with `join-classpath: true` there.";
	return `It closes a plugin load-order loop: ${describeLoop(plugins)} (each waits for the next). The closing link is ${link} in ${by.name}'s \`${by.file}\`. ${fix}`;
}
