import assert from "node:assert/strict";
import { test } from "node:test";
import { requestOrder } from "./request-order.ts";

test("only the newest request may apply its reply when the caller wants the latest", () => {
	const ask = requestOrder();
	const older = ask();
	assert.equal(older.latest(), true);
	const newer = ask();
	assert.equal(older.latest(), false);
	assert.equal(newer.latest(), true);
});

test("a slow poll still counts until a newer one has answered", () => {
	const ask = requestOrder();
	const first = ask();
	const second = ask();
	const third = ask();
	assert.equal(first.settle(), true);
	assert.equal(third.settle(), true);
	assert.equal(second.settle(), false);
	assert.equal(ask().settle(), true);
});
