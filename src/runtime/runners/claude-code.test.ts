import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RunnerFailedError } from "../runner-failure.ts";
import { mapSdkMessage } from "./claude-code.ts";

// macOS hands out tmpdir() through the /var -> /private/var link, while the
// runners resolve the workspace's real path. Real paths keep both in step.
const tmp = realpathSync(tmpdir());

const assistant = (...content: unknown[]) => ({
	type: "assistant",
	message: {
		id: "msg_01",
		role: "assistant",
		model: "claude-haiku-5-5",
		content,
		stop_reason: null,
	},
	parent_tool_use_id: null,
	uuid: "4f1c0b8e-0000-4000-8000-000000000001",
	session_id: "session-1",
});

const user = (content: unknown) => ({
	type: "user",
	message: { role: "user", content },
	parent_tool_use_id: null,
	session_id: "session-1",
});

const result = (fields: Record<string, unknown>) => ({
	type: "result",
	subtype: "success",
	is_error: false,
	duration_ms: 4200,
	num_turns: 2,
	total_cost_usd: 0.0025,
	permission_denials: [],
	uuid: "4f1c0b8e-0000-4000-8000-000000000002",
	session_id: "session-1",
	...fields,
});

test("an assistant text block becomes a note", () => {
	assert.deepEqual(
		mapSdkMessage(
			assistant({
				type: "text",
				text: "The command printed 42.",
			}),
		),
		{
			kind: "steps",
			steps: [{ kind: "note", text: "The command printed 42." }],
		},
	);
});

test("a tool_use block becomes a tool step summarized from its input", () => {
	assert.deepEqual(
		mapSdkMessage(
			assistant(
				{
					type: "tool_use",
					id: "toolu_01F7j2rt3S3uiZbc7CXFum9v",
					name: "Bash",
					input: {
						command: 'node -e "console.log(6*7)"',
						description: "Run node command printing 6*7",
					},
				},
				{
					type: "tool_use",
					id: "toolu_02",
					name: "Write",
					input: { file_path: "/w/notes.md", content: "hello" },
				},
				{
					type: "tool_use",
					id: "toolu_03",
					name: "TodoWrite",
					input: { todos: [] },
				},
			),
		),
		{
			kind: "steps",
			steps: [
				{
					kind: "tool",
					callId: "toolu_01F7j2rt3S3uiZbc7CXFum9v",
					tool: "Bash",
					summary: "Run node command printing 6*7",
				},
				{
					kind: "tool",
					callId: "toolu_02",
					tool: "Write",
					summary: "/w/notes.md",
				},
				{ kind: "tool", callId: "toolu_03", tool: "TodoWrite", summary: "" },
			],
		},
	);
});

test("a long tool summary is flattened and cut to about 160 characters", () => {
	const event = mapSdkMessage(
		assistant({
			type: "tool_use",
			id: "toolu_04",
			name: "Bash",
			input: { command: `printf '%s'\n${"x".repeat(400)}` },
		}),
	);

	assert.ok(event.kind === "steps");
	const [step] = event.steps;
	assert.ok(step?.kind === "tool");
	assert.equal(step.summary.length, 160);
	assert.ok(step.summary.startsWith("printf '%s' xxx"));
	assert.ok(step.summary.endsWith("…"));
});

test("thinking blocks and other message types are ignored", () => {
	assert.deepEqual(
		mapSdkMessage(
			assistant({ type: "thinking", thinking: "hmm", signature: "s" }),
		),
		{ kind: "steps", steps: [] },
	);
	for (const message of [
		{ type: "system", subtype: "init", model: "claude-haiku-5-5" },
		{ type: "rate_limit_event" },
		{ type: "system", subtype: "permission_denied" },
		user("a plain prompt"),
	]) {
		assert.deepEqual(mapSdkMessage(message), { kind: "steps", steps: [] });
	}
});

test("a tool_result block becomes a tool-result step", () => {
	assert.deepEqual(
		mapSdkMessage(
			user([
				{ type: "tool_result", tool_use_id: "toolu_01", content: "42" },
				{
					type: "tool_result",
					tool_use_id: "toolu_02",
					content: "Permission for this tool use was denied.",
					is_error: true,
				},
			]),
		),
		{
			kind: "steps",
			steps: [
				{ kind: "tool-result", callId: "toolu_01", ok: true },
				{ kind: "tool-result", callId: "toolu_02", ok: false },
			],
		},
	);
});

