import assert from "node:assert/strict";
import { test } from "node:test";
import { bundleInfo, desktopIdentity, openCommand } from "./identity.ts";

const stockElectron = {
	CFBundleName: "Electron",
	CFBundleDisplayName: "Electron",
	CFBundleIdentifier: "com.github.Electron",
	CFBundleExecutable: "Electron",
	CFBundleIconFile: "electron.icns",
} as const;

test("the macOS bundle shows Pupa and the Pupa icon", () => {
	const info = bundleInfo("0.1.0");
	assert.equal(info.CFBundleDisplayName, "Pupa");
	assert.equal(info.CFBundleName, "Pupa");
	assert.equal(info.CFBundleExecutable, desktopIdentity.executable);
	assert.equal(info.CFBundleIdentifier, desktopIdentity.bundleId);
	assert.equal(info.CFBundleIconFile, "pupa.icns");
	assert.equal(info.CFBundleShortVersionString, "0.1.0");
	assert.equal(desktopIdentity.iconDrawing, "src/desktop/app-icon.svg");
	for (const key of Object.keys(
		stockElectron,
	) as (keyof typeof stockElectron)[]) {
		assert.notEqual(info[key], stockElectron[key]);
	}
});

test("darwin opens the branded app and other systems open Electron", () => {
	const paths = {
		appPath: "/repo",
		branded: "/Pupa.app/Contents/MacOS/Pupa",
		electron: "/electron",
	};
	assert.deepEqual(openCommand("darwin", paths), {
		command: paths.branded,
		args: ["/repo"],
	});
	assert.deepEqual(openCommand("linux", paths), {
		command: paths.electron,
		args: ["/repo"],
	});
	assert.deepEqual(openCommand("win32", paths), {
		command: paths.electron,
		args: ["/repo"],
	});
});
