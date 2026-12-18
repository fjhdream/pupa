import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import {
	type AcpSpawn,
	type AcpTransport,
	acpContentBlocks,
	configOptionValues,
	runAcpSession,
} from "./acp.ts";

const makeMockAcp = (
	onRequest: (
		message: Record<string, unknown>,
		reply: (msg: Record<string, unknown>) => void,
	) => void,
): {
	spawn: AcpSpawn;
	sent: Record<string, unknown>[];
	spawned: {
		command: string;
		args: readonly string[];
		cwd: string;
		env?: NodeJS.ProcessEnv;
	}[];
	closed: () => boolean;
} => {
	const sent: Record<string, unknown>[] = [];
	const spawned: {
		command: string;
		args: readonly string[];
		cwd: string;
		env?: NodeJS.ProcessEnv;
	}[] = [];
	let isClosed = false;
	const spawn: AcpSpawn = ({ command, args, cwd, env }) => {
		spawned.push({ command, args, cwd, env });
		let messageHandler: ((msg: unknown) => void) | undefined;
		const transport: AcpTransport = {
			send: (message) => {
				sent.push(message);
				queueMicrotask(() => {
					if (isClosed) return;
					onRequest(message, (msg) => {
						if (!isClosed) messageHandler?.(msg);
					});
				});
			},
			onMessage: (handler) => {
				messageHandler = handler;
			},
			onExit: () => {},
			close: () => {
				isClosed = true;
			},
		};
		return transport;
	};
	return { spawn, sent, spawned, closed: () => isClosed };
};

test("acpContentBlocks serializes all 5 modalities natively", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-acp-blocks-"));
	try {
		const img = join(dir, "pic.png");
		const pdf = join(dir, "doc.pdf");
		const wav = join(dir, "clip.wav");
		const mp4 = join(dir, "demo.mp4");
		const md = join(dir, "notes.md");
		writeFileSync(img, Buffer.from([1, 2, 3]));
		writeFileSync(pdf, Buffer.from("%PDF-1.7"));
		writeFileSync(wav, Buffer.from("RIFF....WAVE"));
		writeFileSync(mp4, Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70]));
		writeFileSync(md, "# Hello\nWorld", "utf8");

		const blocks = acpContentBlocks("Inspect these.", [
			{ path: img, mediaType: "image/png", name: "pic.png" },
			{ path: pdf, mediaType: "application/pdf", name: "doc.pdf" },
			{ path: wav, mediaType: "audio/wav", name: "clip.wav" },
			{ path: mp4, mediaType: "video/mp4", name: "demo.mp4" },
			{ path: md, mediaType: "text/markdown", name: "notes.md" },
		]);
		assert.deepEqual(blocks, [
			{ type: "text", text: "Inspect these." },
			{
				type: "image",
				mimeType: "image/png",
				data: Buffer.from([1, 2, 3]).toString("base64"),
			},
			{
				type: "resource",
				resource: {
					uri: "file:///attachments/doc.pdf",
					mimeType: "application/pdf",
					blob: Buffer.from("%PDF-1.7").toString("base64"),
				},
			},
			{
				type: "audio",
				mimeType: "audio/wav",
				data: Buffer.from("RIFF....WAVE").toString("base64"),
			},
			{
				type: "resource",
				resource: {
					uri: "file:///attachments/demo.mp4",
					mimeType: "video/mp4",
					blob: Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70]).toString(
						"base64",
					),
				},
			},
			{
				type: "resource",
				resource: {
					uri: "file:///attachments/notes.md",
					mimeType: "text/markdown",
					text: "# Hello\nWorld",
				},
			},
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("acpContentBlocks emits resource_link with file:// URI and zero base64 for native-link attachments", () => {
	const linkedPath = join(tmpdir(), "inbox", "chat-assets", "img_1-spec.pdf");
	const blocks = acpContentBlocks("Read the spec.", [
		{
			path: linkedPath,
			mediaType: "application/pdf",
			name: "spec.pdf",
			bytes: 15 * 1024 * 1024,
			delivery: "native-link",
		},
	]);
	assert.deepEqual(blocks, [
		{ type: "text", text: "Read the spec." },
		{
			type: "resource_link",
			uri: pathToFileURL(linkedPath).href,
			name: "spec.pdf",
			mimeType: "application/pdf",
		},
	]);
});

