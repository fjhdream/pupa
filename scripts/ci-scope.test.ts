import assert from "node:assert/strict";
import { test } from "node:test";
import { scopeOf } from "./ci-scope.ts";

test("a change to one side checks only that side", () => {
	assert.deepEqual(
		scopeOf(["web/src/features/rooms/RoomView.tsx", "web/vite.config.ts"]),
		{
			web: true,
			server: false,
		},
	);
	assert.deepEqual(
		scopeOf(["src/server/app.ts", "src/machine/main.ts", "src/local/main.ts"]),
		{
			web: false,
			server: true,
		},
	);
});

test("a change to the contract, or to anything unknown, checks both sides", () => {
	for (const file of [
		"packages/contract/src/web-api.ts",
		"pnpm-lock.yaml",
		"package.json",
		".github/workflows/ci.yml",
	]) {
		assert.deepEqual(scopeOf(["web/src/App.tsx", file]), {
			web: true,
			server: true,
		});
	}
});
