import assert from "node:assert/strict";
import { test } from "node:test";
import { balancedShard } from "./ci-shards.ts";

test("duration shards preserve every discovered file, including new files", () => {
	const files = [
		"slow.test.ts",
		"new.test.ts",
		"small.test.ts",
		"gone.test.ts",
	];
	const weights = { "slow.test.ts": 8, "small.test.ts": 2, "gone.test.ts": 0 };
	const groups = [1, 2, 3].map((index) =>
		balancedShard(files, weights, `${index}/3`),
	);
	assert.deepEqual(groups.flat().sort(), [...files].sort());
	assert.ok(groups.every((group) => group.length > 0));
	for (const [index, group] of groups.entries()) {
		assert.deepEqual(
			balancedShard([...files].reverse(), weights, `${index + 1}/3`),
			group,
		);
	}
});

test("duration shards separate long files instead of stacking their runtimes", () => {
	const weights = { a: 8, b: 7, c: 6, d: 5, e: 4 };
	const groups = [1, 2].map((index) =>
		balancedShard(Object.keys(weights), weights, `${index}/2`),
	);
	assert.deepEqual(groups.flat().sort(), Object.keys(weights));
	for (const group of groups) {
		const seconds = group.reduce(
			(sum, file) => sum + weights[file as keyof typeof weights],
			0,
		);
		assert.ok(seconds <= 17, `A shard takes ${seconds} seconds.`);
	}
});

test("zero-duration files still produce nonempty deterministic shards", () => {
	const files = ["a", "b", "c"];
	const weights = { a: 0, b: 0, c: 0 };
	const groups = [1, 2, 3].map((index) =>
		balancedShard(files, weights, `${index}/3`),
	);
	assert.deepEqual(groups.flat().sort(), files);
	assert.deepEqual(
		groups.map((group) => group.length),
		[1, 1, 1],
	);
});

test("invalid shard selections and duplicate files fail instead of losing coverage", () => {
	for (const shard of ["", "0/2", "1/0", "3/2", "1/3", "1.5/2", "1/2x"]) {
		assert.throws(() => balancedShard(["a", "b"], {}, shard));
	}
	assert.throws(() => balancedShard([], {}, "1/1"));
	assert.throws(() => balancedShard(["a", "a"], {}, "1/2"));
});