test("runAcpSession completes handshake, maps tools, rejects permissions, and returns reply", async () => {
	const steps: RunStep[] = [];
	const mock = makeMockAcp((msg, reply) => {
		if (msg.method === "initialize") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
		} else if (msg.method === "session/new") {
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: "sess-1",
					configOptions: [
						{
							id: "thought_level",
							options: [
								{ value: "low" },
								{ group: "more", options: [{ value: "high" }] },
							],
						},
					],
				},
			});
		} else if (msg.method === "session/set_config_option") {
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					configOptions: [
						{
							id: "thought_level",
							options: [{ value: "low" }, { value: "high" }],
						},
					],
				},
			});
		} else if (msg.method === "session/prompt") {
			reply({
				jsonrpc: "2.0",
				id: 99,
				method: "session/request_permission",
				params: {
					options: [
						{ optionId: "allow-1", kind: "allow_once" },
						{ optionId: "deny-1", kind: "reject_once" },
					],
				},
			});
			reply({
				jsonrpc: "2.0",
				id: 100,
				method: "fs/read_text_file",
				params: {},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-1",
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-1",
						kind: "read",
						title: "README.md",
						status: "in_progress",
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-1",
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "tc-1",
						status: "completed",
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-1",
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-2",
						title: "shell",
						rawInput: { cmd: "rm -rf /" },
						status: "failed",
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-1",
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-3",
						name: "read_file",
						args: { Path: "hello.txt" },
						status: "DONE",
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-1",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "Hello " },
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-1",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: [{ type: "text", text: "world." }],
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn" },
			});
		}
	});

	const seenOptions: string[] = [];
	const result = await runAcpSession({
		program: "Test ACP",
		command: "fake-acp",
		args: ["acp", "--stdio"],
		cwd: "/work/app",
		signal: new AbortController().signal,
		sessionMeta: { custom: true },
		prompt: [{ type: "text", text: "Hi" }],
		emit: (step) => steps.push(step),
		configureSession: async ({ configOptions, setConfigOption }) => {
			seenOptions.push(...configOptionValues(configOptions, "thought_level"));
			await setConfigOption("thought_level", "high");
		},
		spawn: mock.spawn,
	});

	assert.deepEqual(result, { reply: "Hello world." });
	assert.deepEqual(seenOptions, ["low", "high"]);
	assert.deepEqual(steps, [
		{ kind: "tool", callId: "tc-1", tool: "read", summary: "README.md" },
		{ kind: "tool-result", callId: "tc-1", ok: true },
		{
			kind: "tool",
			callId: "tc-2",
			tool: "shell",
			summary: '{"cmd":"rm -rf /"}',
		},
		{ kind: "tool-result", callId: "tc-2", ok: false },
		{
			kind: "tool",
			callId: "tc-3",
			tool: "read_file",
			summary: '{"Path":"hello.txt"}',
		},
		{ kind: "tool-result", callId: "tc-3", ok: true },
	]);
	const permissionReply = mock.sent.find((msg) => msg.id === 99);
	assert.deepEqual(permissionReply, {
		jsonrpc: "2.0",
		id: 99,
		result: { outcome: { outcome: "selected", optionId: "deny-1" } },
	});
	const unsupportedReply = mock.sent.find((msg) => msg.id === 100);
	assert.equal(
		(unsupportedReply?.error as { code?: number } | undefined)?.code,
		-32601,
	);
	assert.equal(mock.closed(), true);
});

