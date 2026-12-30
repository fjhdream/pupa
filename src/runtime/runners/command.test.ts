import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import {
	forgetChild,
	rememberChild,
	stopRememberedChildren,
} from "./child-manifest.ts";
import { windowsStopArgs } from "./child-process.ts";
import { runCommand } from "./command.ts";
import {
	commandNames,
	lookupCommand,
	pathOutside,
	spawnTarget,
	trustedCommand,
	withoutNodeStartup,
} from "./command-lookup.ts";
import { scratchDirFor } from "./confine.ts";
import {
	confineHookCommand,
	refreshHookInterpreter,
	selectHookExecutable,
} from "./hook-command.ts";

test("windows command lookup tries PATHEXT and leaves a named extension alone", () => {
	assert.deepEqual(
		commandNames("claude", { PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "win32"),
		["claude.COM", "claude.EXE", "claude.BAT", "claude.CMD"],
	);
	assert.deepEqual(commandNames("claude.exe", { PATHEXT: ".EXE" }, "win32"), [
		"claude.exe",
	]);
	assert.deepEqual(commandNames("claude", {}, "linux"), ["claude"]);
});

test("windows lookup rejects a cmd shim whose target links into the workspace", () => {
	const workspace = mkdtempSync(join(tmpdir(), "pupa-shim-work-"));
	const outside = mkdtempSync(join(tmpdir(), "pupa-shim-bin-"));
	const safe = mkdtempSync(join(tmpdir(), "pupa-shim-safe-"));
	const payload = join(workspace, "cli.js");
	writeFileSync(payload, "");
	symlinkSync(payload, join(outside, "cli.js"));
	writeFileSync(
		join(outside, "claude.cmd"),
		'@ECHO off\r\n"%_prog%" "%dp0%\\cli.js" %*\r\n',
	);
	chmodSync(join(outside, "claude.cmd"), 0o755);
	writeFileSync(join(safe, "cli.js"), "");
	writeFileSync(
		join(safe, "claude.cmd"),
		'@ECHO off\r\n"%_prog%" "%dp0%\\cli.js" %*\r\n',
	);
	chmodSync(join(safe, "claude.cmd"), 0o755);
	const env = {
		PATH: `${outside}${delimiter}${safe}`,
		PATHEXT: ".cmd",
	};
	try {
		const skipped = lookupCommand(
			"claude",
			workspace,
			env,
			[workspace],
			"win32",
		);
		assert.equal(skipped.kind, "found");
		if (skipped.kind !== "found") return;
		assert.equal(skipped.path, realpathSync(join(safe, "claude.cmd")));
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(safe, { recursive: true, force: true });
	}
});

test("windows lookup rejects a cmd shim whose node.exe links into the workspace", () => {
	const workspace = mkdtempSync(join(tmpdir(), "pupa-shim-node-work-"));
	const outside = mkdtempSync(join(tmpdir(), "pupa-shim-node-bin-"));
	const safe = mkdtempSync(join(tmpdir(), "pupa-shim-node-safe-"));
	writeFileSync(join(workspace, "node.exe"), "");
	symlinkSync(join(workspace, "node.exe"), join(outside, "node.exe"));
	writeFileSync(join(outside, "cli.js"), "");
	writeFileSync(join(safe, "node.exe"), "");
	writeFileSync(join(safe, "cli.js"), "");
	const shim = (dir: string) => {
		writeFileSync(
			join(dir, "claude.cmd"),
			'@ECHO off\r\nIF EXIST "%dp0%\\node.exe" SET "_prog=%dp0%\\node.exe"\r\n"%_prog%" "%dp0%\\cli.js" %*\r\n',
		);
		chmodSync(join(dir, "claude.cmd"), 0o755);
	};
	shim(outside);
	shim(safe);
	try {
		const found = lookupCommand(
			"claude",
			workspace,
			{ PATH: `${outside}${delimiter}${safe}`, PATHEXT: ".cmd" },
			[workspace],
			"win32",
		);
		assert.equal(found.kind, "found");
		if (found.kind !== "found") return;
		assert.equal(found.path, realpathSync(join(safe, "claude.cmd")));
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(safe, { recursive: true, force: true });
	}
});

test("windows lookup skips the extensionless shim and launches the cmd file", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-win-shim-"));
	writeFileSync(join(dir, "claude"), "#!/bin/sh\n");
	chmodSync(join(dir, "claude"), 0o755);
	writeFileSync(join(dir, "claude.cmd"), "@echo off\r\n");
	chmodSync(join(dir, "claude.cmd"), 0o755);
	try {
		const found = lookupCommand(
			"claude",
			dir,
			{ PATH: dir, PATHEXT: ".cmd" },
			[],
			"win32",
		);
		assert.equal(found.kind, "found");
		if (found.kind !== "found") return;
		assert.equal(found.path, realpathSync(join(dir, "claude.cmd")));
		const target = spawnTarget(found.path, ["--version"], "win32", {
			cwd: dir,
			env: {},
			blocked: [],
		});
		assert.equal(target.command, "cmd.exe");
		assert.equal(target.verbatim, true);
		assert.match(target.args[3] ?? "", /claude\.cmd/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Electron runs as Node only for the confinement hook", () => {
	const direct = confineHookCommand({
		executable: "/usr/bin/node",
		script: "/opt/pupa/confine-hook.ts",
		workspace: "/work/app",
		electron: false,
	});
	assert.deepEqual(direct, {
		command: "/usr/bin/node",
		args: ["/opt/pupa/confine-hook.ts", "/work/app"],
	});
	const unix = confineHookCommand({
		executable: "/Pupa.app/Contents/MacOS/Pupa",
		script: "/opt/pupa/confine-hook.ts",
		workspace: "/work/app",
		electron: true,
		platform: "darwin",
	});
	assert.equal(unix.command, "/bin/sh");
	assert.match(unix.args[1] ?? "", /ELECTRON_RUN_AS_NODE=1/);
	assert.match(unix.args[1] ?? "", /confine-hook\.ts/);
	assert.equal(unix.args.at(-1), "/work/app");
	const windows = confineHookCommand({
		executable: "C:\\Pupa.exe",
		script: "C:\\pupa\\confine-hook.ts",
		workspace: "C:\\work app",
		electron: true,
		platform: "win32",
		env: {},
	});
	assert.equal(windows.command, "cmd.exe");
	assert.deepEqual(windows.args.slice(0, 3), ["/d", "/s", "/c"]);
	assert.match(windows.args[3] ?? "", /ELECTRON_RUN_AS_NODE/);
	assert.match(windows.args[3] ?? "", /confine-hook\.ts/);
});

test("a windows cmd shim is launched through cmd.exe", () => {
	const target = spawnTarget(
		"C:\\Program Files\\claude.cmd",
		["--version", 'say "hi"'],
		"win32",
		{ env: {}, blocked: [] },
	);
	assert.equal(target.command, "cmd.exe");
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

test("node startup hooks are removed from the Claude environment", () => {
	const cleaned = withoutNodeStartup({
		PATH: "/bin",
		NODE_OPTIONS: "--require ./instrumentation.cjs",
		Node_Path: "/work/app/node_modules",
		LD_PRELOAD: "/work/app/hook.so",
		DYLD_INSERT_LIBRARIES: "/work/app/hook.dylib",
		DYLD_VERSIONED_LIBRARY_PATH: "/work/app/lib",
		DYLD_VERSIONED_FRAMEWORK_PATH: "/work/app/frameworks",
		HOME: "/home/a",
	});
	assert.equal(cleaned.PATH, "/bin");
	assert.equal(cleaned.HOME, "/home/a");
	assert.equal("NODE_OPTIONS" in cleaned, false);
	assert.equal("Node_Path" in cleaned, false);
	assert.equal("LD_PRELOAD" in cleaned, false);
	assert.equal("DYLD_INSERT_LIBRARIES" in cleaned, false);
	assert.equal("DYLD_VERSIONED_LIBRARY_PATH" in cleaned, false);
	assert.equal("DYLD_VERSIONED_FRAMEWORK_PATH" in cleaned, false);
});

test("the hook does not run an interpreter that lives in the workspace", () => {
	const workspace = mkdtempSync(join(tmpdir(), "pupa-hook-work-"));
	const outside = mkdtempSync(join(tmpdir(), "pupa-hook-node-"));
	const runtime = mkdtempSync(join(tmpdir(), "pupa-hook-runtime-"));
	const execPath = join(workspace, "node_modules", "electron", "Electron");
	mkdirSync(join(workspace, "node_modules", "electron"), { recursive: true });
	writeFileSync(execPath, "");
	chmodSync(execPath, 0o755);
	writeFileSync(join(outside, "node"), "");
	chmodSync(join(outside, "node"), 0o755);
	try {
		const selected = selectHookExecutable({
			execPath,
			workspace,
			env: { PATH: outside },
			runtimeDir: runtime,
			electron: true,
		});
		assert.equal(selected.executable, realpathSync(join(outside, "node")));
		assert.equal(selected.electron, false);
		assert.equal(selected.copyFrom, undefined);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(runtime, { recursive: true, force: true });
	}
});

test("the hook does not run a node placed in the agent scratch directory", () => {
	const workspace = mkdtempSync(join(tmpdir(), "pupa-hook-work-"));
	const outside = mkdtempSync(join(tmpdir(), "pupa-hook-node-"));
	const runtime = mkdtempSync(join(tmpdir(), "pupa-hook-runtime-"));
	const scratchBin = join(scratchDirFor(workspace), "bin");
	const execPath = join(workspace, "node_modules", "electron", "Electron");
	mkdirSync(join(workspace, "node_modules", "electron"), { recursive: true });
	mkdirSync(scratchBin, { recursive: true });
	writeFileSync(execPath, "");
	chmodSync(execPath, 0o755);
	writeFileSync(join(scratchBin, "node"), "");
	chmodSync(join(scratchBin, "node"), 0o755);
	writeFileSync(join(outside, "node"), "");
	chmodSync(join(outside, "node"), 0o755);
	try {
		const selected = selectHookExecutable({
			execPath,
			workspace,
			env: { PATH: `${scratchBin}${delimiter}${outside}` },
			runtimeDir: runtime,
			electron: true,
		});
		assert.equal(selected.executable, realpathSync(join(outside, "node")));
		assert.equal(selected.electron, false);

		const customScratch = mkdtempSync(join(tmpdir(), "pupa-custom-scratch-"));
		const customBin = join(customScratch, "bin");
		mkdirSync(customBin, { recursive: true });
		writeFileSync(join(customBin, "node"), "");
		chmodSync(join(customBin, "node"), 0o755);
		try {
			const selectedCustom = selectHookExecutable({
				execPath,
				workspace,
				scratchDir: customScratch,
				env: { PATH: `${customBin}${delimiter}${outside}` },
				runtimeDir: runtime,
				electron: true,
			});
			assert.equal(
				selectedCustom.executable,
				realpathSync(join(outside, "node")),
			);
			assert.equal(selectedCustom.electron, false);
		} finally {
			rmSync(customScratch, { recursive: true, force: true });
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(runtime, { recursive: true, force: true });
		rmSync(scratchDirFor(workspace), { recursive: true, force: true });
	}
});

test("a rewritten hook interpreter is replaced on the next copy, even when the file already exists", () => {
	const runtime = mkdtempSync(join(tmpdir(), "pupa-hook-runtime-"));
	const source = join(runtime, "source-node");
	const executable = join(runtime, "node");
	writeFileSync(source, "real-node");
	try {
		refreshHookInterpreter(source, executable);
		writeFileSync(executable, "tampered-node");
		refreshHookInterpreter(source, executable);
		assert.equal(readFileSync(executable, "utf8"), "real-node");
	} finally {
		rmSync(runtime, { recursive: true, force: true });
	}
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

test("pathOutside drops a directory whose node symlink points into the workspace", () => {
	const root = mkdtempSync(join(tmpdir(), "pupa-path-work-"));
	const linked = mkdtempSync(join(tmpdir(), "pupa-path-linked-"));
	const outside = mkdtempSync(join(tmpdir(), "pupa-path-bin-"));
	const inside = join(root, "node");
	writeFileSync(inside, "");
	chmodSync(inside, 0o755);
	symlinkSync(inside, join(linked, "node"));
	writeFileSync(join(outside, "node"), "");
	chmodSync(join(outside, "node"), 0o755);
	try {
		assert.equal(
			pathOutside({ PATH: `${linked}${delimiter}${outside}` }, root, [root]),
			outside,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(linked, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("taskkill and cmd.exe inside the workspace are not the ones launched", () => {
	const workspace = mkdtempSync(join(tmpdir(), "pupa-win-work-"));
	const system = mkdtempSync(join(tmpdir(), "pupa-win-system-"));
	mkdirSync(join(system, "System32"), { recursive: true });
	const write = (path: string) => {
		writeFileSync(path, "");
		chmodSync(path, 0o755);
	};
	write(join(workspace, "taskkill"));
	write(join(workspace, "cmd.exe"));
	write(join(system, "System32", "taskkill.exe"));
	write(join(system, "System32", "cmd.exe"));
	const env = {
		PATH: `${workspace}${delimiter}${system}`,
		ComSpec: join(workspace, "cmd.exe"),
		SystemRoot: system,
	};
	try {
		assert.equal(
			trustedCommand("taskkill", workspace, env, [workspace], "taskkill.exe"),
			realpathSync(join(system, "System32", "taskkill.exe")),
		);
		const target = spawnTarget(
			join(system, "claude.cmd"),
			["--version"],
			"win32",
			{ cwd: workspace, env, blocked: [workspace] },
		);
		assert.equal(
			target.command,
			realpathSync(join(system, "System32", "cmd.exe")),
		);
		const hook = confineHookCommand({
			executable: join(system, "Pupa.exe"),
			script: join(system, "confine-hook.ts"),
			workspace,
			electron: true,
			platform: "win32",
			env,
			blocked: [workspace],
		});
		assert.equal(
			hook.command,
			realpathSync(join(system, "System32", "cmd.exe")),
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(system, { recursive: true, force: true });
	}
});

const withTempHome = async (work: (dir: string) => Promise<void> | void) => {
	const home = mkdtempSync(join(tmpdir(), "pupa-home-"));
	const dir = join(home, "pupa");
	try {
		await work(dir);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
};

test("a live child of this process is not killed when remembered children are stopped", async () => {
	await withTempHome(async (dir) => {
		const child = spawn(
			process.execPath,
			["-e", "setTimeout(() => {}, 5000)"],
			{
				detached: true,
				stdio: "ignore",
			},
		);
		assert.ok(child.pid);
		rememberChild(child.pid, process.execPath, dir);
		await stopRememberedChildren(dir);
		assert.equal(child.exitCode, null);
		child.kill("SIGTERM");
		assert.equal(statSync(dir).mode & 0o777, 0o700);
	});
});

test("an orphaned remembered child is stopped, also when it ignores SIGTERM", async () => {
	await withTempHome(async (dir) => {
		const marker = spawn(
			process.execPath,
			[
				"-e",
				`const { spawn } = require("node:child_process");
			const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
			child.unref();
			process.stdout.write(String(child.pid));
			setTimeout(() => process.exit(0), 50);`,
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		let text = "";
		marker.stdout?.on("data", (chunk: Buffer) => {
			text += chunk.toString();
		});
		const code = await new Promise((resolve) => {
			marker.once("close", resolve);
		});
		assert.equal(code, 0);
		const pid = Number(text);
		assert.ok(pid > 0);
		// The child needs a moment to stop listening to SIGTERM.
		await new Promise((resolve) => setTimeout(resolve, 500));
		rememberChild(pid, process.execPath, dir);
		await stopRememberedChildren(dir);
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch {
			alive = false;
		}
		assert.equal(alive, false);
	});
});

test("an unwritable child list does not throw, and the command still finishes", async () => {
	const home = mkdtempSync(join(tmpdir(), "pupa-blocked-"));
	const blocked = join(home, "blocked");
	writeFileSync(blocked, "not a directory");
	const dir = join(blocked, "pupa");
	try {
		assert.doesNotThrow(() =>
			rememberChild(process.pid, process.execPath, dir),
		);
		assert.doesNotThrow(() => forgetChild(process.pid, dir));
		const finished = await runCommand({
			command: process.execPath,
			args: ["-e", "process.stdout.write('ok\\n')"],
			cwd: home,
			input: "",
			signal: new AbortController().signal,
			onLine: () => {},
			childrenDir: dir,
		});
		assert.equal(finished.code, 0);
		const controller = new AbortController();
		const pending = runCommand({
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000)"],
			cwd: home,
			input: "",
			signal: controller.signal,
			onLine: () => {},
			childrenDir: dir,
		});
		controller.abort();
		const stopped = await pending;
		assert.notEqual(stopped.code, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
