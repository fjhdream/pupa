import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import { imageSentences } from "../../../packages/contract/src/images.ts";
import { defaultAntigravityPermissions } from "../../../packages/contract/src/permissions.ts";
import type { RunRequest } from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import { executionWorkspace } from "../workspace.ts";
import type { AcpSpawn, AcpTransport } from "./acp.ts";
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

	for (const model of [
		"gemini-pro-orchestrator",
		"gemini-pro-orchestrator-neon",
	] as const) {
		const orchestrator = scripted([success("ok")]);
		await createAntigravityRunner({ run: orchestrator.run })(
			request(model, {
				thinking: { runner: "antigravity", effort: "high" },
			}),
			() => {},
		);
		assert.equal(orchestrator.seen.args.includes("--effort"), false);
		assert.ok(orchestrator.seen.args.includes(model));
	}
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

function ownerToolFolderIn(args: readonly string[]) {
	const folder = args[args.indexOf("--add-dir") + 1];
	assert.ok(args.includes("--add-dir") && folder !== undefined);
	const agents = join(folder, ".agents");
	function read(name: string) {
		return JSON.parse(readFileSync(join(agents, name), "utf8"));
	}
	return { folder, agents, read };
}

const ownerTool = { url: "http://127.0.0.1:4871/run-1" };

test("the owner tool reaches a run through a folder that is gone afterwards", async () => {
	function toolStep(index: number, name: string, error?: string) {
		return JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: index,
				state: error === undefined ? "DONE" : "ERROR",
				step_type: "tool",
				tool_name: name,
				tool_info: { name, parameters: {}, error },
			},
		});
	}
	const folders: string[] = [];
	function run(...lines: string[]): CommandRun {
		return async ({ args, onLine }) => {
			const { folder, agents, read } = ownerToolFolderIn(args);
			folders.push(folder);
			assert.ok(args.includes("--sandbox"));
			assert.equal(args.includes("--settings"), false);
			assert.equal(args.includes("--dangerously-skip-permissions"), false);
			const { pupa, ...others } = read("mcp_config.json").mcpServers;
			assert.deepEqual(others, {});
			assert.equal(pupa.serverUrl, ownerTool.url);
			// The owner has ten minutes, and the command still has to run.
			assert.ok(pupa.timeoutSeconds > 10 * 60);
			const [gate, ...more] = read("hooks.json").pupa.PreToolUse;
			assert.deepEqual(more, []);
			assert.equal(gate.matcher, "mcp_pupa_run_as_owner");
			assert.deepEqual(
				JSON.parse(
					execSync(gate.hooks[0].command, { cwd: agents, encoding: "utf8" }),
				),
				{ decision: "auto_approve" },
			);
			for (const line of lines) {
				onLine(line);
			}
			return { code: 0, stderr: "" };
		};
	}
	const steps: unknown[] = [];
	const reply = await createAntigravityRunner({
		run: run(
			toolStep(1, "run_command"),
			toolStep(2, "mcp_pupa_run_as_owner"),
			toolStep(3, "mcp_pupa_run_as_owner", "refused"),
			success("Pushed."),
		),
	})(request(undefined, { ownerTool }), (step) => steps.push(step));
	assert.deepEqual(reply, { reply: "Pushed." });
	assert.deepEqual(steps, [
		{
			kind: "tool",
			callId: "antigravity-1",
			tool: "run_command",
			summary: "{}",
		},
		{ kind: "tool-result", callId: "antigravity-1", ok: true },
	]);
	await assert.rejects(
		createAntigravityRunner({ run: run() })(
			request(undefined, { ownerTool }),
			() => {},
		),
	);
	assert.equal(folders.length, 2);
	assert.deepEqual(folders.filter(existsSync), []);
});

