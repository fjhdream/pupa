import assert from "node:assert/strict";
import { test } from "node:test";
import { skewOf, unversioned, versionOf } from "./version.ts";

test("a client inside the server's window is served, one outside is told which side is old", () => {
	const window = { current: 3, oldest: 2 };
	assert.equal(skewOf(2, window), "ok");
	assert.equal(skewOf(3, window), "ok");
	assert.equal(skewOf(1, window), "client-too-old");
	assert.equal(skewOf(4, window), "server-too-old");
});

test("a request without a readable version counts as version 1", () => {
	assert.equal(versionOf("2"), 2);
	assert.equal(versionOf(undefined), unversioned);
	assert.equal(versionOf(""), unversioned);
	assert.equal(versionOf("two"), unversioned);
	assert.equal(versionOf("0"), unversioned);
	assert.equal(unversioned, 1);
});
