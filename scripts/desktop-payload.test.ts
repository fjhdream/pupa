import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { payloadFolders } from "./desktop-payload.ts";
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
