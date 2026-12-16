import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildDesktop, withoutImporter } from "./desktop-payload.ts";
import { closureOf, repo, toRepoPath } from "./import-graph.ts";

test("desktop ships JavaScript, the sandbox preload and the separate Claude hook without server code or migrations", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-desktop-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	buildDesktop(dir);
	assert.throws(() => buildDesktop(dir));
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	assert.equal(manifest.main, "src/desktop/main.js");
	const closure = [...closureOf(join(repo, "src/desktop/main.ts"))].map(
		toRepoPath,
	);
	assert.deepEqual(
		closure.filter((path) => path.startsWith("src/server/")),
		[],
		"Desktop thin client must not pull server code into its bundle.",
	);
	for (const path of closure) {
		const emitted = path.replace(/\.ts$/, ".js");
		assert.ok(existsSync(join(dir, emitted)), emitted);
	}
	assert.equal(existsSync(join(dir, "src/server/migrations")), false);
	for (const file of [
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
