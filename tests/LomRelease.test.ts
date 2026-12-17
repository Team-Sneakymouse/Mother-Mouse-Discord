import assert from "node:assert/strict";
import { test } from "node:test";
import { ConflictError, LomRelease, parseOverlay } from "../src/utils/LomRelease.ts";
import type { Fetch } from "../src/utils/PluginDeployment.ts";

const base64 = (text: string) => Buffer.from(text).toString("base64");

test("managed servers are the server lines of every overlay on main", async () => {
	const files: Record<string, string> = {
		"servers/staging.txt": "# Staging\nserver 34ce83c2\n\ndisable com.sneakyrp.thirdparty:dynmap # no map\n",
		"servers/live.txt": "server   abcd1234   # Live\n",
	};
	const request: Fetch = async (input) => {
		const url = new URL(String(input));
		assert.equal(url.searchParams.get("ref"), "main");
		if (url.pathname.endsWith("/contents/servers"))
			return Response.json([
				...Object.keys(files).map((path) => ({ name: path.slice(8), path, type: "file" })),
				{ name: "README.md", path: "servers/README.md", type: "file" },
			]);
		const path = url.pathname.split("/contents/")[1];
		return Response.json({ content: base64(files[path]), encoding: "base64", sha: "blob" });
	};
	assert.deepEqual([...(await new LomRelease("token", request).managedServers())].sort(), ["34ce83c2", "abcd1234"]);
	assert.deepEqual(parseOverlay("servers/staging.txt", files["servers/staging.txt"]), {
		file: "servers/staging.txt",
		server: "34ce83c2",
		disabled: ["com.sneakyrp.thirdparty:dynmap"],
	});
});

test("a stale blob sha is a conflict; other refusals are errors that carry no token or GitHub message", async () => {
	for (const [status, message, conflict] of [
		[409, "conflict", true],
		[422, "plugins.txt does not match 0123abc", true],
		[422, "Invalid request: content is not valid Base64", false],
		[403, "Resource not accessible by personal access token", false],
	] as const) {
		const request: Fetch = async () => Response.json({ message }, { status });
		const error = await new LomRelease("secret-token", request).write("plugins.txt", "text", "sha", "message").catch((error) => error);
		assert.equal(error instanceof ConflictError, conflict, `${status} ${message}`);
		assert.doesNotMatch(String(error.message), /secret-token|Invalid request|Resource not accessible/);
	}
});

test("job logs follow GitHub's redirect without sending the token to the signed URL", async () => {
	const seen: { url: string; authorization: string | null }[] = [];
	const request: Fetch = async (input, init) => {
		const url = String(input);
		seen.push({ url, authorization: new Headers(init?.headers).get("authorization") });
		if (url.startsWith("https://api.github.com/")) {
			assert.equal(init?.redirect, "manual");
			return new Response(null, { status: 302, headers: { location: "https://logs.example/job?sig=1" } });
		}
		return new Response("2026-12-17T10:00:00.0000000Z ### Result\n");
	};
	assert.match(await new LomRelease("secret-token", request).jobLog(7), /### Result/);
	assert.deepEqual(seen, [
		{ url: "https://api.github.com/repos/Team-Sneakymouse/lom-release/actions/jobs/7/logs", authorization: "Bearer secret-token" },
		{ url: "https://logs.example/job?sig=1", authorization: null },
	]);
});