test("runAcpSession communicates with a real stdio subprocess and honors AbortSignal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-acp-proc-"));
	try {
		const fakeServer = `
			const rl = require("node:readline").createInterface({ input: process.stdin });
			rl.on("line", (line) => {
				const msg = JSON.parse(line);
				if (msg.method === "initialize") {
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
				} else if (msg.method === "session/new") {
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "real-1" } }) + "\\n");
				} else if (msg.method === "session/prompt") {
					const payload = msg.params.prompt[0].text;
					if (payload === "HANG") return;
					process.stdout.write("non-json diagnostic line\\n");
					process.stdout.write(JSON.stringify({
						jsonrpc: "2.0",
						method: "session/update",
						params: {
							sessionId: "real-1",
							update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + payload } }
						}
					}) + "\\n");
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
				}
			});
		`;
		const ok = await runAcpSession({
			program: "Node ACP",
			command: process.execPath,
			args: ["-e", fakeServer],
			cwd: dir,
			signal: new AbortController().signal,
			childrenDir: dir,
			prompt: [{ type: "text", text: "x".repeat(40_000) }],
			emit: () => {},
		});
		assert.equal(ok.reply, `echo:${"x".repeat(40_000)}`);

		const abort = new AbortController();
		setTimeout(() => abort.abort(new Error("user cancelled")), 100);
		await assert.rejects(
			runAcpSession({
				program: "Node ACP",
				command: process.execPath,
				args: ["-e", fakeServer],
				cwd: dir,
				signal: abort.signal,
				childrenDir: dir,
				prompt: [{ type: "text", text: "HANG" }],
				emit: () => {},
			}),
			/user cancelled/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface PromptBlock {
	readonly type?: string;
	readonly text?: string;
}

interface PromptParams {
	readonly sessionId?: string;
	readonly prompt?: readonly PromptBlock[];
}

function promptTextOf(message: Record<string, unknown>): string {
	const params = message.params as PromptParams | undefined;
	return params?.prompt?.map((block) => block.text ?? "").join("") ?? "";
}

test("runAcpSession sends a follow-up prompt on the same session after permission rejection ends a turn without post-rejection text", async () => {
	const steps: RunStep[] = [];
	let promptTurn = 0;
	const mock = makeMockAcp((msg, reply) => {
		if (msg.method === "initialize") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
		} else if (msg.method === "session/new") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-perm" } });
		} else if (msg.method === "session/prompt") {
			promptTurn += 1;
			if (promptTurn === 1) {
				reply({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: "sess-perm",
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: "Let me run a command first." },
						},
					},
				});
				reply({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: "sess-perm",
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "tc-denied",
							name: "bash",
							rawInput: { cmd: "git push" },
							status: "in_progress",
						},
					},
				});
				reply({
					jsonrpc: "2.0",
					id: 201,
					method: "session/request_permission",
					params: {
						options: [
							{ optionId: "allow-1", kind: "allow_once" },
							{ optionId: "deny-1", kind: "reject_once" },
						],
					},
				});
				reply({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: "sess-perm",
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "tc-denied",
							status: "cancelled",
						},
					},
				});
				reply({
					jsonrpc: "2.0",
					id: msg.id,
					result: { stopReason: "end_turn" },
				});
				return;
			}
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-perm",
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-denied",
						status: "cancelled",
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-perm",
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-read",
						name: "read_file",
						args: { Path: "package.json" },
						status: "completed",
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-perm",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: "Push was denied; I checked package.json instead.",
						},
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn" },
			});
		}
	});

	const result = await runAcpSession({
		program: "Test ACP",
		command: "fake-acp",
		args: ["acp", "--stdio"],
		cwd: "/work/app",
		signal: new AbortController().signal,
		prompt: [{ type: "text", text: "Ship it" }],
		emit: (step) => steps.push(step),
		spawn: mock.spawn,
	});

	assert.deepEqual(result, {
		reply: "Push was denied; I checked package.json instead.",
	});
	const prompts = mock.sent.filter((msg) => msg.method === "session/prompt");
	assert.equal(prompts.length, 2);
	assert.equal(
		(prompts[0]?.params as PromptParams | undefined)?.sessionId,
		"sess-perm",
	);
	assert.equal(
		(prompts[1]?.params as PromptParams | undefined)?.sessionId,
		"sess-perm",
	);
	assert.match(promptTextOf(prompts[1] ?? {}), /denied/i);
	assert.doesNotMatch(
		promptTextOf(prompts[1] ?? {}),
		/do not call any more tools/i,
	);
	assert.deepEqual(steps, [
		{
			kind: "tool",
			callId: "tc-denied",
			tool: "bash",
			summary: '{"cmd":"git push"}',
		},
		{ kind: "tool-result", callId: "tc-denied", ok: false },
		{
			kind: "tool",
			callId: "tc-read",
			tool: "read_file",
			summary: '{"Path":"package.json"}',
		},
		{ kind: "tool-result", callId: "tc-read", ok: true },
	]);

	let emptyTurn = 0;
	const emptyFirst = makeMockAcp((msg, reply) => {
		if (msg.method === "initialize") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
		} else if (msg.method === "session/new") {
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: { sessionId: "sess-empty" },
			});
		} else if (msg.method === "session/prompt") {
			emptyTurn += 1;
			if (emptyTurn === 1) {
				reply({
					jsonrpc: "2.0",
					id: 301,
					method: "session/request_permission",
					params: {
						options: [{ optionId: "deny-1", kind: "reject_once" }],
					},
				});
				reply({
					jsonrpc: "2.0",
					id: msg.id,
					result: { stopReason: "end_turn" },
				});
				return;
			}
			reply({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "sess-empty",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "Recovered on turn 2." },
					},
				},
			});
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn" },
			});
		}
	});
	const emptyResult = await runAcpSession({
		program: "Test ACP",
		command: "fake-acp",
		args: ["acp", "--stdio"],
		cwd: "/work/app",
		signal: new AbortController().signal,
		prompt: [{ type: "text", text: "Run check" }],
		emit: () => {},
		spawn: emptyFirst.spawn,
	});
	assert.deepEqual(emptyResult, { reply: "Recovered on turn 2." });
});

