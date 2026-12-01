import assert from "node:assert/strict";
import { test } from "node:test";
import { shareRate, split } from "./share.ts";

test("the posting rate goes only to generators that hold rooms", () => {
	const rooms = ["r0"];
	const held = split(rooms, 4).map((part) => part.length);
	assert.deepEqual(held, [1, 0, 0, 0]);
	assert.deepEqual(shareRate(held, 100), [100, 0, 0, 0]);
});

test("every room sees the same rate when rooms do not divide evenly", () => {
	const held = split(["r0", "r1", "r2", "r3", "r4"], 4).map(
		(part) => part.length,
	);
	assert.deepEqual(held, [2, 1, 1, 1]);
	const rates = shareRate(held, 50);
	assert.deepEqual(rates, [20, 10, 10, 10]);
	assert.equal(
		rates.reduce((total, rate) => total + rate, 0),
		50,
	);
});

test("no rooms, no rate", () => {
	assert.deepEqual(shareRate([0, 0], 10), [0, 0]);
});
