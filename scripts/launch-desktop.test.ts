import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("pnpm app does not open the stock Electron binary", () => {
	const { scripts } = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	) as { scripts: { app: string } };
	assert.doesNotMatch(scripts.app, /\belectron \./);
});
