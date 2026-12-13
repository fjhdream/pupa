import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	JSON_BUNDLE_MAX_BYTES,
	runBlindLocalizationGate,
	TEXT_REPORT_MAX_BYTES,
} from "./diagnostics-blind-gate.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));

test("6-fault blind localization regression gate passes all fault classes with zero secret leakage", async () => {
	const report = await runBlindLocalizationGate();

	assert.equal(report.totalCount, 6);
	assert.equal(
		report.passed,
		true,
		report.results
			.filter((result) => !result.passed)
			.map((result) => `${result.id}: ${result.failures.join("; ")}`)
			.join("\n"),
	);
	assert.equal(report.passedCount, 6);

	const expectedKinds = [
		["F1", "http"],
		["F2", "sse"],
		["F3", "machine_lease"],
		["F4", "workspace_sync"],
		["F5", "render_crash"],
		["F6", "desktop_boot_sandbox"],
	] as const;

	for (const [id, kind] of expectedKinds) {
		const result = report.results.find((entry) => entry.id === id);
		assert.ok(result !== undefined, `missing fault class ${id}`);
		assert.equal(result.kind, kind);
		assert.equal(result.passed, true, result.failures.join("; "));
		assert.deepEqual(result.failures, []);
		assert.deepEqual(result.leaksText, []);
		assert.deepEqual(result.leaksJson, []);
		assert.ok(result.textBytes <= TEXT_REPORT_MAX_BYTES);
		assert.ok(result.jsonBytes <= JSON_BUNDLE_MAX_BYTES);
		assert.ok(
			result.droppedByOverflow > 0,
			`${id} must prove routine overflow eviction while pinning early alerts`,
		);
	}
});

test("diagnostics-blind-gate.ts executes directly via node and prints per-fault summary", async () => {
	const { stdout, stderr } = await run(
		process.execPath,
		["scripts/diagnostics-blind-gate.ts"],
		{ cwd: repo, encoding: "utf8" },
	);
	assert.equal(stderr, "");
	for (const id of ["F1", "F2", "F3", "F4", "F5", "F6"]) {
		assert.match(stdout, new RegExp(`PASS ${id} \\(`));
	}
	assert.match(stdout, /6\/6 fault classes passed/);
});
