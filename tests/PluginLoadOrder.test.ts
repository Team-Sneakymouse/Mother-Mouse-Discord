import assert from "node:assert/strict";
import { test } from "node:test";
import {
	closedLoop,
	type DescriptorFile,
	describeLoop,
	explainLoop,
	nextStart,
	orderLinks,
	parseDescriptor,
	type PluginDescriptor,
} from "../src/utils/PluginLoadOrder.ts";
import shared from "./load-order-cases.json" with { type: "json" };

const paper = (name: string, dependencies: Record<string, string> = {}) =>
	parseDescriptor(
		"paper-plugin.yml",
		JSON.stringify({ name, dependencies: { server: Object.fromEntries(Object.entries(dependencies).map(([plugin, load]) => [plugin, { load }])) } }),
	);
/** The loop `jar` closes as an update of the plugin of its name. */
const closes = (current: PluginDescriptor[], jar: PluginDescriptor) => closedLoop(current, [...current.filter((plugin) => plugin.name !== jar.name), jar], jar);
const spigot = (name: string, softdepend: string[]) => parseDescriptor("plugin.yml", JSON.stringify({ name, softdepend }));

for (const { name, plugins, links, loop } of shared.cases) {
	test(`load order: ${name}`, () => {
		const set = plugins.map((plugin) => parseDescriptor(plugin.file as DescriptorFile, plugin.text.join("\n")));
		assert.deepEqual([...new Set(orderLinks(set).map(({ from, to }) => `${from} > ${to}`))].sort(), links);
		// Whichever plugin of the loop comes last closes it; the others close nothing.
		for (const last of set) {
			const closed = closes(
				set.filter((plugin) => plugin !== last),
				last,
			);
			// The same plugins in the same direction, whichever comes first.
			const rotated = closed && [...closed.plugins, ...closed.plugins].slice(closed.plugins.indexOf(loop?.[0] ?? "")).slice(0, closed.plugins.length);
			assert.deepEqual(rotated, loop?.includes(last.name) ? loop : undefined, last.name);
		}
	});
}

test("a loop that is there already blocks neither unrelated jars, its own plugins, nor the jar that repairs it", () => {
	const looped = [paper("Alpha", { Beta: "BEFORE" }), paper("Beta", { Alpha: "BEFORE" }), paper("Gamma", { Alpha: "BEFORE" })];
	assert.equal(closes(looped, paper("Gamma", { Beta: "BEFORE" })), undefined);
	assert.equal(closes(looped, paper("Delta", { Alpha: "BEFORE" })), undefined);
	assert.equal(closes(looped, paper("Alpha", { Beta: "BEFORE" })), undefined);
	assert.equal(closes(looped, paper("Alpha", { Beta: "OMIT" })), undefined);
	// Repairing one loop doesn't excuse another.
	assert.deepEqual(closes(looped, paper("Alpha", { Gamma: "BEFORE" }))?.plugins, ["Alpha", "Gamma"]);
});

test("a jar is refused for a link another plugin declares when only the jar brings it to life", () => {
	const current = [spigot("Magic", ["Alpha"]), paper("Beta", { Magic: "BEFORE" }), paper("Alpha", { Magic: "OMIT", Beta: "BEFORE" })];
	// Magic's softdepend gives way while Alpha names Magic; without that entry the link is back.
	assert.equal(closes([], current[2]), undefined);
	const loop = closes(current, paper("Alpha", { Beta: "BEFORE" }))!;
	assert.deepEqual(loop.plugins, ["Magic", "Alpha", "Beta"]);
	assert.match(explainLoop(loop), /The closing link is `softdepend: Alpha` in Magic's `plugin\.yml`\. `plugin\.yml` can't give class access without order/);
});

test("staged jars replace installed plugins of their name and are ignored without one", () => {
	const set = nextStart([paper("Alpha"), paper("Beta", { Alpha: "BEFORE" })], [paper("Alpha", { Beta: "BEFORE" }), paper("Ghost", { Alpha: "BEFORE" })]);
	assert.deepEqual(
		orderLinks(set).map(({ from, to }) => `${from} > ${to}`),
		["Alpha > Beta", "Beta > Alpha"],
	);
});

test("the explanation names the loop, the closing link and the fix; long loops are shortened", () => {
	const loop = closes([paper("Beta", { Gamma: "BEFORE" }), paper("Gamma", { Alpha: "BEFORE" })], paper("Alpha", { Beta: "BEFORE" }))!;
	assert.equal(
		explainLoop(loop),
		"it closes a plugin load-order loop: Alpha → Beta → Gamma → Alpha (each waits for the next). The closing link is `Beta` with `load: BEFORE` in Alpha's `paper-plugin.yml`. Usual fix: `load: OMIT` with `join-classpath: true` there.",
	);
	assert.equal(describeLoop([..."ABCDEFGHIJKL"]), "A → B → C → D → E → … 4 more … → J → K → L → A");
});

test("two jars with one plugin name both count", () => {
	const set = [paper("Foo", { Bar: "BEFORE" }), paper("Foo"), paper("Bar")];
	assert.deepEqual(
		orderLinks(set).map(({ from, to }) => `${from} > ${to}`),
		["Foo > Bar"],
	);
});

test("a descriptor without a name is refused", () => {
	assert.throws(() => parseDescriptor("plugin.yml", "main: x"), /no name/);
});