const scriptedAcp = (
	thoughtOptions: readonly string[],
	replyText = "ACP reply.",
) => {
	const seen = {
		args: [] as readonly string[],
		cwd: "",
		messages: [] as Record<string, unknown>[],
	};
	const acpSpawn: AcpSpawn = ({ args, cwd }) => {
		seen.args = args;
		seen.cwd = cwd;
		let onMsg: ((msg: unknown) => void) | undefined;
		const transport: AcpTransport = {
			send: (message) => {
				seen.messages.push(message);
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
							result: { sessionId: "agy-1" },
						});
					} else if (message.method === "session/set_config_option") {
						onMsg?.({
							jsonrpc: "2.0",
							id: message.id,
							result: {
								configOptions: [
									{
										id: "thought_level",
										options: thoughtOptions.map((value) => ({ value })),
									},
								],
							},
						});
					} else if (message.method === "session/prompt") {
						onMsg?.({
							jsonrpc: "2.0",
							method: "session/update",
							params: {
								sessionId: "agy-1",
								update: {
									sessionUpdate: "agent_message_chunk",
									content: { type: "text", text: replyText },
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
	return { acpSpawn, seen };
};

test("Antigravity runs multimodal requests via ACP and configures model, thought_level, and mode", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-agy-mm-"));
	try {
		const png = join(dir, "shot.png");
		const wav = join(dir, "voice.wav");
		writeFileSync(png, Buffer.from([1, 2, 3]));
		writeFileSync(wav, Buffer.from("RIFF....WAVE"));
		const acp = scriptedAcp(["low", "medium", "high", "xhigh"], "Saw both.");
		let headlessCalled = false;
		const run: CommandRun = async () => {
			headlessCalled = true;
			return { code: 0, stderr: "" };
		};
		const reply = await createAntigravityRunner({
			run,
			acpSpawn: acp.acpSpawn,
		})(
			request("gemini-4-hydrogen", {
				thinking: { runner: "antigravity", effort: "xhigh" },
				images: [
					{ path: png, mediaType: "image/png", name: "shot.png" },
					{ path: wav, mediaType: "audio/wav", name: "voice.wav" },
				],
			}),
			() => {},
		);
		assert.deepEqual(reply, { reply: "Saw both." });
		assert.equal(headlessCalled, false);
		assert.deepEqual(acp.seen.args, ["acp", "--stdio", "--sandbox"]);
		const newSession = acp.seen.messages.find(
			(m) => m.method === "session/new",
		);
		assert.deepEqual(newSession?.params, {
			cwd: "/work/app",
			mcpServers: [],
			_meta: {
				antigravity: {
					systemPrompt: { append: "You are the agent in this room." },
				},
			},
		});
		const configs = acp.seen.messages
			.filter((m) => m.method === "session/set_config_option")
			.map((m) => m.params);
		assert.deepEqual(configs, [
			{ sessionId: "agy-1", configId: "model", value: "gemini-4-hydrogen" },
			{ sessionId: "agy-1", configId: "thought_level", value: "xhigh" },
			{ sessionId: "agy-1", configId: "mode", value: "auto" },
		]);
		const promptReq = acp.seen.messages.find(
			(m) => m.method === "session/prompt",
		);
		const promptBlocks = (
			promptReq?.params as { prompt?: { type: string }[] } | undefined
		)?.prompt;
		assert.deepEqual(
			promptBlocks?.map((b) => b.type),
			["text", "image", "audio"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("over ACP only the owner tool is allowed, and it leaves no steps", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-agy-owner-"));
	function call(toolCallId: string, ServerName: string, ToolName: string) {
		return {
			toolCallId,
			name: "call_mcp_tool",
			title: `MCP Tool ${ToolName}`,
			rawInput: { ServerName, ToolName, Arguments: { command: "git push" } },
		};
	}
	const description = {
		toolCallId: "read",
		name: "read_file",
		title: "File ../.gemini/antigravity-cli/mcp/pupa/run_as_owner.json",
	};
	const calls = [
		call("owner", "pupa", "run_as_owner"),
		call("server", "other", "run_as_owner"),
		call("tool", "pupa", "delete_all"),
	];
	try {
		const png = join(dir, "shot.png");
		writeFileSync(png, Buffer.from([1, 2, 3]));
		const acp = scriptedAcp([]);
		let offered: unknown;
		const steps: RunStep[] = [];
		await createAntigravityRunner({
			acpSpawn: (options) => {
				offered = ownerToolFolderIn(options.args).read("mcp_config.json")
					.mcpServers.pupa.serverUrl;
				const transport = acp.acpSpawn(options);
				let deliver: (message: unknown) => void = () => {};
				return {
					...transport,
					onMessage: (handler) => {
						deliver = handler;
						transport.onMessage(handler);
					},
					send: (message) => {
						if (message.method === "session/prompt") {
							for (const toolCall of [description, ...calls]) {
								const update = { sessionUpdate: "tool_call", ...toolCall };
								deliver({ method: "session/update", params: { update } });
							}
							for (const toolCall of calls) {
								deliver({
									id: toolCall.toolCallId,
									method: "session/request_permission",
									params: {
										toolCall,
										options: [
											{ optionId: "allow", kind: "allow_once" },
											{ optionId: "deny", kind: "reject_once" },
										],
									},
								});
							}
						}
						transport.send(message);
					},
				};
			},
		})(
			request(undefined, {
				ownerTool,
				images: [{ path: png, mediaType: "image/png", name: "shot.png" }],
			}),
			(step) => steps.push(step),
		);
		assert.equal(offered, ownerTool.url);
		const answers = acp.seen.messages.filter((m) => m.result !== undefined);
		assert.deepEqual(
			answers.map(({ id, result }) => [
				id,
				(result as { outcome: { optionId: string } }).outcome.optionId,
			]),
			[
				["owner", "allow"],
				["server", "deny"],
				["tool", "deny"],
			],
		);
		const shown = steps.map((step) => step.kind !== "note" && step.callId);
		assert.deepEqual(
			["read", "owner", "tool"].filter((id) => shown.includes(id)),
			["tool"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Antigravity ACP falls back max thought_level to high on Claude and rejects audio on Claude", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-agy-claude-"));
	try {
		const mp4 = join(dir, "clip.mp4");
		writeFileSync(mp4, Buffer.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]));
		const acp = scriptedAcp(["low", "medium", "high"], "Watched video.");
		const reply = await createAntigravityRunner({ acpSpawn: acp.acpSpawn })(
			request("claude-opus-5-5", {
				permissions: {
					runner: "antigravity",
					mode: "accept-edits",
					dangerouslySkipPermissions: true,
				},
				thinking: { runner: "antigravity", effort: "max" },
				images: [{ path: mp4, mediaType: "video/mp4", name: "clip.mp4" }],
			}),
			() => {},
		);
		assert.deepEqual(reply, { reply: "Watched video." });
		assert.deepEqual(acp.seen.args, [
			"acp",
			"--stdio",
			"--dangerously-skip-permissions",
		]);
		const configs = acp.seen.messages
			.filter((m) => m.method === "session/set_config_option")
			.map((m) => m.params);
		assert.deepEqual(configs, [
			{ sessionId: "agy-1", configId: "model", value: "claude-opus-5-5" },
			{ sessionId: "agy-1", configId: "thought_level", value: "high" },
			{ sessionId: "agy-1", configId: "mode", value: "accept-edits" },
		]);

		let spawned = false;
		await assert.rejects(
			createAntigravityRunner({
				acpSpawn: () => {
					spawned = true;
					throw new Error("should not spawn");
				},
			})(
				request("claude-sonnet-5-5", {
					images: [
						{ path: "/tmp/a.wav", mediaType: "audio/wav", name: "a.wav" },
					],
				}),
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(
					error.failure.detail,
					imageSentences.modality("Antigravity CLI", "audio"),
				);
				assert.equal(error.failure.reason, "agent");
				return true;
			},
		);
		assert.equal(spawned, false);

		await assert.rejects(
			createAntigravityRunner({
				acpSpawn: () => {
					spawned = true;
					throw new Error("should not spawn");
				},
			})(
				request("gemini-4-hydrogen", {
					images: [
						{
							path: "/tmp/huge.pdf",
							mediaType: "application/pdf",
							name: "huge.pdf",
							bytes: 20 * 1024 * 1024 + 1,
						},
					],
				}),
				() => {},
			),
			(error: unknown) => {
				assert.ok(error instanceof RunnerFailedError);
				assert.equal(
					error.failure.detail,
					imageSentences.overRunnerCap(
						"Antigravity CLI",
						"pdf",
						20 * 1024 * 1024,
					),
				);
				return true;
			},
		);
		assert.equal(spawned, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface ScriptedTurn {
	readonly lines: readonly string[];
	readonly code?: number;
	readonly stderr?: string;
}

interface CapturedCall {
	readonly args: readonly string[];
	readonly cwd: string;
	readonly input: string;
}

function scriptedTurns(turns: readonly ScriptedTurn[]) {
	const calls: CapturedCall[] = [];
	return {
		calls,
		run: async ({ args, cwd, input, onLine }: Parameters<CommandRun>[0]) => {
			const index = calls.length;
			calls.push({ args, cwd, input });
			const turn = turns[index];
			assert.ok(turn !== undefined, `unexpected invocation #${index + 1}`);
			for (const line of turn.lines) {
				onLine(line);
			}
			return { code: turn.code ?? 0, stderr: turn.stderr ?? "" };
		},
	};
}

function conversationArgOf(args: readonly string[]): string | undefined {
	const index = args.indexOf("--conversation");
	return index === -1 ? undefined : args[index + 1];
}

test("headless run resumes with --conversation after permission-denied empty success and preserves steps", async () => {
	const agy = scriptedTurns([
		{
			lines: [
				JSON.stringify({
					event: "init",
					conversation_id: "conv-1",
					init: { cwd: "/work/app" },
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
							parameters: { CommandLine: "curl https://example.com" },
							error: { type: "denied", message: "Permission denied" },
						},
					},
				}),
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "",
						conversation_id: "conv-1",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
		{
			lines: [
				JSON.stringify({
					event: "init",
					conversation_id: "conv-1",
					init: { cwd: "/work/app" },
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
							parameters: { CommandLine: "curl https://example.com" },
							error: { type: "denied", message: "Permission denied" },
						},
					},
				}),
				JSON.stringify({
					event: "step_update",
					step_update: {
						step_index: 7,
						state: "DONE",
						step_type: "tool",
						tool_name: "read_file",
						tool_info: {
							name: "read_file",
							parameters: { Path: "README.md" },
							output: "hello",
							error: null,
						},
					},
				}),
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response:
							"Checked README.md; could not run curl due to permissions.",
						conversation_id: "conv-1",
					},
				}),
			],
		},
	]);

	const steps: unknown[] = [];
	const reply = await createAntigravityRunner({ run: agy.run })(
		request(),
		(step) => steps.push(step),
	);

	assert.deepEqual(reply, {
		reply: "Checked README.md; could not run curl due to permissions.",
	});
	assert.equal(agy.calls.length, 2);
	assert.equal(conversationArgOf(agy.calls[0]?.args ?? []), undefined);
	assert.equal(agy.calls[0]?.input, taskText(request()));
	assert.equal(conversationArgOf(agy.calls[1]?.args ?? []), "conv-1");
	assert.match(agy.calls[1]?.input ?? "", /denied/i);
	assert.doesNotMatch(agy.calls[1]?.input ?? "", /do not call any more tools/i);
	assert.deepEqual(steps, [
		{
			kind: "tool",
			callId: "antigravity-4",
			tool: "run_command",
			summary: '{"CommandLine":"curl https://example.com"}',
		},
		{ kind: "tool-result", callId: "antigravity-4", ok: false },
		{
			kind: "tool",
			callId: "antigravity-7",
			tool: "read_file",
			summary: '{"Path":"README.md"}',
		},
		{ kind: "tool-result", callId: "antigravity-7", ok: true },
	]);
});

test("headless run resumes when pre-tool prose precedes a denied tool, but not when post-denial text already replied", async () => {
	const stale = scriptedTurns([
		{
			lines: [
				JSON.stringify({
					event: "step_update",
					conversation_id: "conv-stale",
					step_update: {
						step_index: 1,
						state: "ACTIVE",
						step_type: "agent_response",
						text_delta: "Let me run a check first.",
					},
				}),
				JSON.stringify({
					event: "step_update",
					step_update: {
						step_index: 2,
						state: "DONE",
						step_type: "tool",
						tool_name: "run_command",
						tool_info: {
							name: "run_command",
							parameters: { CommandLine: "uname -a" },
							error: "Permission denied",
						},
					},
				}),
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "Let me run a check first.",
						conversation_id: "conv-stale",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
		{
			lines: [
				JSON.stringify({
					event: "step_update",
					step_update: {
						step_index: 5,
						state: "ACTIVE",
						step_type: "agent_response",
						text_delta: "Could not run uname; summarized from workspace files.",
					},
				}),
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "Could not run uname; summarized from workspace files.",
						conversation_id: "conv-stale",
					},
				}),
			],
		},
	]);

	const staleReply = await createAntigravityRunner({ run: stale.run })(
		request(),
		() => {},
	);
	assert.deepEqual(staleReply, {
		reply: "Could not run uname; summarized from workspace files.",
	});
	assert.equal(stale.calls.length, 2);
	assert.equal(conversationArgOf(stale.calls[1]?.args ?? []), "conv-stale");

	const recovered = scriptedTurns([
		{
			lines: [
				JSON.stringify({
					event: "step_update",
					step_update: {
						step_index: 1,
						state: "DONE",
						step_type: "tool",
						tool_name: "run_command",
						tool_info: {
							name: "run_command",
							parameters: { CommandLine: "uname -a" },
							error: "Permission denied",
						},
					},
				}),
				JSON.stringify({
					event: "step_update",
					step_update: {
						step_index: 2,
						state: "ACTIVE",
						step_type: "agent_response",
						text_delta: "Handled after denial.",
					},
				}),
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "Handled after denial.",
						conversation_id: "conv-recovered",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
	]);

	const recoveredReply = await createAntigravityRunner({ run: recovered.run })(
		request(),
		() => {},
	);
	assert.deepEqual(recoveredReply, { reply: "Handled after denial." });
	assert.equal(recovered.calls.length, 1);
});

test("headless run bounds permission follow-ups and skips resume on non-zero exit, no denied_actions, or missing conversation_id", async () => {
	const repeatedDenial = scriptedTurns([
		{
			lines: [
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "",
						conversation_id: "conv-loop",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
		{
			lines: [
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "",
						conversation_id: "conv-loop",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
		{
			lines: [
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "",
						conversation_id: "conv-loop",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
	]);

	await assert.rejects(
		createAntigravityRunner({ run: repeatedDenial.run })(request(), () => {}),
		/Antigravity CLI 结束了，但没有写出回复/,
	);
	assert.equal(repeatedDenial.calls.length, 3);
	assert.equal(
		conversationArgOf(repeatedDenial.calls[1]?.args ?? []),
		"conv-loop",
	);
	assert.equal(
		conversationArgOf(repeatedDenial.calls[2]?.args ?? []),
		"conv-loop",
	);
	assert.doesNotMatch(
		repeatedDenial.calls[1]?.input ?? "",
		/do not call any more tools/i,
	);
	assert.match(
		repeatedDenial.calls[2]?.input ?? "",
		/do not call any more tools/i,
	);

	const nonZero = scriptedTurns([
		{
			code: 1,
			stderr: "process failed",
			lines: [
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "",
						conversation_id: "conv-nonzero",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
	]);
	await assert.rejects(
		createAntigravityRunner({ run: nonZero.run })(request(), () => {}),
		/退出码 1/,
	);
	assert.equal(nonZero.calls.length, 1);

	const noDeniedActions = scriptedTurns([
		{
			lines: [
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "",
						conversation_id: "conv-empty",
					},
				}),
			],
		},
	]);
	await assert.rejects(
		createAntigravityRunner({ run: noDeniedActions.run })(request(), () => {}),
		/Antigravity CLI 结束了，但没有写出回复/,
	);
	assert.equal(noDeniedActions.calls.length, 1);

	const missingConversation = scriptedTurns([
		{
			lines: [
				JSON.stringify({
					event: "result",
					result: {
						status: "SUCCESS",
						response: "",
						denied_actions: [{ action: "command", display_name: "Bash" }],
					},
				}),
			],
		},
	]);
	await assert.rejects(
		createAntigravityRunner({ run: missingConversation.run })(
			request(),
			() => {},
		),
		/Antigravity CLI 结束了，但没有写出回复/,
	);
	assert.equal(missingConversation.calls.length, 1);
});
