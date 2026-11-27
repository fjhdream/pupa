import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { electronAppBundle, electronPackageJson } from "./brand-mac-app.ts";

test("pnpm app does not open the stock Electron binary", () => {
	const { scripts } = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	) as { scripts: { app: string } };
	assert.equal(scripts.app, "pnpm build && node scripts/launch-desktop.ts");
});

test("the Mac Electron executable resolves to its app bundle and package", () => {
	const executable =
		"/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron";
	assert.equal(
		electronAppBundle(executable),
		"/node_modules/electron/dist/Electron.app",
	);
	assert.equal(
		electronPackageJson(executable),
		"/node_modules/electron/package.json",
	);
});
