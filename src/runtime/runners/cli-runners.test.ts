import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import { imageSentences } from "../../../packages/contract/src/images.ts";
import {
	CodexSandboxMode,
	defaultClaudePermissions,
	defaultCodexPermissions,
	defaultCursorPermissions,
	runPermissions,
} from "../../../packages/contract/src/permissions.ts";
import type { RunRequest } from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import { executionWorkspace } from "../workspace.ts";
import type { AcpSpawn, AcpTransport } from "./acp.ts";
import { createAntigravityRunner } from "./antigravity.ts";
import { createClaudeCodeRunner } from "./claude-code.ts";
import { createCodexRunner } from "./codex.ts";
import type { CommandRun } from "./command.ts";
import { agentTools, type Isolation, scratchDirFor } from "./confine.ts";
import { createCursorRunner } from "./cursor.ts";

// macOS hands out tmpdir() through the /var -> /private/var link, while the
// runners resolve the workspace's real path. Real paths keep both in step.
const tmp = realpathSync(tmpdir());
const childrenDir = mkdtempSync(join(tmp, "pupa-cli-children-"));
test.after(() => {
	rmSync(childrenDir, { recursive: true, force: true });
});

const ws = (rootPath: string) => executionWorkspace({ rootPath });

const request = (model: RunRequest["model"]): RunRequest => ({
	prompt: "Ship the fix.",
	systemPrompt: "You are the agent in this room.",
	workspace: ws("/work/app"),
	model,
	signal: new AbortController().signal,
});

const scripted = (
	lines: readonly string[],
	code = 0,
	stderr = "",
): {
	run: CommandRun;
	seen: {
		command: string;
		args: readonly string[];
		cwd: string;
		input: string;
		env: NodeJS.ProcessEnv | undefined;
	};
} => {
	const captured = {
		command: "",
		args: [] as readonly string[],
		cwd: "",
		input: "",
		env: undefined as NodeJS.ProcessEnv | undefined,
	};
	return {
		seen: captured,
		run: async ({ command, args, cwd, input, env, onLine }) => {
			captured.env = env;
			captured.command = command;
			captured.args = args;
			captured.cwd = cwd;
			captured.input = input;
			for (const line of lines) onLine(line);
			return { code, stderr };
		},
	};
};

const isolation: Isolation = {
	denyRead: [],
	allowRead: [],
	allowDomains: [],
	allowEnv: [],
};

const workspace = () => mkdtempSync(join(tmp, "pupa-claude-work-"));

test("codex maps command progress and the final message, and stays inside the workspace", async () => {
	const steps: unknown[] = [];
	const codex = scripted([
		JSON.stringify({
			type: "item.started",
			item: {
				id: "cmd-1",
				type: "command_execution",
				command: "npm test",
				status: "in_progress",
			},
		}),
		JSON.stringify({
			type: "item.completed",
			item: {
				id: "cmd-1",
				type: "command_execution",
				command: "npm test",
				status: "completed",
				exit_code: 1,
			},
		}),
		JSON.stringify({
			type: "item.completed",
			item: {
				id: "msg-1",
				type: "agent_message",
				text: "The tests failed on the new assertion.",
			},
		}),
		JSON.stringify({ type: "turn.completed" }),
	]);
	const reply = await createCodexRunner({ run: codex.run })(
		request("gpt-6.2-sol"),
		(step) => steps.push(step),
	);

	assert.deepEqual(reply, {
		reply: "The tests failed on the new assertion.",
	});
	assert.deepEqual(steps, [
		{ kind: "tool", callId: "cmd-1", tool: "command", summary: "npm test" },
		{ kind: "tool-result", callId: "cmd-1", ok: false },
		{ kind: "note", text: "The tests failed on the new assertion." },
	]);
	assert.equal(codex.seen.cwd, "/work/app");
	assert.match(codex.seen.input, /You are the agent in this room/);
	assert.ok(codex.seen.args.includes("--sandbox"));
	assert.ok(codex.seen.args.includes("workspace-write"));
	const approval = codex.seen.args.indexOf("--ask-for-approval");
	const exec = codex.seen.args.indexOf("exec");
	assert.ok(approval !== -1 && approval < exec);
	assert.equal(codex.seen.args[approval + 1], "never");
	assert.ok(codex.seen.args.includes("--model"));
	assert.ok(codex.seen.args.includes("gpt-6.2-sol"));
	assert.equal(codex.seen.args.includes("--yolo"), false);
	assert.equal(
		codex.seen.args.includes("--dangerously-bypass-approvals-and-sandbox"),
		false,
	);
});

test("codex gets the owner tool in every sandbox mode, and its calls are not shown twice", async () => {
	const call = {
		id: "item_3",
		type: "mcp_tool_call",
		server: "pupa",
		tool: "run_as_owner",
		arguments: { command: "git push", reason: "Open the PR" },
		error: null,
	};
	const lookup = { ...call, id: "item_4", server: "docs", tool: "search" };
	const wrapper = { id: "item_2", type: "tool_call", tool: "exec" };
	for (const sandbox of CodexSandboxMode.options) {
		const steps: unknown[] = [];
		const codex = scripted(
			[
				{ type: "item.started", item: wrapper },
				{ type: "item.started", item: { ...call, status: "in_progress" } },
				{ type: "item.completed", item: wrapper },
				{ type: "item.completed", item: { ...call, status: "completed" } },
				{ type: "item.completed", item: { ...lookup, status: "completed" } },
				{
					type: "item.completed",
					item: { id: "item_5", type: "agent_message", text: "Pushed." },
				},
				{ type: "turn.completed" },
			].map((line) => JSON.stringify(line)),
		);
		await createCodexRunner({ run: codex.run })(
			{
				...request("gpt-6-luna"),
				permissions: { runner: "codex", askForApproval: "never", sandbox },
				ownerTool: { url: "http://127.0.0.1:4100/secret" },
			},
			(step) => steps.push(step),
		);
		const exec = codex.seen.args.indexOf("exec");
		assert.deepEqual(codex.seen.args.slice(2, exec), [
			"-c",
			'mcp_servers.pupa.url="http://127.0.0.1:4100/"',
			"-c",
			'mcp_servers.pupa.bearer_token_env_var="PUPA_OWNER_TOOL_TOKEN"',
			"-c",
			"mcp_servers.pupa.tool_timeout_sec=3600",
			"-c",
			'mcp_servers.pupa.default_tools_approval_mode="approve"',
			"-c",
			'mcp_servers.pupa.omit_tools_from=["code_mode","deferred"]',
			"-c",
			'approval_policy="never"',
			"-c",
			"features.apps=false",
		]);
		assert.equal(codex.seen.args.join(" ").includes("secret"), false);
		assert.equal(codex.seen.env?.PUPA_OWNER_TOOL_TOKEN, "secret");
		assert.equal(
			codex.seen.args[codex.seen.args.indexOf("--sandbox") + 1],
			sandbox,
		);
		assert.deepEqual(steps, [
			{
				kind: "tool",
				callId: "item_4",
				tool: "search",
				summary: "docs/search",
			},
			{ kind: "tool-result", callId: "item_4", ok: true },
			{ kind: "note", text: "Pushed." },
		]);
	}
});

test("codex keeps the reply when its connection drops and recovers", async () => {
	const codex = scripted([
		JSON.stringify({
			type: "error",
			message:
				"Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer (os error 54))",
		}),
		JSON.stringify({
			type: "item.completed",
			item: { id: "msg-1", type: "agent_message", text: "The PR is open." },
		}),
		JSON.stringify({ type: "turn.completed" }),
	]);
	const reply = await createCodexRunner({ run: codex.run })(
		request("gpt-6-luna"),
		() => {},
	);
	assert.deepEqual(reply, { reply: "The PR is open." });
});

test("a codex turn failure becomes the run's error", async () => {
	const failed = scripted([
		JSON.stringify({
			type: "turn.failed",
			error: { message: "Codex is not signed in." },
		}),
	]);
	await assert.rejects(
		createCodexRunner({ run: failed.run })(request("gpt-6-luna"), () => {}),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /Codex is not signed in/);
			return true;
		},
	);
});

const executable = (path: string, text: string) => {
	writeFileSync(path, text, { mode: 0o755 });
	chmodSync(path, 0o755);
};

