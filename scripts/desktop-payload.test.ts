import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { payloadFolders, withoutImporter } from "./desktop-payload.ts";
import { closureOf, repo, toRepoPath } from "./import-graph.ts";

test("the packed app carries every file the desktop entry imports", () => {
	const reached = [...closureOf(join(repo, "src/desktop/main.ts"))].map(
		toRepoPath,
	);
	const missing = reached.filter(
		(file) => !payloadFolders.some((folder) => file.startsWith(`${folder}/`)),
	);
	assert.ok(reached.length > 1, "The import walk found nothing past main.ts.");
	assert.deepEqual(
		missing,
		[],
		"Add these files' folders to payloadFolders in scripts/desktop-payload.ts.",
	);
});

test("the payload's lockfile keeps the server's packages and drops the page's", () => {
	const lockfile = readFileSync(join(repo, "pnpm-lock.yaml"), "utf8");
	const pruned = withoutImporter(lockfile, "web");
	assert.match(lockfile, /^ {2}web:$/m);
	assert.doesNotMatch(pruned, /^ {2}web:$/m);
	assert.match(pruned, /^ {2}\.:$/m);
	assert.match(pruned, /^ {2}packages\/contract:$/m);
	assert.match(pruned, /^packages:$/m);
});

test("the packed app carries the sandbox preload script inside payloadFolders", () => {
	const preloadPath = "src/desktop/preload.cjs";
	assert.equal(existsSync(join(repo, preloadPath)), true);
	assert.equal(
		payloadFolders.some((folder) => preloadPath.startsWith(`${folder}/`)),
		true,
	);
});
