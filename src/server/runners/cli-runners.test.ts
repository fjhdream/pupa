import assert from "node:assert/strict";
import { test } from "node:test";
import { RunnerFailedError } from "../runner-failure.ts";
import type { RunRequest } from "../runs.ts";
import { createCodexRunner } from "./codex.ts";
import type { CommandRun } from "./command.ts";
import { createCursorRunner } from "./cursor.ts";

const request = (model: RunRequest["model"]): RunRequest => ({
	prompt: "Ship the fix.",
	systemPrompt: "You are the agent in this room.",
	workspaceDir: "/work/app",
	model,
	signal: new AbortController().signal,
});

const scripted = (
	lines: readonly string[],
	code = 0,
	stderr = "",
): {
	run: CommandRun;
	seen: { args: readonly string[]; cwd: string; input: string };
} => {
	const captured = { args: [] as readonly string[], cwd: "", input: "" };
	return {
		seen: captured,
		run: async ({ args, cwd, input, onLine }) => {
			captured.args = args;
			captured.cwd = cwd;
			captured.input = input;
			for (const line of lines) onLine(line);
			return { code, stderr };
		},
	};
};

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

test("a missing codex command fails the run and names Codex", async () => {
	await assert.rejects(
		createCodexRunner({ command: "pupa-missing-codex" })(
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
	assert.ok(cursor.seen.args.includes("stream-json"));
	assert.ok(cursor.seen.args.includes("--sandbox"));
	assert.ok(cursor.seen.args.includes("enabled"));
	assert.ok(cursor.seen.args.includes("grok-4.7"));
	assert.equal(cursor.seen.args.includes("--force"), false);
	assert.equal(cursor.seen.args.includes("--yolo"), false);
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

test("a missing cursor command fails the run and names Cursor", async () => {
	await assert.rejects(
		createCursorRunner({ command: "pupa-missing-cursor" })(
			request("composer-2.5"),
			() => {},
		),
		(error: unknown) => {
			assert.ok(error instanceof RunnerFailedError);
			assert.equal(error.failure.reason, "agent");
			assert.match(error.failure.detail, /Cursor/);
			assert.match(error.failure.detail, /pupa-missing-cursor/);
			return true;
		},
	);
});
