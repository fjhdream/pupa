import assert from "node:assert/strict";
import { test } from "node:test";
import { handleFromName } from "./events.ts";

test("derives a handle from a display name", () => {
	assert.equal(handleFromName("Claude"), "claude");
	assert.equal(handleFromName("Ana Lima"), "ana-lima");
	assert.equal(handleFromName("  Build Bot 2! "), "build-bot-2");
});

test("finds no handle in a name without latin letters or digits", () => {
	assert.equal(handleFromName("小助手"), null);
	assert.equal(handleFromName(""), null);
});

test("keeps the derived handle within 32 characters", () => {
	assert.equal(handleFromName("a".repeat(40))?.length, 32);
});
