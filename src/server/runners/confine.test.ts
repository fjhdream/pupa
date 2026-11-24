import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../testing.ts";
import {
	agentDomains,
	agentEnvironment,
	fileToolVerdict,
	sandboxFor,
} from "./confine.ts";

const layout = () => {
	const root = realpathSync(tempDir());
	const workspace = join(root, "work");
	const other = join(root, "other");
	mkdirSync(join(workspace, "src"), { recursive: true });
	mkdirSync(other);
	writeFileSync(join(workspace, "src", "a.ts"), "");
	writeFileSync(join(other, "secret.txt"), "");
	const allowed = (tool: string, input: unknown) =>
		fileToolVerdict({ tool, input, workspace }).allowed;
	return { root, workspace, other, allowed };
};

test("file tools act on paths inside the working directory", () => {
	const { workspace, allowed } = layout();

	for (const [tool, input] of [
		["Read", { file_path: join(workspace, "src", "a.ts") }],
		["Read", { file_path: "src/a.ts" }],
		["Write", { file_path: join(workspace, "src", "new.ts"), content: "" }],
		["Edit", { file_path: join(workspace, "deep", "er", "new.ts") }],
		["NotebookEdit", { notebook_path: join(workspace, "n.ipynb") }],
		["Glob", { pattern: "**/*.ts" }],
		["Glob", { pattern: `${workspace}/src/*.ts` }],
		["Grep", { pattern: "x" }],
		["Grep", { pattern: "x", path: "src" }],
		["Write", { file_path: join(workspace, "CLAUDE.md") }],
		["Read", { file_path: join(workspace, ".claude", "settings.json") }],
	] as const) {
		assert.equal(
			allowed(tool, input),
			true,
			`${tool} ${JSON.stringify(input)}`,
		);
	}
});

test("file tools may not reach outside the working directory", () => {
	const { workspace, other, allowed } = layout();

	for (const [tool, input] of [
		["Read", { file_path: join(other, "secret.txt") }],
		["Read", { file_path: "../other/secret.txt" }],
		["Read", { file_path: `${workspace}/src/../../other/secret.txt` }],
		["Read", { file_path: "~/.ssh/id_rsa" }],
		["Read", { file_path: "/etc/hosts" }],
		["Write", { file_path: join(other, "new.txt") }],
		["Write", { file_path: `${workspace}-sibling/x` }],
		["Glob", { pattern: "/Users/**" }],
		["Glob", { pattern: "../**" }],
		["Glob", { pattern: "*", path: other }],
		["Grep", { pattern: "x", path: ".." }],
		["Grep", { pattern: "x", path: "/" }],
	] as const) {
		assert.equal(
			allowed(tool, input),
			false,
			`${tool} ${JSON.stringify(input)}`,
		);
	}
});

test("a link that leads out of the working directory is refused, even one whose target does not exist yet", () => {
	const { workspace, other, allowed } = layout();
	symlinkSync(other, join(workspace, "linked"));
	symlinkSync(join(other, "planted.txt"), join(workspace, "dangling"));
	symlinkSync(join(workspace, "src"), join(workspace, "inner"));

	assert.equal(allowed("Read", { file_path: "linked/secret.txt" }), false);
	assert.equal(allowed("Write", { file_path: "linked/new.txt" }), false);
	assert.equal(allowed("Write", { file_path: "dangling" }), false);
	assert.equal(allowed("Glob", { pattern: "linked/*" }), false);
	assert.equal(allowed("Read", { file_path: "inner/a.ts" }), true);
});

test("the agent may not change files that run programs outside the sandbox", () => {
	const { workspace, allowed } = layout();

	for (const path of [
		".claude/settings.json",
		".Claude/settings.local.json",
		".claude/skills/x/SKILL.md",
		".mcp.json",
		".git/hooks/pre-commit",
		"packages/a/.git/config",
		".vscode/tasks.json",
		".bashrc",
		".gitmodules",
	]) {
		assert.equal(
			allowed("Write", { file_path: join(workspace, path) }),
			false,
			path,
		);
		assert.equal(allowed("Edit", { file_path: path }), false, path);
	}
});

test("a file tool call whose path cannot be read is refused, and other tools are left to the sandbox", () => {
	const { allowed } = layout();

	assert.equal(allowed("Read", {}), false);
	assert.equal(allowed("Write", { path: "a.txt" }), false);
	assert.equal(allowed("Bash", { command: "cat ~/.ssh/id_rsa" }), true);
});

test("the sandbox hides the home and data directories, reopens the working directory and tool installs, and reaches only listed domains", () => {
	const root = realpathSync(tempDir());
	const home = join(root, "home");
	const dataDir = join(root, "data");
	const workspace = join(dataDir, "workspaces", "dlv");
	mkdirSync(join(home, ".nvm"), { recursive: true });
	mkdirSync(workspace, { recursive: true });

	const sandbox = sandboxFor({
		workspaceDir: workspace,
		home,
		isolation: {
			denyRead: [dataDir],
			allowRead: [join(home, ".config", "tool")],
			allowDomains: ["registry.example.com"],
		},
	});

	assert.equal(sandbox.enabled, true);
	assert.equal(sandbox.failIfUnavailable, true);
	assert.equal(sandbox.allowUnsandboxedCommands, false);
	assert.deepEqual(sandbox.filesystem?.denyRead, [home, dataDir]);
	assert.deepEqual(sandbox.filesystem?.allowRead, [
		workspace,
		join(home, ".nvm"),
		join(home, ".config", "tool"),
	]);
	assert.deepEqual(sandbox.network?.allowedDomains, [
		...agentDomains,
		"registry.example.com",
	]);
	assert.equal(sandbox.network?.strictAllowlist, true);
});

test("the agent's environment has no proxy and no Pupa variable", () => {
	assert.deepEqual(
		agentEnvironment({
			PATH: "/usr/bin",
			HOME: "/home/a",
			https_proxy: "http://proxy",
			ALL_PROXY: "socks5://proxy",
			PUPA_MACHINE_TOKEN: "pmt_secret",
			PUPA_DATA_DIR: "/data",
		}),
		{ PATH: "/usr/bin", HOME: "/home/a" },
	);
});
