import assert from "node:assert/strict";
import { test } from "node:test";
import { imageSentences } from "../../../packages/contract/src/images.ts";
import { defaultAntigravityPermissions } from "../../../packages/contract/src/permissions.ts";
import type { RunRequest } from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import { executionWorkspace } from "../workspace.ts";
import { createAntigravityRunner } from "./antigravity.ts";
import type { CommandRun } from "./command.ts";
import { taskText } from "./command.ts";

const request = (
	model: RunRequest["model"] = "gemini-4-hydrogen",
	extra: Partial<RunRequest> = {},
): RunRequest => ({
	prompt: "Ship the fix.",
	systemPrompt: "You are the agent in this room.",
	workspace: executionWorkspace({ rootPath: "/work/app" }),
	model,
	signal: new AbortController().signal,
	permissions: { runner: "antigravity", ...defaultAntigravityPermissions },
	thinking: { runner: "antigravity", effort: null },
	...extra,
});

const scripted = (
	lines: readonly string[],
	code = 0,
): {
	run: CommandRun;
	seen: { args: readonly string[]; cwd: string; input: string };
	calls: number;
} => {
	const captured = { args: [] as readonly string[], cwd: "", input: "" };
	let calls = 0;
	return {
		seen: captured,
		get calls() {
			return calls;
		},
		run: async ({ args, cwd, input, onLine }) => {
			calls += 1;
			captured.args = args;
			captured.cwd = cwd;
			captured.input = input;
			for (const line of lines) onLine(line);
			return { code, stderr: "" };
		},
	};
};

const success = (response: string) =>
	JSON.stringify({
		event: "result",
		result: { status: "SUCCESS", response },
	});

test("antigravity feeds the task on stdin and omits effort, print, and resume", async () => {
	const agy = scripted([
		JSON.stringify({ event: "init", init: { cwd: "/work/app" } }),
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 2,
				state: "ACTIVE",
				step_type: "agent_response",
				text_delta: "partial",
			},
		}),
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 4,
				state: "ACTIVE",
				step_type: "tool",
				tool_name: "run_command",
			},
		}),
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 4,
				state: "DONE",
				step_type: "tool",
				tool_name: "run_command",
				tool_info: {
					name: "run_command",
					parameters: { CommandLine: "ls" },
					output: "README.md",
					error: null,
				},
			},
		}),
		success("Done."),
	]);
	const steps: unknown[] = [];
	const reply = await createAntigravityRunner({ run: agy.run })(
		request(),
		(step) => steps.push(step),
	);
	assert.deepEqual(reply, { reply: "Done." });
	assert.deepEqual(steps, [
		{
			kind: "tool",
			callId: "antigravity-4",
			tool: "run_command",
			summary: '{"CommandLine":"ls"}',
		},
		{ kind: "tool-result", callId: "antigravity-4", ok: true },
	]);
	assert.deepEqual(agy.seen.args, [
		"--output-format",
		"stream-json",
		"--input-format",
		"text",
		"--disable-slash-commands",
		"--mode",
		"auto",
		"--sandbox",
		"--model",
		"gemini-4-hydrogen",
	]);
	assert.equal(agy.seen.cwd, "/work/app");
	assert.equal(agy.seen.input, taskText(request()));
	for (const flag of [
		"-p",
		"--print",
		"--continue",
		"-c",
		"--conversation",
		"--resume",
		"-r",
		"--effort",
	]) {
		assert.equal(agy.seen.args.includes(flag), false, flag);
	}
});

test("an explicit effort is passed, and orchestrator never gets one", async () => {
	const withEffort = scripted([success("ok")]);
	await createAntigravityRunner({ run: withEffort.run })(
		request("gemini-4-neon", {
			thinking: { runner: "antigravity", effort: "xhigh" },
		}),
		() => {},
	);
	assert.deepEqual(withEffort.seen.args.slice(-4), [
		"--model",
		"gemini-4-neon",
		"--effort",
		"xhigh",
	]);

	const orchestrator = scripted([success("ok")]);
	await createAntigravityRunner({ run: orchestrator.run })(
		request("gemini-pro-orchestrator", {
			thinking: { runner: "antigravity", effort: "high" },
		}),
		() => {},
	);
	assert.equal(orchestrator.seen.args.includes("--effort"), false);
	assert.ok(orchestrator.seen.args.includes("gemini-pro-orchestrator"));
});

test("accept-edits omits the sandbox, and the skip flag is passed only when set", async () => {
	const edits = scripted([success("ok")]);
	await createAntigravityRunner({ run: edits.run })(
		request("gemini-4-hydrogen", {
			permissions: {
				runner: "antigravity",
				mode: "accept-edits",
				dangerouslySkipPermissions: true,
			},
		}),
		() => {},
	);
	assert.equal(edits.seen.args.includes("--sandbox"), false);
	assert.ok(edits.seen.args.includes("--mode"));
	assert.equal(
		edits.seen.args[edits.seen.args.indexOf("--mode") + 1],
		"accept-edits",
	);
	assert.ok(edits.seen.args.includes("--dangerously-skip-permissions"));
});

test("a tool error is not ok, an error result uses the error, and an empty success says so", async () => {
	const tools = scripted([
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 1,
				state: "DONE",
				step_type: "tool",
				tool_info: {
					name: "write",
					parameters: { path: "a.ts" },
					error: { type: "denied", message: "denied" },
				},
			},
		}),
		JSON.stringify({
			event: "result",
			result: { status: "ERROR", error: "the run failed" },
		}),
	]);
	const steps: unknown[] = [];
	await assert.rejects(
		createAntigravityRunner({ run: tools.run })(request(), (step) =>
			steps.push(step),
		),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /the run failed/);
			return true;
		},
	);
	assert.deepEqual(steps, [
		{
			kind: "tool",
			callId: "antigravity-1",
			tool: "write",
			summary: '{"path":"a.ts"}',
		},
		{ kind: "tool-result", callId: "antigravity-1", ok: false },
	]);

	const empty = scripted([
		JSON.stringify({
			event: "result",
			result: { status: "SUCCESS", response: "  " },
		}),
	]);
	await assert.rejects(
		createAntigravityRunner({ run: empty.run })(request(), () => {}),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /Antigravity CLI 结束了，但没有写出回复/);
			return true;
		},
	);
});

test("an image request does not spawn Antigravity", async () => {
	let spawned = false;
	const run: CommandRun = async () => {
		spawned = true;
		return { code: 0, stderr: "" };
	};
	await assert.rejects(
		createAntigravityRunner({ run })(
			request("claude-sonnet-5-5", {
				images: [
					{ path: "/tmp/pic.png", mediaType: "image/png", name: "pic.png" },
				],
			}),
			() => {},
		),
		(error: unknown) => {
			assert.ok(error instanceof RunnerFailedError);
			assert.equal(error.failure.detail, imageSentences.antigravity);
			assert.equal(error.failure.reason, "agent");
			return true;
		},
	);
	assert.equal(spawned, false);
});