test("runAcpSession bounds permission follow-ups and throws empty-reply error when no text is ever produced", async () => {
	let permissionId = 400;
	const repeated = makeMockAcp((msg, reply) => {
		if (msg.method === "initialize") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
		} else if (msg.method === "session/new") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-loop" } });
		} else if (msg.method === "session/prompt") {
			permissionId += 1;
			reply({
				jsonrpc: "2.0",
				id: permissionId,
				method: "session/request_permission",
				params: {
					options: [{ optionId: "deny-1", kind: "reject_once" }],
				},
			});
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn" },
			});
		}
	});

	await assert.rejects(
		runAcpSession({
			program: "Test ACP",
			command: "fake-acp",
			args: ["acp", "--stdio"],
			cwd: "/work/app",
			signal: new AbortController().signal,
			prompt: [{ type: "text", text: "Try tool" }],
			emit: () => {},
			spawn: repeated.spawn,
		}),
		/Test ACP 结束了，但没有写出回复/,
	);

	const prompts = repeated.sent.filter(
		(msg) => msg.method === "session/prompt",
	);
	assert.equal(prompts.length, 3);
	assert.doesNotMatch(
		promptTextOf(prompts[1] ?? {}),
		/do not call any more tools/i,
	);
	assert.match(promptTextOf(prompts[2] ?? {}), /do not call any more tools/i);

	const noPermission = makeMockAcp((msg, reply) => {
		if (msg.method === "initialize") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
		} else if (msg.method === "session/new") {
			reply({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-none" } });
		} else if (msg.method === "session/prompt") {
			reply({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn" },
			});
		}
	});

	await assert.rejects(
		runAcpSession({
			program: "Test ACP",
			command: "fake-acp",
			args: ["acp", "--stdio"],
			cwd: "/work/app",
			signal: new AbortController().signal,
			prompt: [{ type: "text", text: "Say hi" }],
			emit: () => {},
			spawn: noPermission.spawn,
		}),
		/Test ACP 结束了，但没有写出回复/,
	);
	assert.equal(
		noPermission.sent.filter((msg) => msg.method === "session/prompt").length,
		1,
	);
});
