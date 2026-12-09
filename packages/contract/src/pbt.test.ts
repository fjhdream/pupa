import assert from "node:assert/strict";
import { test } from "node:test";
import { pbtNumRuns, pbtOptions, pbtSeedFor } from "./pbt.ts";

test("pbtSeedFor derives deterministic distinct seeds per property label", () => {
	const a1 = pbtSeedFor("mentions/code-blanking", {});
	const a2 = pbtSeedFor("mentions/code-blanking", {});
	const b = pbtSeedFor("markdown/no-raw-img", {});
	assert.equal(a1, a2);
	assert.notEqual(a1, b);
});

test("pbtSeedFor honors explicit numeric seed for exact failure replay", () => {
	assert.equal(
		pbtSeedFor("any-property", { PUPA_PBT_SEED: "-987654321" }),
		-987654321,
	);
	assert.equal(pbtSeedFor("any-property", { PUPA_PBT_SEED: "42" }), 42);
});

test("pbtNumRuns scales base runs and lets PUPA_PBT_RUNS override", () => {
	assert.equal(pbtNumRuns(40, {}), 40);
	assert.equal(pbtNumRuns(40, { PUPA_PBT_SCALE: "5" }), 200);
	assert.equal(
		pbtNumRuns(40, { PUPA_PBT_SCALE: "5", PUPA_PBT_RUNS: "12" }),
		12,
	);
});

test("pbtOptions forwards examples, path, and run parameters", () => {
	const opts = pbtOptions("demo", {
		runs: 25,
		examples: [["seed-case"]],
		env: { PUPA_PBT_SEED: "77", PUPA_PBT_PATH: "2:0:1" },
	});
	assert.deepEqual(opts, {
		seed: 77,
		numRuns: 25,
		examples: [["seed-case"]],
		path: "2:0:1",
	});
});
