import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { closureOf } from "../src/runtime/import-closure.ts";
import type { createClaudeCodeRunner } from "../src/runtime/runners/claude-code.ts";
import type { executionWorkspace } from "../src/runtime/workspace.ts";
import { buildDesktop, desktopLockfile } from "./desktop-payload.ts";
import { repo } from "./import-graph.ts";

test("desktop ships JavaScript, the sandbox preload and the separate Claude hook without server code or migrations", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-desktop-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	buildDesktop(dir);
	assert.throws(() => buildDesktop(dir));
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	assert.equal(manifest.main, "src/desktop/main.js");
	assert.equal(manifest.dependencies, undefined);
	assert.equal(manifest.scripts, undefined);
	const closure = [...closureOf(repo, "src/desktop/main.ts")];
	assert.deepEqual(
		closure.filter((path) => path.startsWith("src/server/")),
		[],
		"Desktop thin client must not pull server code into its bundle.",
	);
	for (const path of closure) {
		const emitted = path.replace(/\.ts$/, ".js");
		assert.ok(existsSync(join(dir, emitted)), emitted);
	}
	const machine = spawnSync(
		process.execPath,
		[join(dir, "src/machine/main.js"), "--help"],
		{ encoding: "utf8" },
	);
	assert.equal(machine.status, 0, machine.stderr);
	assert.equal(existsSync(join(dir, "src/server/migrations")), false);
	const hookFiles = [...closureOf(repo, "src/runtime/runners/confine-hook.ts")];
	assert.ok(hookFiles.length > 0);
	for (const file of ["src/desktop/preload.cjs", ...hookFiles]) {
		assert.deepEqual(
			readFileSync(join(dir, file)),
			readFileSync(join(repo, file)),
		);
	}
});

test("compiled desktop Claude runner stages and runs its confinement hook", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-desktop-"));
	const fakeHome = mkdtempSync(join(tmpdir(), "pupa-desktop-home-"));
	const workspaceDir = mkdtempSync(join(tmpdir(), "pupa-desktop-work-"));
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(workspaceDir, { recursive: true, force: true });
	});
	buildDesktop(dir);
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = fakeHome;
	if (process.platform === "win32") {
		process.env.USERPROFILE = fakeHome;
	}
	try {
		const claudeModule = (await import(
			pathToFileURL(join(dir, "src/runtime/runners/claude-code.js")).href
		)) as {
			createClaudeCodeRunner: typeof createClaudeCodeRunner;
		};
		const workspaceModule = (await import(
			pathToFileURL(join(dir, "src/runtime/workspace.js")).href
		)) as {
			executionWorkspace: typeof executionWorkspace;
		};
		const realWorkspace = realpathSync(workspaceDir);
		const outsidePath = join(realpathSync(fakeHome), "outside.txt");
		const insidePath = join(realWorkspace, "inside.txt");
		const runner = claudeModule.createClaudeCodeRunner(
			{
				denyRead: [],
				allowRead: [],
				allowDomains: [],
				allowEnv: [],
			},
			{
				run: async ({ args, onLine }) => {
					const settingsPath = args[args.indexOf("--settings") + 1] ?? "";
					const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
						hooks: {
							PreToolUse: Array<{
								hooks: Array<{ command: string; args: string[] }>;
							}>;
						};
					};
					const hook = settings.hooks.PreToolUse[0]?.hooks[0];
					assert.ok(hook);
					const denied = spawnSync(hook.command, hook.args, {
						input: JSON.stringify({
							hook_event_name: "PreToolUse",
							tool_name: "Read",
							tool_input: { file_path: outsidePath },
						}),
						encoding: "utf8",
					});
					assert.equal(denied.status, 0, denied.stderr);
					const verdict = JSON.parse(denied.stdout) as {
						hookSpecificOutput: { permissionDecision: string };
					};
					assert.equal(verdict.hookSpecificOutput.permissionDecision, "deny");
					const allowed = spawnSync(hook.command, hook.args, {
						input: JSON.stringify({
							hook_event_name: "PreToolUse",
							tool_name: "Read",
							tool_input: { file_path: insidePath },
						}),
						encoding: "utf8",
					});
					assert.equal(allowed.status, 0, allowed.stderr);
					assert.equal(allowed.stdout, "");
					onLine(
						JSON.stringify({
							type: "result",
							subtype: "success",
							is_error: false,
							result: "ok",
						}),
					);
					return { code: 0, stderr: "" };
				},
			},
		);
		const reply = await runner(
			{
				prompt: "Ship the fix.",
				systemPrompt: "",
				workspace: workspaceModule.executionWorkspace({
					rootPath: workspaceDir,
				}),
				model: "claude-haiku-5-5",
				signal: new AbortController().signal,
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "ok" });
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (process.platform === "win32") {
			if (previousUserProfile === undefined) {
				delete process.env.USERPROFILE;
			} else {
				process.env.USERPROFILE = previousUserProfile;
			}
		}
	}
});

test("only the contract installs dependencies in the desktop app", () => {
	const lockfile = readFileSync(join(repo, "pnpm-lock.yaml"), "utf8");
	const pruned = desktopLockfile(lockfile);
	assert.match(lockfile, /^ {2}web:$/m);
	assert.doesNotMatch(pruned, /^ {2}web:$/m);
	assert.doesNotMatch(pruned, /^ {2}\.:$/m);
	assert.match(pruned, /^ {2}packages\/contract:$/m);
	assert.match(pruned, /^packages:$/m);
});
