import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildDesktop, withoutImporter } from "./desktop-payload.ts";
import { closureOf, repo, toRepoPath } from "./import-graph.ts";

test("desktop ships JavaScript, the sandbox preload, database migrations and the separate Claude hook", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-desktop-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	buildDesktop(dir);
	assert.throws(() => buildDesktop(dir));
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	assert.equal(manifest.main, "src/desktop/main.js");
	for (const file of closureOf(join(repo, "src/desktop/main.ts"))) {
		const emitted = toRepoPath(file).replace(/\.ts$/, ".js");
		assert.ok(existsSync(join(dir, emitted)), emitted);
	}
	for (const file of [
		"src/server/migrations/sqlite/001_initial.sql",
		"src/server/migrations/postgres/001_initial.sql",
		"src/desktop/preload.cjs",
		"src/runtime/runners/confine-hook.ts",
		"src/runtime/runners/confine.ts",
		"packages/contract/src/permissions.ts",
	]) {
		assert.deepEqual(
			readFileSync(join(dir, file)),
			readFileSync(join(repo, file)),
		);
	}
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