test("a successful result gives the reply text", () => {
	assert.deepEqual(
		mapSdkMessage(result({ result: "The command printed 42." })),
		{ kind: "reply", text: "The command printed 42." },
	);
});

test("any other result throws an error that names the subtype", () => {
	assert.throws(
		() =>
			mapSdkMessage(
				result({
					subtype: "error_max_turns",
					is_error: true,
					errors: ["Reached the turn limit."],
				}),
			),
		/error_max_turns.*Reached the turn limit\./,
	);
	assert.throws(
		() => mapSdkMessage(result({ is_error: true, result: "API Error: 529" })),
		/success \(is_error\): API Error: 529/,
	);
});

const confineHook = fileURLToPath(
	new URL("./confine-hook.ts", import.meta.url),
);

const runHook = (workspace: string, input: unknown, allowOutside = false) =>
	spawnSync(
		process.execPath,
		[confineHook, workspace, ...(allowOutside ? ["allow-outside"] : [])],
		{
			input: JSON.stringify(input),
			encoding: "utf8",
		},
	);

test("the confine hook denies a file tool outside the working directory and allows one inside", () => {
	const workspace = mkdtempSync(join(tmp, "pupa-hook-"));
	const inside = join(workspace, "note.txt");
	writeFileSync(inside, "hi");
	try {
		const denied = runHook(workspace, {
			session_id: "session-1",
			cwd: workspace,
			hook_event_name: "PreToolUse",
			tool_name: "Read",
			tool_input: { file_path: join(tmp, "outside.txt") },
			tool_use_id: "toolu_01",
		});
		assert.equal(denied.status, 0);
		const decision = JSON.parse(denied.stdout);
		assert.equal(decision.hookSpecificOutput.hookEventName, "PreToolUse");
		assert.equal(decision.hookSpecificOutput.permissionDecision, "deny");
		assert.match(
			decision.hookSpecificOutput.permissionDecisionReason,
			/working directory/,
		);

		const allowed = runHook(workspace, {
			hook_event_name: "PreToolUse",
			tool_name: "Read",
			tool_input: { file_path: inside },
			tool_use_id: "toolu_02",
		});
		assert.equal(allowed.status, 0);
		assert.equal(allowed.stdout, "");

		const inbox = join(workspace, "inbox");
		mkdirSync(inbox, { recursive: true });
		const inboxFile = join(inbox, "brief.md");
		writeFileSync(inboxFile, "artifact");
		const allowedInbox = runHook(workspace, {
			hook_event_name: "PreToolUse",
			tool_name: "Read",
			tool_input: { file_path: inboxFile },
			tool_use_id: "toolu_02b",
		});
		assert.equal(allowedInbox.status, 0);
		assert.equal(allowedInbox.stdout, "");

		const bash = runHook(workspace, {
			hook_event_name: "PreToolUse",
			tool_name: "Bash",
			tool_input: { command: "pwd" },
		});
		assert.equal(bash.status, 0);
		assert.equal(bash.stdout, "");

		const broken = runHook(workspace, { tool_name: "Read" });
		assert.equal(broken.status, 2);

		const outside = join(tmp, "outside.txt");
		writeFileSync(outside, "out");
		const bypassed = runHook(
			workspace,
			{
				hook_event_name: "PreToolUse",
				tool_name: "Read",
				tool_input: { file_path: outside },
			},
			true,
		);
		assert.equal(bypassed.status, 0);
		assert.equal(bypassed.stdout, "");
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("a result that says the sandbox could not start fails the run for that reason", () => {
	assert.throws(
		() =>
			mapSdkMessage(
				result({
					subtype: "error_during_execution",
					is_error: true,
					errors: ["Sandbox required but unavailable: bubblewrap is missing."],
					startup_failure_reason: "sandbox_required_unavailable",
				}),
			),
		(error) => {
			assert.ok(error instanceof RunnerFailedError);
			assert.equal(error.failure.reason, "sandbox-unavailable");
			assert.match(error.failure.detail, /bubblewrap is missing/);
			return true;
		},
	);
});