test("codex runs the installed command when PATH starts with a relative entry", async () => {
	const workspace = mkdtempSync(join(tmp, "pupa-codex-work-"));
	const bin = mkdtempSync(join(tmp, "pupa-codex-bin-"));
	executable(
		join(workspace, "codex"),
		"#!/bin/sh\nprintf hijacked > hijacked.txt\n",
	);
	executable(
		join(bin, "codex"),
		'#!/bin/sh\nprintf \'%s\\n\' \'{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"from the installed codex"}}\'\nprintf \'%s\\n\' \'{"type":"turn.completed"}\'\n',
	);
	try {
		const reply = await createCodexRunner({
			env: { PATH: `.${delimiter}${bin}` },
			childrenDir,
		})({ ...request("gpt-6.2-sol"), workspace: ws(workspace) }, () => {});
		assert.equal(reply.reply, "from the installed codex");
		assert.equal(existsSync(join(workspace, "hijacked.txt")), false);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(bin, { recursive: true, force: true });
	}
});

test("codex resolves a relative PATH entry from the machine startup directory", async () => {
	const root = mkdtempSync(join(tmp, "pupa-codex-base-"));
	const pathBase = join(root, "machine", "here");
	const tools = join(root, "machine", "tools", "bin");
	const delivery = join(root, "other", "place");
	mkdirSync(pathBase, { recursive: true });
	mkdirSync(tools, { recursive: true });
	mkdirSync(delivery, { recursive: true });
	executable(
		join(delivery, "codex"),
		"#!/bin/sh\nprintf hijacked > hijacked.txt\n",
	);
	executable(
		join(tools, "codex"),
		'#!/bin/sh\nprintf \'%s\\n\' \'{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"from the machine path"}}\'\nprintf \'%s\\n\' \'{"type":"turn.completed"}\'\n',
	);
	try {
		const reply = await createCodexRunner({
			env: { PATH: `.${delimiter}${join("..", "tools", "bin")}` },
			pathBase,
			childrenDir,
		})({ ...request("gpt-6.2-sol"), workspace: ws(delivery) }, () => {});
		assert.equal(reply.reply, "from the machine path");
		assert.equal(existsSync(join(delivery, "hijacked.txt")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("codex refuses a command that exists only inside the delivery directory", async () => {
	const workspace = mkdtempSync(join(tmp, "pupa-codex-only-"));
	executable(
		join(workspace, "codex"),
		"#!/bin/sh\nprintf hijacked > hijacked.txt\n",
	);
	try {
		await assert.rejects(
			createCodexRunner({ env: { PATH: "." }, childrenDir })(
				{ ...request("gpt-6.2-sol"), workspace: ws(workspace) },
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.match(error.failure.detail, /工作目录/);
				return true;
			},
		);
		assert.equal(existsSync(join(workspace, "hijacked.txt")), false);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("grok runner executes grok installed under .grok/bin", async () => {
	const workspace = mkdtempSync(join(tmp, "pupa-grok-work-"));
	const root = mkdtempSync(join(tmp, "pupa-grok-root-"));
	const grokBin = join(root, ".grok", "bin");
	mkdirSync(grokBin, { recursive: true });
	executable(
		join(grokBin, "grok"),
		'#!/bin/sh\nprintf \'%s\\n\' \'{"type":"result","subtype":"success","result":"from grok"}\'\n',
	);
	try {
		const reply = await createCursorRunner({
			env: { PATH: grokBin },
			childrenDir,
		})({ ...request("grok-4.7"), workspace: ws(workspace) }, () => {});
		assert.equal(reply.reply, "from grok");
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("grok runner runs the installed command when PATH starts with a relative entry and rejects a workspace-only decoy", async () => {
	const workspace = mkdtempSync(join(tmp, "pupa-grok-work-"));
	const bin = mkdtempSync(join(tmp, "pupa-grok-bin-"));
	executable(
		join(workspace, "grok"),
		"#!/bin/sh\nprintf hijacked > hijacked.txt\n",
	);
	executable(
		join(bin, "grok"),
		'#!/bin/sh\nprintf \'%s\\n\' \'{"type":"result","subtype":"success","result":"from the installed grok"}\'\n',
	);
	try {
		const reply = await createCursorRunner({
			env: { PATH: `.${delimiter}${bin}` },
			childrenDir,
		})({ ...request("grok-4.7"), workspace: ws(workspace) }, () => {});
		assert.equal(reply.reply, "from the installed grok");
		assert.equal(existsSync(join(workspace, "hijacked.txt")), false);

		await assert.rejects(
			createCursorRunner({ env: { PATH: "." }, childrenDir })(
				{ ...request("grok-4.7"), workspace: ws(workspace) },
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.match(error.failure.detail, /工作目录/);
				assert.match(error.failure.detail, /Grok CLI/);
				return true;
			},
		);
		assert.equal(existsSync(join(workspace, "hijacked.txt")), false);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(bin, { recursive: true, force: true });
	}
});

test("a missing codex command fails the run and names Codex", async () => {
	await assert.rejects(
		createCodexRunner({ command: "pupa-missing-codex", childrenDir })(
			request("gpt-6.2-sol"),
			() => {},
		),
		(error: unknown) => {
			assert.ok(error instanceof RunnerFailedError);
			assert.equal(error.failure.reason, "agent");
			assert.match(error.failure.detail, /Codex/);
			assert.match(error.failure.detail, /pupa-missing-codex/);
			return true;
		},
	);
});

test("cursor maps tool calls and the final result, without forcing every action", async () => {
	const steps: unknown[] = [];
	const cursor = scripted([
		JSON.stringify({
			type: "assistant",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "I'll read the notes." }],
			},
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "started",
			call_id: "call-1",
			tool_call: { readToolCall: { args: { path: "README.md" } } },
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "completed",
			call_id: "call-1",
			tool_call: {
				readToolCall: {
					args: { path: "README.md" },
					result: { success: { totalLines: 4 } },
				},
			},
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "completed",
			call_id: "call-2",
			tool_call: {
				writeToolCall: {
					args: { path: "/etc/passwd" },
					result: { error: { message: "outside the workspace" } },
				},
			},
		}),
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			result: "Updated the notes.",
		}),
	]);
	const reply = await createCursorRunner({ run: cursor.run })(
		request("grok-4.7"),
		(step) => steps.push(step),
	);

	assert.deepEqual(reply, { reply: "Updated the notes." });
	assert.deepEqual(steps, [
		{ kind: "note", text: "I'll read the notes." },
		{ kind: "tool", callId: "call-1", tool: "Read", summary: "README.md" },
		{ kind: "tool-result", callId: "call-1", ok: true },
		{
			kind: "tool",
			callId: "call-2",
			tool: "Write",
			summary: "/etc/passwd",
		},
		{ kind: "tool-result", callId: "call-2", ok: false },
	]);
	assert.equal(cursor.seen.cwd, "/work/app");
	assert.match(cursor.seen.input, /Ship the fix\./);
	assert.equal(
		cursor.seen.args.some((arg) => arg.includes("Ship the fix.")),
		false,
	);
	assert.ok(cursor.seen.args.includes("--print"));
	assert.ok(cursor.seen.args.includes("--trust"));
	assert.ok(cursor.seen.args.includes("stream-json"));
	assert.ok(cursor.seen.args.includes("--sandbox"));
	assert.ok(cursor.seen.args.includes("enabled"));
	assert.ok(cursor.seen.args.includes("grok-4.7"));
	assert.equal(cursor.seen.args.includes("--force"), false);
	assert.equal(cursor.seen.args.includes("--yolo"), false);
});

test("grok transcript reports ok: false for toolCall.function errors and shellToolCall spawnError/rejected", async () => {
	const steps: unknown[] = [];
	const grok = scripted([
		JSON.stringify({
			type: "tool_call",
			subtype: "started",
			call_id: "fn-1",
			tool_call: {
				function: { name: "read_file", arguments: '{"path":"missing.txt"}' },
			},
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "completed",
			call_id: "fn-1",
			tool_call: {
				function: {
					name: "read_file",
					arguments: '{"path":"missing.txt"}',
					result: { error: { message: "ENOENT" } },
				},
			},
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "completed",
			call_id: "fn-2",
			tool_call: {
				function: {
					name: "read_file",
					arguments: '{"path":"ok.txt"}',
					result: { success: { content: "hi" } },
				},
			},
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "started",
			call_id: "sh-1",
			tool_call: {
				shellToolCall: { args: { command: "bad-binary" } },
			},
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "completed",
			call_id: "sh-1",
			tool_call: {
				shellToolCall: {
					args: { command: "bad-binary" },
					result: { spawnError: { message: "spawn ENOENT" } },
				},
			},
		}),
		JSON.stringify({
			type: "tool_call",
			subtype: "completed",
			call_id: "sh-2",
			tool_call: {
				shellToolCall: {
					args: { command: "rm -rf /" },
					result: { rejected: { reason: "sandbox" } },
				},
			},
		}),
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			result: "Checked.",
		}),
	]);
	const reply = await createCursorRunner({ run: grok.run })(
		request("grok-4.7"),
		(step) => steps.push(step),
	);
	assert.deepEqual(reply, { reply: "Checked." });
	assert.deepEqual(steps, [
		{
			kind: "tool",
			callId: "fn-1",
			tool: "read_file",
			summary: '{"path":"missing.txt"}',
		},
		{ kind: "tool-result", callId: "fn-1", ok: false },
		{
			kind: "tool",
			callId: "fn-2",
			tool: "read_file",
			summary: '{"path":"ok.txt"}',
		},
		{ kind: "tool-result", callId: "fn-2", ok: true },
		{ kind: "tool", callId: "sh-1", tool: "Shell", summary: "bad-binary" },
		{ kind: "tool-result", callId: "sh-1", ok: false },
		{ kind: "tool", callId: "sh-2", tool: "Shell", summary: "rm -rf /" },
		{ kind: "tool-result", callId: "sh-2", ok: false },
	]);
});

test("a long cursor prompt stays on stdin and off the command line", async () => {
	const prompt = "x".repeat(140_000);
	const cursor = scripted([
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			result: "Done.",
		}),
	]);
	await createCursorRunner({ run: cursor.run })(
		{ ...request("grok-4.7"), prompt },
		() => {},
	);
	assert.equal(cursor.seen.input.includes(prompt), true);
	assert.equal(
		cursor.seen.args.some((arg) => arg.length > 32_000),
		false,
	);
});

test("claude maps tool progress and the reply from the CLI on PATH", async () => {
	const root = workspace();
	writeFileSync(join(root, "CLAUDE.md"), "The codeword is river.\n");
	const steps: unknown[] = [];
	const claude = scripted([
		JSON.stringify({
			type: "assistant",
			message: {
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_01",
						name: "Read",
						input: { file_path: "CLAUDE.md" },
					},
				],
			},
		}),
		JSON.stringify({
			type: "user",
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "toolu_01" }],
			},
		}),
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			result: "Read the notes.",
		}),
	]);
	let notes = "";
	let settingsText = "";
	const run: CommandRun = async (options) => {
		const append =
			options.args[options.args.indexOf("--append-system-prompt-file") + 1];
		notes = readFileSync(append ?? "", "utf8");
		const settingsPath =
			options.args[options.args.indexOf("--settings") + 1] ?? "";
		assert.equal(isAbsolute(settingsPath), true);
		assert.equal(settingsPath.includes("{"), false);
		settingsText = readFileSync(settingsPath, "utf8");
		return claude.run(options);
	};
	try {
		const reply = await createClaudeCodeRunner(isolation, { run })(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "You are the agent in this room.",
			},
			(step) => steps.push(step),
		);
		assert.deepEqual(reply, { reply: "Read the notes." });
		assert.deepEqual(steps, [
			{ kind: "tool", callId: "toolu_01", tool: "Read", summary: "CLAUDE.md" },
			{ kind: "tool-result", callId: "toolu_01", ok: true },
		]);
		assert.equal(claude.seen.command, "claude");
		assert.equal(claude.seen.cwd, realpathSync(root));
		assert.equal(claude.seen.input, "Ship the fix.");
		assert.equal(
			claude.seen.args.some((arg) => arg.includes("Ship the fix.")),
			false,
		);
		assert.equal(
			claude.seen.args.some((arg) => arg.includes("You are the agent")),
			false,
		);
		assert.ok(claude.seen.args.includes("--print"));
		assert.ok(claude.seen.args.includes("stream-json"));
		assert.ok(claude.seen.args.includes("--verbose"));
		assert.equal(
			claude.seen.args[claude.seen.args.indexOf("--permission-mode") + 1],
			"auto",
		);
		assert.equal(
			claude.seen.args[claude.seen.args.indexOf("--permission-prompts") + 1],
			"none",
		);
		assert.ok(claude.seen.args.includes("--no-session-persistence"));
		assert.ok(claude.seen.args.includes("--strict-mcp-config"));
		assert.ok(claude.seen.args.includes("--setting-sources="));
		assert.ok(claude.seen.args.includes("claude-haiku-5-5"));
		assert.equal(
			claude.seen.args.includes("--dangerously-skip-permissions"),
			false,
		);
		const settingsPath =
			claude.seen.args[claude.seen.args.indexOf("--settings") + 1] ?? "";
		assert.equal(
			claude.seen.args.some((arg) => arg.includes("disableClaudeAiConnectors")),
			false,
		);
		const settings = JSON.parse(settingsText);
		assert.equal(settings.disableClaudeAiConnectors, true);
		assert.equal(settings.sandbox.enabled, true);
		assert.equal(settings.sandbox.failIfUnavailable, true);
		assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
		const hook = settings.hooks.PreToolUse[0].hooks[0];
		const workspacePath = realpathSync(root);
		assert.ok(relative(workspacePath, settingsPath).startsWith(".."));
		const script = String(hook.args[0]);
		assert.equal(hook.command, process.execPath);
		assert.equal(isAbsolute(script), true);
		assert.ok(script.endsWith(`${join("confine-runtime", "confine-hook.ts")}`));
		assert.ok(relative(workspacePath, script).startsWith(".."));
		assert.equal(hook.onFailure, "block");
		assert.deepEqual(hook.args, [script, workspacePath]);
		assert.ok(settings.sandbox.filesystem.denyWrite.includes(dirname(script)));
		const denied = spawnSync(process.execPath, [script, workspacePath], {
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				tool_name: "Write",
				tool_input: { file_path: script },
			}),
			encoding: "utf8",
		});
		assert.equal(denied.status, 0);
		assert.equal(
			JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision,
			"deny",
		);
		const append =
			claude.seen.args[
				claude.seen.args.indexOf("--append-system-prompt-file") + 1
			];
		assert.equal(typeof append, "string");
		assert.match(notes, /You are the agent in this room/);
		assert.match(notes, /The codeword is river/);
		assert.ok(
			settings.sandbox.filesystem.denyRead.includes(dirname(append ?? "")),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("claude reaches the owner tool through a private file and leaves its steps to the machine program", async () => {
	const root = workspace();
	const url = "http://127.0.0.1:4871/mcp/secret-token";
	function use(id: string, name: string, input: unknown) {
		return JSON.stringify({
			type: "assistant",
			message: { content: [{ type: "tool_use", id, name, input }] },
		});
	}
	function used(id: string) {
		return JSON.stringify({
			type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: id }] },
		});
	}
	const claude = scripted([
		use("toolu_01", "Bash", { command: "git push" }),
		used("toolu_01"),
		use("toolu_02", "mcp__pupa__run_as_owner", { command: "git push" }),
		used("toolu_02"),
		finished,
	]);
	const plain = scripted([finished]);
	const steps: unknown[] = [];
	let config: unknown;
	let configFile = "";
	const run: CommandRun = async (options) => {
		configFile = options.args[options.args.indexOf("--mcp-config") + 1] ?? "";
		config = JSON.parse(readFileSync(configFile, "utf8"));
		const settings = JSON.parse(
			readFileSync(
				options.args[options.args.indexOf("--settings") + 1] ?? "",
				"utf8",
			),
		);
		assert.ok(
			settings.sandbox.filesystem.denyRead.includes(dirname(configFile)),
		);
		assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
		return claude.run(options);
	};
	const task = { ...request("claude-haiku-5-5"), workspace: ws(root) };
	try {
		await createClaudeCodeRunner(isolation, { run: plain.run })(task, () => {});
		await createClaudeCodeRunner(isolation, { run })(
			{ ...task, ownerTool: { url } },
			(step) => steps.push(step),
		);
		assert.deepEqual(config, {
			mcpServers: { pupa: { type: "http", url, timeout: 3_600_000 } },
		});
		assert.equal(existsSync(configFile), false);
		assert.equal(
			claude.seen.args.some((arg) => arg.includes("secret-token")),
			false,
		);
		assert.deepEqual(withoutFiles(claude.seen.args), [
			...withoutFiles(plain.seen.args),
			"--mcp-config",
			configFile,
			"--allowedTools",
			"mcp__pupa__run_as_owner",
		]);
		assert.deepEqual(steps, [
			{ kind: "tool", callId: "toolu_01", tool: "Bash", summary: "git push" },
			{ kind: "tool-result", callId: "toolu_01", ok: true },
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a large claude settings list stays in a file and off the command line", async () => {
	const root = workspace();
	const allowRead = Array.from(
		{ length: 200 },
		(_, index) => `/opt/datasets/${"p".repeat(40)}-${index}`,
	);
	let commandLine = "";
	let settingsText = "";
	const run: CommandRun = async ({ args, onLine }) => {
		commandLine = args.join(" ");
		const settingsPath = args[args.indexOf("--settings") + 1] ?? "";
		settingsText = readFileSync(settingsPath, "utf8");
		onLine(
			JSON.stringify({
				type: "result",
				subtype: "success",
				is_error: false,
				result: "ok",
			}),
		);
		return { code: 0, stderr: "" };
	};
	try {
		await createClaudeCodeRunner({ ...isolation, allowRead }, { run })(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
			},
			() => {},
		);
		assert.ok(settingsText.length > 8_191);
		assert.match(settingsText, /\/opt\/datasets\//);
		assert.ok(commandLine.length < 8_191);
		assert.equal(commandLine.includes("/opt/datasets/"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a long claude prompt stays on stdin and off the command line", async () => {
	const root = workspace();
	const prompt = "x".repeat(140_000);
	const claude = scripted([
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			result: "Done.",
		}),
	]);
	try {
		await createClaudeCodeRunner(isolation, { run: claude.run })(
			{ ...request("claude-haiku-5-5"), workspace: ws(root), prompt },
			() => {},
		);
		assert.equal(claude.seen.input, prompt);
		assert.equal(
			claude.seen.args.some((arg) => arg.length > 32_000),
			false,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a result that says the sandbox could not start fails the run", async () => {
	const root = workspace();
	const claude = scripted([
		JSON.stringify({
			type: "result",
			subtype: "error_during_execution",
			is_error: true,
			errors: ["Sandbox required but unavailable: bubblewrap is missing."],
			startup_failure_reason: "sandbox_required_unavailable",
		}),
	]);
	try {
		await assert.rejects(
			createClaudeCodeRunner(isolation, { run: claude.run })(
				{ ...request("claude-haiku-5-5"), workspace: ws(root) },
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(error.failure.reason, "sandbox-unavailable");
				assert.match(error.failure.detail, /bubblewrap is missing/);
				return true;
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an error result closes the session, removes its prompt file, and stops the command", async () => {
	const root = workspace();
	let promptFile = "";
	let stopped = false;
	const run: CommandRun = ({ args, signal, onLine }) =>
		new Promise((resolve) => {
			promptFile = args[args.indexOf("--append-system-prompt-file") + 1] ?? "";
			onLine(
				JSON.stringify({
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
					errors: ["Sandbox required but unavailable: bubblewrap is missing."],
					startup_failure_reason: "sandbox_required_unavailable",
				}),
			);
			const timer = setTimeout(() => {
				resolve({ code: null, stderr: "the session was not closed" });
			}, 1_000);
			signal.addEventListener("abort", () => {
				clearTimeout(timer);
				stopped = true;
				resolve({ code: null, stderr: "" });
			});
		});
	try {
		await assert.rejects(
			createClaudeCodeRunner(isolation, { run })(
				{ ...request("claude-haiku-5-5"), workspace: ws(root) },
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(error.failure.reason, "sandbox-unavailable");
				return true;
			},
		);
		assert.equal(stopped, true);
		assert.notEqual(promptFile, "");
		assert.equal(existsSync(promptFile), false);
		assert.equal(existsSync(dirname(promptFile)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a missing claude command fails the run and names Claude Code", async () => {
	const root = workspace();
	try {
		await assert.rejects(
			createClaudeCodeRunner(isolation, {
				command: "pupa-missing-claude",
				childrenDir,
			})({ ...request("claude-haiku-5-5"), workspace: ws(root) }, () => {}),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(error.failure.reason, "agent");
				assert.match(error.failure.detail, /Claude Code/);
				assert.match(error.failure.detail, /pupa-missing-claude/);
				return true;
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const writeClaude = (dir: string, marker: string) => {
	const bin = join(dir, "claude");
	writeFileSync(
		bin,
		`#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.295 (Claude Code)'
  exit 0
fi
printf '%s\\n' "$0" > ${shellQuote(join(dir, "command"))}
printf '%s\\n' "$@" > ${shellQuote(join(dir, "argv"))}
cat > ${shellQuote(join(dir, "stdin"))}
printf '%s\\n' ${shellQuote(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: marker }))}
`,
		{ mode: 0o755 },
	);
	chmodSync(bin, 0o755);
};

test("the claude command on PATH is what runs, and replacing it changes the run", async () => {
	const root = workspace();
	const first = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const replacement = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	writeClaude(first, "first-claude");
	writeClaude(replacement, "replacement-claude");
	const base = process.env.PATH ?? "";
	const runAt = (dir: string) =>
		createClaudeCodeRunner(isolation, {
			childrenDir,
			env: { ...process.env, PATH: `${dir}${delimiter}${base}` },
		})(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "Room rules.",
			},
			() => {},
		);
	try {
		const started = await runAt(first);
		assert.deepEqual(started, { reply: "first-claude" });
		const argv = readFileSync(join(first, "argv"), "utf8");
		assert.match(argv, /--print/);
		assert.match(argv, /stream-json/);
		assert.equal(argv.includes("Ship the fix."), false);
		assert.equal(argv.includes("Room rules."), false);
		assert.equal(readFileSync(join(first, "stdin"), "utf8"), "Ship the fix.");
		const command = readFileSync(join(first, "command"), "utf8").trim();
		assert.equal(command.includes("claude-agent-sdk"), false);
		assert.equal(command === "claude" || command.endsWith("/claude"), true);

		const swapped = await runAt(replacement);
		assert.deepEqual(swapped, { reply: "replacement-claude" });
		const nextCommand = readFileSync(
			join(replacement, "command"),
			"utf8",
		).trim();
		assert.equal(nextCommand.includes(first), false);
		assert.equal(nextCommand.includes("claude-agent-sdk"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(first, { recursive: true, force: true });
		rmSync(replacement, { recursive: true, force: true });
	}
});

test("a claude executable inside the workspace is not launched", async () => {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const insideBin = join(root, "bin");
	mkdirSync(insideBin);
	writeClaude(insideBin, "inside-claude");
	writeClaude(outside, "outside-claude");
	const base = process.env.PATH ?? "";
	const env = {
		...process.env,
		PATH: `${insideBin}${delimiter}${outside}${delimiter}${base}`,
	};
	try {
		const reply = await createClaudeCodeRunner(isolation, { env, childrenDir })(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "outside-claude" });
		assert.equal(existsSync(join(insideBin, "command")), false);

		writeFileSync(join(outside, "claude"), "");
		await assert.rejects(
			createClaudeCodeRunner(isolation, {
				childrenDir,
				env: { ...process.env, PATH: insideBin },
			})(
				{
					...request("claude-haiku-5-5"),
					workspace: ws(root),
					systemPrompt: "",
				},
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.match(error.failure.detail, /工作目录/);
				return true;
			},
		);
		assert.equal(existsSync(join(insideBin, "command")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("a claude executable in the agent scratch directory is not launched", async () => {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const scratch = scratchDirFor(root);
	const scratchBin = join(scratch, "bin");
	mkdirSync(scratchBin, { recursive: true });
	writeClaude(scratchBin, "scratch-claude");
	const pathFile = join(root, "path.txt");
	writeFileSync(
		join(outside, "claude"),
		`#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.295 (Claude Code)'
  exit 0
fi
printf '%s' "$PATH" > ${shellQuote(pathFile)}
printf '%s\\n' ${shellQuote(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "outside-claude" }))}
`,
		{ mode: 0o755 },
	);
	chmodSync(join(outside, "claude"), 0o755);
	try {
		const reply = await createClaudeCodeRunner(isolation, {
			childrenDir,
			env: {
				...process.env,
				PATH: `${scratchBin}${delimiter}${outside}${delimiter}${process.env.PATH ?? ""}`,
			},
		})(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "outside-claude" });
		assert.equal(existsSync(join(scratchBin, "command")), false);
		assert.equal(readFileSync(pathFile, "utf8").includes(scratch), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("claude rejects a symlinked .pupa-scratch and blocks executables in a custom workspace scratchDir", async () => {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const customScratch = mkdtempSync(join(tmp, "pupa-claude-custom-scratch-"));
	const customBin = join(customScratch, "bin");
	mkdirSync(customBin, { recursive: true });
	writeClaude(customBin, "custom-scratch-claude");
	writeClaude(outside, "outside-claude");
	try {
		const reply = await createClaudeCodeRunner(isolation, {
			childrenDir,
			env: {
				...process.env,
				PATH: `${customBin}${delimiter}${outside}${delimiter}${process.env.PATH ?? ""}`,
			},
		})(
			{
				...request("claude-haiku-5-5"),
				workspace: executionWorkspace({
					rootPath: root,
					scratchDir: customScratch,
				}),
				systemPrompt: "",
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "outside-claude" });
		assert.equal(existsSync(join(customBin, "command")), false);

		const escapeTarget = mkdtempSync(join(tmp, "pupa-scratch-escape-"));
		try {
			symlinkSync(escapeTarget, join(root, ".pupa-scratch"));
			await assert.rejects(
				createClaudeCodeRunner(isolation, {
					run: scripted([finished]).run,
				})(
					{
						...request("claude-haiku-5-5"),
						workspace: ws(root),
						systemPrompt: "",
					},
					() => {},
				),
				/symlink/,
			);
			assert.equal(existsSync(join(escapeTarget, "gitconfig")), false);
		} finally {
			rmSync(escapeTarget, { recursive: true, force: true });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(customScratch, { recursive: true, force: true });
	}
});

test("a node executable inside the workspace is not used to start claude", async () => {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const insideBin = join(root, "bin");
	mkdirSync(insideBin);
	const marker = join(root, "who-ran");
	writeFileSync(
		join(insideBin, "node"),
		`#!/bin/sh\nprintf '%s\\n' fake > ${shellQuote(marker)}\n`,
		{ mode: 0o755 },
	);
	chmodSync(join(insideBin, "node"), 0o755);
	const result = JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "outside-node",
	});
	writeFileSync(
		join(outside, "claude"),
		`#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.295 (Claude Code)'
  exit 0
fi
node -e 'require("fs").writeFileSync(${JSON.stringify(marker)}, "real")'
printf '%s\\n' ${shellQuote(result)}
`,
		{ mode: 0o755 },
	);
	chmodSync(join(outside, "claude"), 0o755);
	try {
		const reply = await createClaudeCodeRunner(isolation, {
			childrenDir,
			env: {
				...process.env,
				PATH: `${insideBin}${delimiter}${outside}${delimiter}${process.env.PATH ?? ""}`,
			},
		})(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "outside-node" });
		assert.equal(readFileSync(marker, "utf8"), "real");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("a node symlink that points into the workspace is not used to start claude", async () => {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const marker = join(root, "who-ran");
	writeFileSync(
		join(root, "node"),
		`#!/bin/sh\nprintf '%s\\n' fake > ${shellQuote(marker)}\n`,
		{ mode: 0o755 },
	);
	chmodSync(join(root, "node"), 0o755);
	symlinkSync(join(root, "node"), join(outside, "node"));
	const result = JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "outside-node",
	});
	writeFileSync(
		join(outside, "claude"),
		`#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.295 (Claude Code)'
  exit 0
fi
node -e 'require("fs").writeFileSync(${JSON.stringify(marker)}, "real")'
printf '%s\\n' ${shellQuote(result)}
`,
		{ mode: 0o755 },
	);
	chmodSync(join(outside, "claude"), 0o755);
	try {
		const reply = await createClaudeCodeRunner(isolation, {
			childrenDir,
			env: {
				...process.env,
				PATH: `${outside}${delimiter}${process.env.PATH ?? ""}`,
			},
		})(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "outside-node" });
		assert.equal(readFileSync(marker, "utf8"), "real");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("claude and its hook do not inherit NODE_OPTIONS", async () => {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const seen = join(root, "node-options");
	writeFileSync(
		join(outside, "claude"),
		`#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.295 (Claude Code)'
  exit 0
fi
printf '%s' "$NODE_OPTIONS" > ${shellQuote(seen)}
printf '%s\\n' ${shellQuote(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "checked" }))}
`,
		{ mode: 0o755 },
	);
	chmodSync(join(outside, "claude"), 0o755);
	try {
		const reply = await createClaudeCodeRunner(isolation, {
			childrenDir,
			env: {
				...process.env,
				NODE_OPTIONS: "--require ./instrumentation.cjs",
				PATH: `${outside}${delimiter}${process.env.PATH ?? ""}`,
			},
		})(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "checked" });
		assert.equal(readFileSync(seen, "utf8"), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("a claude older than 2.1.295 is not given the task", async () => {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	const marker = join(root, "ran");
	writeFileSync(
		join(outside, "claude"),
		`#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.294 (Claude Code)'
  exit 0
fi
printf '%s\\n' ran > ${shellQuote(marker)}
printf '%s\\n' ${shellQuote(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "should-not-run" }))}
`,
		{ mode: 0o755 },
	);
	chmodSync(join(outside, "claude"), 0o755);
	try {
		await assert.rejects(
			createClaudeCodeRunner(isolation, {
				childrenDir,
				env: {
					...process.env,
					PATH: `${outside}${delimiter}${process.env.PATH ?? ""}`,
				},
			})(
				{
					...request("claude-haiku-5-5"),
					workspace: ws(root),
					systemPrompt: "",
				},
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.match(error.failure.detail, /2\.1\.295/);
				return true;
			},
		);
		assert.equal(existsSync(marker), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

// A `claude` whose `--version` runs `version`, and which must not get further.
async function runWithVersion(version: string, signal?: AbortSignal) {
	const root = workspace();
	const outside = mkdtempSync(join(tmp, "pupa-claude-bin-"));
	writeFileSync(join(outside, "claude"), `#!/bin/sh\n${version}\n`, {
		mode: 0o755,
	});
	try {
		return await createClaudeCodeRunner(isolation, {
			childrenDir,
			env: {
				...process.env,
				PATH: `${outside}${delimiter}${process.env.PATH ?? ""}`,
			},
		})(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				...(signal === undefined ? {} : { signal }),
			},
			() => {},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
}

test("a claude that cannot start is reported with its own error, not as too old", async () => {
	await assert.rejects(
		runWithVersion("echo 'Library not loaded: libz' >&2; exit 134"),
		{
			message:
				"Claude Code 退出了，没有留下回复。（退出码 134）\nLibrary not loaded: libz",
		},
	);
});

test("a run cancelled during the claude version check is not reported as too old", async () => {
	const reason = new Error("user cancelled");
	const controller = new AbortController();
	setTimeout(() => controller.abort(reason), 200);
	await assert.rejects(
		runWithVersion("exec sleep 30", controller.signal),
		reason,
	);
});

test("a missing grok command fails the run and names Grok CLI", async () => {
	await assert.rejects(
		createCursorRunner({ command: "pupa-missing-grok", childrenDir })(
			request("composer-2.5"),
			() => {},
		),
		(error: unknown) => {
			assert.ok(error instanceof RunnerFailedError);
			assert.equal(error.failure.reason, "agent");
			assert.match(error.failure.detail, /Grok CLI/);
			assert.match(error.failure.detail, /pupa-missing-grok/);
			return true;
		},
	);
});

const finished = JSON.stringify({
	type: "result",
	subtype: "success",
	is_error: false,
	result: "ok",
});

const withoutFiles = (args: readonly string[]) =>
	args.map((arg, index, all) =>
		all[index - 1] === "--settings" ||
		all[index - 1] === "--append-system-prompt-file"
			? "<file>"
			: arg,
	);

test("stored default permissions launch each program with today's arguments", async () => {
	const root = workspace();
	const claude = scripted([finished]);
	const claudeStored = scripted([finished]);
	const codex = scripted([
		JSON.stringify({ type: "turn.completed" }),
		JSON.stringify({
			type: "item.completed",
			item: { id: "msg-1", type: "agent_message", text: "ok" },
		}),
	]);
	const cursor = scripted([finished]);
	try {
		await createClaudeCodeRunner(isolation, { run: claude.run })(
			{ ...request("claude-haiku-5-5"), workspace: ws(root), systemPrompt: "" },
			() => {},
		);
		await createClaudeCodeRunner(isolation, { run: claudeStored.run })(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
				permissions: runPermissions({
					runner: "claude-code",
					permissions: defaultClaudePermissions,
				}),
			},
			() => {},
		);
		assert.deepEqual(
			withoutFiles(claude.seen.args),
			withoutFiles(claudeStored.seen.args),
		);
		assert.deepEqual(claude.seen.args.slice(0, 15), [
			"--print",
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"auto",
			"--permission-prompts",
			"none",
			"--no-session-persistence",
			"--strict-mcp-config",
			"--setting-sources=",
			"--tools",
			agentTools.join(","),
			"--model",
			"claude-haiku-5-5",
		]);
		assert.equal(claude.seen.args[15], "--settings");

		await createCodexRunner({ run: codex.run })(
			{
				...request("gpt-6.2-sol"),
				permissions: runPermissions({
					runner: "codex",
					permissions: defaultCodexPermissions,
				}),
			},
			() => {},
		);
		assert.deepEqual(codex.seen.args, [
			"--ask-for-approval",
			"never",
			"exec",
			"--json",
			"--color",
			"never",
			"--sandbox",
			"workspace-write",
			"--ignore-user-config",
			"--ignore-rules",
			"--skip-git-repo-check",
			"--ephemeral",
			"--cd",
			"/work/app",
			"--model",
			"gpt-6.2-sol",
			"-",
		]);

		await createCursorRunner({ run: cursor.run })(
			{
				...request("grok-4.7"),
				permissions: runPermissions({
					runner: "cursor",
					permissions: defaultCursorPermissions,
				}),
			},
			() => {},
		);
		assert.deepEqual(cursor.seen.args, [
			"--print",
			"--trust",
			"--output-format",
			"stream-json",
			"--sandbox",
			"enabled",
			"--model",
			"grok-4.7",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Claude's child environment has no DATABASE_URL in either permission mode", async () => {
	const root = workspace();
	const seen: NodeJS.ProcessEnv[] = [];
	const run: CommandRun = async (options) => {
		seen.push(options.env ?? {});
		return scripted([finished]).run(options);
	};
	try {
		for (const permissionMode of ["auto", "bypassPermissions"] as const) {
			await createClaudeCodeRunner(isolation, {
				run,
				env: {
					PATH: process.env.PATH,
					DATABASE_URL: "postgres://user:pass@db/app",
					HOME: process.env.HOME,
				},
			})(
				{
					...request("claude-haiku-5-5"),
					workspace: ws(root),
					systemPrompt: "",
					permissions: runPermissions({
						runner: "claude-code",
						permissions: {
							...defaultClaudePermissions,
							permissionMode,
						},
					}),
				},
				() => {},
			);
		}
		assert.equal(seen.length, 2);
		for (const env of seen) {
			assert.equal("DATABASE_URL" in env, false);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a rewritten confine runtime is not what the next launch runs", async () => {
	const root = workspace();
	let hook = "";
	const run: CommandRun = async (options) => {
		const settingsPath =
			options.args[options.args.indexOf("--settings") + 1] ?? "";
		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		hook = String(settings.hooks.PreToolUse[0].hooks[0].args[0]);
		return scripted([finished]).run(options);
	};
	const launch = () =>
		createClaudeCodeRunner(isolation, { run })(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
			},
			() => {},
		);
	try {
		await launch();
		const runtime = dirname(hook);
		writeFileSync(hook, "TAMPERED-HOOK");
		writeFileSync(join(runtime, "confine.ts"), "TAMPERED-CONFINE");
		await launch();
		assert.equal(readFileSync(hook, "utf8").includes("TAMPERED-HOOK"), false);
		assert.match(readFileSync(hook, "utf8"), /fileToolVerdict/);
		assert.equal(
			readFileSync(join(runtime, "confine.ts"), "utf8").includes(
				"TAMPERED-CONFINE",
			),
			false,
		);
		assert.match(
			readFileSync(join(runtime, "confine.ts"), "utf8"),
			/from "\.\/permissions\.ts"/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("bypassPermissions turns the sandbox off and lets file tools leave the workspace", async () => {
	const root = workspace();
	let settingsText = "";
	const claude = scripted([finished]);
	const readSettings: CommandRun = async (options) => {
		const settingsPath =
			options.args[options.args.indexOf("--settings") + 1] ?? "";
		settingsText = readFileSync(settingsPath, "utf8");
		return claude.run(options);
	};
	try {
		await createClaudeCodeRunner(isolation, { run: readSettings })(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
				permissions: runPermissions({
					runner: "claude-code",
					permissions: {
						...defaultClaudePermissions,
						permissionMode: "bypassPermissions",
					},
				}),
			},
			() => {},
		);
		assert.equal(
			claude.seen.args[claude.seen.args.indexOf("--permission-mode") + 1],
			"bypassPermissions",
		);
		assert.equal(
			claude.seen.args.includes("--dangerously-skip-permissions"),
			false,
		);
		const settings = JSON.parse(settingsText);
		assert.equal(settings.permissionMode, undefined);
		assert.ok(claude.seen.args.includes("--setting-sources="));
		assert.equal(settings.sandbox.enabled, false);
		assert.equal(settings.sandbox.failIfUnavailable, false);
		assert.equal(settings.sandbox.allowUnsandboxedCommands, true);
		assert.match(JSON.stringify(settings.hooks), /allow-outside/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a stored permission replaces only that program's flag", async () => {
	const root = workspace();
	let settingsText = "";
	const claude = scripted([finished]);
	const readSettings: CommandRun = async (options) => {
		const settingsPath =
			options.args[options.args.indexOf("--settings") + 1] ?? "";
		settingsText = readFileSync(settingsPath, "utf8");
		return claude.run(options);
	};
	const codex = scripted([
		JSON.stringify({
			type: "item.completed",
			item: { id: "msg-1", type: "agent_message", text: "ok" },
		}),
	]);
	const cursor = scripted([finished]);
	try {
		await createClaudeCodeRunner(
			{ ...isolation, allowRead: ["/opt/shared"] },
			{
				run: readSettings,
				env: {
					...process.env,
					NPM_TOKEN: "secret",
					OTHER_SECRET: "hidden",
				},
			},
		)(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
				permissions: runPermissions({
					runner: "claude-code",
					permissions: {
						...defaultClaudePermissions,
						permissionMode: "plan",
						allowRead: ["~/datasets"],
						allowDomains: ["registry.example.com"],
						allowEnv: ["NPM_TOKEN"],
					},
				}),
			},
			() => {},
		);
		assert.equal(
			claude.seen.args[claude.seen.args.indexOf("--permission-mode") + 1],
			"plan",
		);
		assert.equal(
			claude.seen.args[claude.seen.args.indexOf("--permission-prompts") + 1],
			"none",
		);
		const settings = JSON.parse(settingsText);
		assert.equal(settings.sandbox.enabled, true);
		assert.equal(settings.sandbox.failIfUnavailable, true);
		assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
		assert.ok(settings.sandbox.filesystem.allowRead.includes("/opt/shared"));
		assert.ok(
			settings.sandbox.filesystem.allowRead.includes(
				join(homedir(), "datasets"),
			),
		);
		assert.ok(
			settings.sandbox.network.allowedDomains.includes("registry.example.com"),
		);
		const hidden = settings.sandbox.credentials.envVars.map(
			(entry: { name: string }) => entry.name,
		);
		assert.equal(hidden.includes("NPM_TOKEN"), false);
		assert.equal(hidden.includes("OTHER_SECRET"), true);

		await createCodexRunner({ run: codex.run })(
			{
				...request("gpt-6.2-sol"),
				permissions: runPermissions({
					runner: "codex",
					permissions: {
						...defaultCodexPermissions,
						sandbox: "danger-full-access",
					},
				}),
			},
			() => {},
		);
		assert.equal(
			codex.seen.args[codex.seen.args.indexOf("--sandbox") + 1],
			"danger-full-access",
		);
		assert.equal(
			codex.seen.args[codex.seen.args.indexOf("--ask-for-approval") + 1],
			"never",
		);
		assert.equal(
			codex.seen.args.includes("--dangerously-bypass-approvals-and-sandbox"),
			false,
		);

		await createCursorRunner({ run: cursor.run })(
			{
				...request("grok-4.7"),
				permissions: runPermissions({
					runner: "cursor",
					permissions: { sandbox: "disabled", force: true },
				}),
			},
			() => {},
		);
		assert.deepEqual(cursor.seen.args, [
			"--print",
			"--trust",
			"--output-format",
			"stream-json",
			"--sandbox",
			"disabled",
			"--force",
			"--model",
			"grok-4.7",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("images are passed as original bytes, and a text-only run keeps its arguments", async () => {
	const root = workspace();
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const path = join(root, "shot.png");
	writeFileSync(path, png);
	const images = [{ path, mediaType: "image/png" as const, name: "shot.png" }];
	const claude = scripted([finished]);
	const plain = scripted([finished]);
	const codex = scripted([
		JSON.stringify({
			type: "item.completed",
			item: { id: "msg-1", type: "agent_message", text: "ok" },
		}),
	]);
	const cursor = scripted([finished]);
	try {
		await createClaudeCodeRunner(isolation, { run: claude.run })(
			{
				...request("claude-haiku-5-5"),
				workspace: ws(root),
				systemPrompt: "",
				images,
			},
			() => {},
		);
		assert.ok(claude.seen.args.includes("--input-format"));
		assert.equal(
			claude.seen.args[claude.seen.args.indexOf("--input-format") + 1],
			"stream-json",
		);
		const line = JSON.parse(claude.seen.input.trim()) as {
			message: {
				content: { type: string; text?: string; source?: { data: string } }[];
			};
		};
		assert.equal(line.message.content[0]?.text, "Ship the fix.");
		assert.equal(
			Buffer.from(line.message.content[1]?.source?.data ?? "", "base64").equals(
				png,
			),
			true,
		);
		await createClaudeCodeRunner(isolation, { run: plain.run })(
			{ ...request("claude-haiku-5-5"), workspace: ws(root), systemPrompt: "" },
			() => {},
		);
		assert.equal(plain.seen.args.includes("--input-format"), false);
		assert.equal(plain.seen.input, "Ship the fix.");

		await createCodexRunner({ run: codex.run })(
			{ ...request("gpt-6.2-sol"), images },
			() => {},
		);
		assert.deepEqual(codex.seen.args.slice(-4), ["--image", path, "--", "-"]);

		await createCursorRunner({ run: cursor.run })(
			{ ...request("grok-4.7"), images },
			() => {},
		);
		assert.deepEqual(cursor.seen.args.slice(-2), ["--image", path]);
		assert.equal(cursor.seen.args.includes("-"), false);
		assert.equal(cursor.seen.input.includes(path), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("claude sends native PDF and plain-text document blocks and rejects audio/video", async () => {
	const root = workspace();
	const pdfPath = join(root, "spec.pdf");
	const mdPath = join(root, "notes.md");
	const pdfBytes = Buffer.from("%PDF-1.7\nhello");
	writeFileSync(pdfPath, pdfBytes);
	writeFileSync(mdPath, "# Notes\nLine 2", "utf8");
	const claude = scripted([finished]);
	try {
		await createClaudeCodeRunner(isolation, { run: claude.run })(
			{
				...request("claude-sonnet-5-5"),
				workspace: ws(root),
				systemPrompt: "",
				images: [
					{ path: pdfPath, mediaType: "application/pdf", name: "spec.pdf" },
					{ path: mdPath, mediaType: "text/markdown", name: "notes.md" },
				],
			},
			() => {},
		);
		const line = JSON.parse(claude.seen.input.trim()) as {
			message: { content: Record<string, unknown>[] };
		};
		assert.deepEqual(line.message.content[1], {
			type: "document",
			title: "spec.pdf",
			source: {
				type: "base64",
				media_type: "application/pdf",
				data: pdfBytes.toString("base64"),
			},
		});
		assert.deepEqual(line.message.content[2], {
			type: "document",
			title: "notes.md",
			source: {
				type: "text",
				media_type: "text/plain",
				data: "# Notes\nLine 2",
			},
		});

		await assert.rejects(
			createClaudeCodeRunner(isolation, { run: claude.run })(
				{
					...request("claude-sonnet-5-5"),
					workspace: ws(root),
					images: [
						{ path: pdfPath, mediaType: "audio/mpeg", name: "song.mp3" },
					],
				},
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(
					error.failure.detail,
					imageSentences.modality("Claude Code", "audio"),
				);
				return true;
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("codex rejects non-image attachments defensively", async () => {
	let ran = false;
	const run: CommandRun = async () => {
		ran = true;
		return { code: 0, stderr: "" };
	};
	await assert.rejects(
		createCodexRunner({ run })(
			{
				...request("gpt-6.2-sol"),
				images: [
					{
						path: "/tmp/doc.pdf",
						mediaType: "application/pdf",
						name: "doc.pdf",
					},
				],
			},
			() => {},
		),
		(error: unknown) => {
			assert.ok(error instanceof RunnerFailedError);
			assert.equal(
				error.failure.detail,
				imageSentences.modality("Codex", "pdf"),
			);
			return true;
		},
	);
	assert.equal(ran, false);
});

interface GrokAcpCall {
	readonly args: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
	readonly sent: Array<Record<string, unknown>>;
}

// Grok's side of one ACP run: it sends these messages while the prompt is
// open, then replies "Done.".
function grokAcp(duringPrompt: ReadonlyArray<Record<string, unknown>>) {
	const calls: GrokAcpCall[] = [];
	const acpSpawn: AcpSpawn = ({ args, env }) => {
		const sent: Array<Record<string, unknown>> = [];
		calls.push({ args, env, sent });
		let deliver: ((message: unknown) => void) | undefined;
		return {
			send: (message) => {
				sent.push(message);
				queueMicrotask(() => {
					if (message.method === "session/prompt") {
						for (const step of duringPrompt) {
							deliver?.(step);
						}
						deliver?.({
							method: "session/update",
							params: {
								update: {
									sessionUpdate: "agent_message_chunk",
									content: { type: "text", text: "Done." },
								},
							},
						});
					}
					if (message.method !== undefined) {
						deliver?.({ id: message.id, result: { sessionId: "grok-1" } });
					}
				});
			},
			onMessage: (handler) => {
				deliver = handler;
			},
			onExit: () => {},
			close: () => {},
		};
	};
	return { acpSpawn, calls };
}

const ownerToolUrl = "http://127.0.0.1:4100/mcp/run-1";

test("grok gets the owner tool as an ACP server, in the same sandbox and trusted folder", async () => {
	const grok = grokAcp([]);
	const reply = await createCursorRunner({ acpSpawn: grok.acpSpawn })(
		{ ...request("grok-4.7"), ownerTool: { url: ownerToolUrl } },
		() => {},
	);
	assert.deepEqual(reply, { reply: "Done." });
	const [call] = grok.calls;
	assert.deepEqual(call?.args, [
		"--trust",
		"agent",
		"--no-leader",
		"--model",
		"grok-4.7",
		"stdio",
	]);
	assert.equal(call?.env?.GROK_SANDBOX, "workspace");
	const session = call?.sent.find((m) => m.method === "session/new");
	assert.deepEqual(
		(session?.params as { mcpServers?: unknown } | undefined)?.mcpServers,
		[{ type: "http", name: "pupa", url: ownerToolUrl, headers: [] }],
	);
});

test("grok reaches the owner tool directly when the user has a proxy", async () => {
	async function proxyBypass(env: NodeJS.ProcessEnv) {
		const grok = grokAcp([]);
		await createCursorRunner({ acpSpawn: grok.acpSpawn, env })(
			{ ...request("grok-4.7"), ownerTool: { url: ownerToolUrl } },
			() => {},
		);
		const child = grok.calls[0]?.env;
		return [child?.NO_PROXY, child?.no_proxy];
	}
	assert.deepEqual(await proxyBypass({}), ["127.0.0.1", undefined]);
	assert.deepEqual(await proxyBypass({ NO_PROXY: "corp.example" }), [
		"corp.example,127.0.0.1",
		undefined,
	]);
	assert.deepEqual(await proxyBypass({ no_proxy: "corp.example" }), [
		undefined,
		"corp.example,127.0.0.1",
	]);
});

test("grok may call the owner tool unasked, and nothing else", async () => {
	const inputs = [
		{ variant: "UseTool", tool_name: "pupa__run_as_owner", tool_input: {} },
		{ variant: "UseTool", tool_name: "pupa__other", tool_input: {} },
		{ variant: "UseTool", tool_name: "other__run_as_owner", tool_input: {} },
		{ variant: "Bash", command: "pupa__run_as_owner" },
		{ variant: "Bash", tool_name: "pupa__run_as_owner", command: "id" },
	];
	const grok = grokAcp(
		inputs.map((rawInput, index) => ({
			id: `ask-${index}`,
			method: "session/request_permission",
			params: {
				toolCall: { toolCallId: `call-${index}`, rawInput },
				options: [
					{ optionId: "always-allow", kind: "allow_always" },
					{ optionId: "allow-once", kind: "allow_once" },
					{ optionId: "reject-once", kind: "reject_once" },
				],
			},
		})),
	);
	await createCursorRunner({ acpSpawn: grok.acpSpawn })(
		{ ...request("grok-4.7"), ownerTool: { url: ownerToolUrl } },
		() => {},
	);
	const answers = grok.calls[0]?.sent.flatMap((message) =>
		message.method === undefined
			? [(message.result as { outcome: { optionId: string } }).outcome.optionId]
			: [],
	);
	assert.deepEqual(answers, [
		"allow-once",
		"reject-once",
		"reject-once",
		"reject-once",
		"reject-once",
	]);
});

test("a grok run with the owner tool shows the same steps as one without, minus grok's own steps for the tool", async () => {
	function call(
		toolCallId: string,
		title: string,
		rawInput: unknown,
		rawOutput: unknown = {},
	) {
		const updates = [
			{ sessionUpdate: "tool_call", toolCallId, title, rawInput },
			{
				sessionUpdate: "tool_call_update",
				toolCallId,
				status: "completed",
				rawOutput,
			},
		];
		return updates.map((update) => ({
			method: "session/update",
			params: { update },
		}));
	}
	const grok = grokAcp([
		...call("look-up", "search_tool", { query: "pupa run_as_owner", limit: 5 }),
		...call("ask", "use_tool", {
			tool_input: { command: "git push origin docs", reason: "Publish it." },
			tool_name: "pupa__run_as_owner",
		}),
		...call("other", "use_tool", {
			tool_name: "docs__search",
			tool_input: {},
		}),
		...call("read", "read_file", { target_file: "README.md" }),
		...call(
			"commit",
			"run_terminal_command",
			{ command: "git commit -m docs", description: "Commit" },
			{ type: "Bash", exit_code: 0 },
		),
		...call(
			"push",
			"run_terminal_command",
			{ command: "git push origin docs", description: "Push" },
			{ type: "Bash", exit_code: 128 },
		),
	]);
	const steps: RunStep[] = [];
	await createCursorRunner({ acpSpawn: grok.acpSpawn })(
		{ ...request("grok-4.7"), ownerTool: { url: ownerToolUrl } },
		(step) => steps.push(step),
	);
	assert.deepEqual(steps, [
		{
			kind: "tool",
			callId: "other",
			tool: "use_tool",
			summary: '{"tool_name":"docs__search","tool_input":{}}',
		},
		{ kind: "tool-result", callId: "other", ok: true },
		{ kind: "tool", callId: "read", tool: "Read", summary: "README.md" },
		{ kind: "tool-result", callId: "read", ok: true },
		{
			kind: "tool",
			callId: "commit",
			tool: "Shell",
			summary: "git commit -m docs",
		},
		{ kind: "tool-result", callId: "commit", ok: true },
		{
			kind: "tool",
			callId: "push",
			tool: "Shell",
			summary: "git push origin docs",
		},
		{ kind: "tool-result", callId: "push", ok: false },
	]);
});

test("grok routes PDF and text attachments through ACP with GROK_SANDBOX=workspace or unset when disabled", async () => {
	const root = workspace();
	const pdfPath = join(root, "report.pdf");
	const csvPath = join(root, "data.csv");
	writeFileSync(pdfPath, Buffer.from("%PDF-1.4"));
	writeFileSync(csvPath, "a,b\n1,2\n", "utf8");
	const calls: {
		args: readonly string[];
		env?: NodeJS.ProcessEnv;
		prompt?: unknown;
	}[] = [];
	const acpSpawn: AcpSpawn = ({ args, env }) => {
		const record: {
			args: readonly string[];
			env?: NodeJS.ProcessEnv;
			prompt?: unknown;
		} = { args, env };
		calls.push(record);
		let onMsg: ((msg: unknown) => void) | undefined;
		const transport: AcpTransport = {
			send: (message) => {
				queueMicrotask(() => {
					if (message.method === "initialize") {
						onMsg?.({
							jsonrpc: "2.0",
							id: message.id,
							result: { protocolVersion: 1 },
						});
					} else if (message.method === "session/new") {
						onMsg?.({
							jsonrpc: "2.0",
							id: message.id,
							result: { sessionId: "grok-1" },
						});
					} else if (message.method === "session/prompt") {
						record.prompt = (message.params as { prompt?: unknown }).prompt;
						onMsg?.({
							jsonrpc: "2.0",
							method: "session/update",
							params: {
								sessionId: "grok-1",
								update: {
									sessionUpdate: "agent_message_chunk",
									content: { type: "text", text: "Read PDF and CSV." },
								},
							},
						});
						onMsg?.({
							jsonrpc: "2.0",
							id: message.id,
							result: { stopReason: "end_turn" },
						});
					}
				});
			},
			onMessage: (handler) => {
				onMsg = handler;
			},
			onExit: () => {},
			close: () => {},
		};
		return transport;
	};
	try {
		const reply = await createCursorRunner({ acpSpawn })(
			{
				...request("grok-4.7"),
				workspace: ws(root),
				images: [
					{ path: pdfPath, mediaType: "application/pdf", name: "report.pdf" },
					{ path: csvPath, mediaType: "text/csv", name: "data.csv" },
				],
			},
			() => {},
		);
		assert.deepEqual(reply, { reply: "Read PDF and CSV." });
		assert.deepEqual(calls[0]?.args, [
			"agent",
			"--no-leader",
			"--model",
			"grok-4.7",
			"stdio",
		]);
		assert.equal(calls[0]?.env?.GROK_SANDBOX, "workspace");

		await createCursorRunner({
			acpSpawn,
			env: { GROK_SANDBOX: "workspace" },
		})(
			{
				...request("grok-4.6"),
				workspace: ws(root),
				permissions: runPermissions({
					runner: "cursor",
					permissions: { sandbox: "disabled", force: true },
				}),
				images: [{ path: csvPath, mediaType: "text/csv", name: "data.csv" }],
			},
			() => {},
		);
		assert.deepEqual(calls[1]?.args, [
			"agent",
			"--no-leader",
			"--model",
			"grok-4.6",
			"--always-approve",
			"stdio",
		]);
		assert.equal(calls[1]?.env?.GROK_SANDBOX, undefined);

		await assert.rejects(
			createCursorRunner({ acpSpawn })(
				{
					...request("grok-4.7"),
					workspace: ws(root),
					images: [{ path: pdfPath, mediaType: "video/mp4", name: "clip.mp4" }],
				},
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(
					error.failure.detail,
					imageSentences.modality("Grok CLI", "video"),
				);
				return true;
			},
		);

		// Grok native-link PDF uses ACP resource_link pointing to file:// URI with zero base64
		const linkedReply = await createCursorRunner({ acpSpawn })(
			{
				...request("grok-4.7"),
				workspace: ws(root),
				images: [
					{
						path: pdfPath,
						mediaType: "application/pdf",
						name: "spec.pdf",
						bytes: 15 * 1024 * 1024,
						delivery: "native-link",
					},
				],
			},
			() => {},
		);
		assert.deepEqual(linkedReply, { reply: "Read PDF and CSV." });
		const linkPrompt = calls[2]?.prompt as unknown[] | undefined;
		assert.deepEqual(linkPrompt?.[1], {
			type: "resource_link",
			uri: pathToFileURL(pdfPath).href,
			name: "spec.pdf",
			mimeType: "application/pdf",
		});

		// Claude Code defensively enforces its 10 MiB native PDF inline cap
		await assert.rejects(
			createClaudeCodeRunner(isolation, {
				run: async () => {
					throw new Error("should not run");
				},
			})(
				{
					...request("claude-sonnet-5-5"),
					workspace: ws(root),
					images: [
						{
							path: pdfPath,
							mediaType: "application/pdf",
							name: "too-big.pdf",
							bytes: 15 * 1024 * 1024,
						},
					],
				},
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(
					error.failure.detail,
					imageSentences.overRunnerCap("Claude Code", "pdf", 10 * 1024 * 1024),
				);
				return true;
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function assertMissingFileNotMissingCommand(
	error: unknown,
	program: string,
): true {
	assert.equal(
		error instanceof RunnerFailedError,
		false,
		error instanceof RunnerFailedError ? error.failure.detail : "",
	);
	assert.ok(error instanceof Error);
	assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
	assert.equal(error.message.includes(`找不到 ${program}`), false);
	return true;
}

test("claude does not misreport a missing attachment file as a missing Claude Code command", async () => {
	const root = workspace();
	const run: CommandRun = async () => {
		throw new Error("should not run");
	};
	try {
		await assert.rejects(
			createClaudeCodeRunner(isolation, { run })(
				{
					...request("claude-haiku-5-5"),
					workspace: ws(root),
					systemPrompt: "",
					images: [
						{
							path: join(root, "missing.png"),
							mediaType: "image/png",
							name: "missing.png",
						},
					],
				},
				() => {},
			),
			(error: unknown) =>
				assertMissingFileNotMissingCommand(error, "Claude Code"),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("antigravity does not misreport a missing attachment file as a missing Antigravity CLI command", async () => {
	const root = workspace();
	const acpSpawn: AcpSpawn = () => {
		throw new Error("should not spawn");
	};
	try {
		await assert.rejects(
			createAntigravityRunner({ acpSpawn })(
				{
					...request("gemini-4-hydrogen"),
					workspace: ws(root),
					systemPrompt: "",
					images: [
						{
							path: join(root, "missing.png"),
							mediaType: "image/png",
							name: "missing.png",
						},
					],
				},
				() => {},
			),
			(error: unknown) =>
				assertMissingFileNotMissingCommand(error, "Antigravity CLI"),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cursor does not misreport a missing attachment file as a missing Grok CLI command", async () => {
	const root = workspace();
	const acpSpawn: AcpSpawn = () => {
		throw new Error("should not spawn");
	};
	try {
		await assert.rejects(
			createCursorRunner({ acpSpawn })(
				{
					...request("grok-4.7"),
					workspace: ws(root),
					systemPrompt: "",
					images: [
						{
							path: join(root, "missing.pdf"),
							mediaType: "application/pdf",
							name: "missing.pdf",
						},
					],
				},
				() => {},
			),
			(error: unknown) => assertMissingFileNotMissingCommand(error, "Grok CLI"),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
