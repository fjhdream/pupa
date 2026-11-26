import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import {
	commandNames,
	pathOutside,
	spawnTarget,
	windowsStopArgs,
	withNodeMode,
} from "./command.ts";

test("windows command lookup tries PATHEXT and leaves a named extension alone", () => {
	assert.deepEqual(
		commandNames("claude", { PATHEXT: ".COM;.EXE;.BAT" }, "win32"),
		["claude", "claude.COM", "claude.EXE", "claude.BAT"],
	);
	assert.deepEqual(commandNames("claude.exe", { PATHEXT: ".EXE" }, "win32"), [
		"claude.exe",
	]);
	assert.deepEqual(commandNames("claude", {}, "linux"), ["claude"]);
});

test("the packaged app marks its child environment so Electron runs as Node", () => {
	assert.equal(
		withNodeMode({ PATH: "/bin" }, false).ELECTRON_RUN_AS_NODE,
		undefined,
	);
	assert.equal(withNodeMode({ PATH: "/bin" }, true).ELECTRON_RUN_AS_NODE, "1");
});

test("a windows cmd shim is launched through cmd.exe", () => {
	const target = spawnTarget(
		"C:\\Program Files\\claude.cmd",
		["--version", 'say "hi"'],
		"win32",
	);
	assert.equal(target.command, process.env.ComSpec || "cmd.exe");
	assert.equal(target.verbatim, true);
	assert.deepEqual(target.args.slice(0, 3), ["/d", "/s", "/c"]);
	assert.match(target.args[3] ?? "", /claude\.cmd/);
	assert.match(target.args[3] ?? "", /--version/);
	assert.equal(target.args[3]?.startsWith('"'), true);
	assert.equal(target.args[3]?.endsWith('"'), true);
	const direct = spawnTarget("/usr/local/bin/claude", ["--version"], "linux");
	assert.equal(direct.command, "/usr/local/bin/claude");
	assert.deepEqual(direct.args, ["--version"]);
	assert.equal(direct.verbatim, false);
});

test("stopping a windows shim kills the process tree", () => {
	assert.deepEqual(windowsStopArgs(42), ["/pid", "42", "/t", "/f"]);
});

test("pathOutside drops a PATH entry inside the workspace, including a relative one", () => {
	const root = mkdtempSync(join(tmpdir(), "pupa-path-work-"));
	const outside = mkdtempSync(join(tmpdir(), "pupa-path-bin-"));
	mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
	try {
		assert.equal(
			pathOutside({ PATH: `node_modules/.bin${delimiter}${outside}` }, root, [
				root,
			]),
			outside,
		);
		assert.equal(
			pathOutside(
				{ Path: `${join(root, "bin")}${delimiter}${outside}` },
				root,
				[root],
			),
			outside,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});
