import { basename } from "node:path";
import { z } from "zod";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import { cursorPermissionsOf } from "../../../packages/contract/src/permissions.ts";
import type { AgentRunner, RunRequest } from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import {
	type CliRunnerOptions,
	type CommandResult,
	clipSummary,
	finishCli,
	isMissingCommand,
	launchOutsideWorkspace,
	readCommandText,
	resolveCursorCommand,
	runCommand,
	taskText,
} from "./command.ts";
import { blockedLaunchRoots } from "./confine.ts";

const TextBlock = z.object({ type: z.literal("text"), text: z.string() });

const CursorLine = z.object({
	type: z.string(),
	subtype: z.string().optional(),
	is_error: z.boolean().optional(),
	result: z.string().optional(),
	call_id: z.string().optional(),
	tool_call: z.record(z.string(), z.unknown()).optional(),
	message: z.object({ content: z.array(z.unknown()).optional() }).optional(),
	timestamp_ms: z.number().optional(),
	model_call_id: z.string().optional(),
});

const FunctionCall = z.object({
	name: z.string(),
	arguments: z.string().optional(),
});

const summaryKeys = ["path", "command", "query", "pattern", "url", "file_path"];

const firstString = (args: Record<string, unknown>) => {
	for (const key of summaryKeys) {
		const value = args[key];
		if (typeof value === "string" && value.trim() !== "") return value;
	}
	return "";
};

const toolName = (key: string) => {
	const raw = key.endsWith("ToolCall") ? key.slice(0, -"ToolCall".length) : key;
	return raw === "" ? key : `${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
};

const describeTool = (
	toolCall: Record<string, unknown>,
): { tool: string; summary: string; ok: boolean | undefined } | undefined => {
	const parsed = FunctionCall.safeParse(toolCall.function);
	if (parsed.success) {
		return {
			tool: parsed.data.name,
			summary: clipSummary(parsed.data.arguments ?? ""),
			ok: undefined,
		};
	}
	for (const [key, value] of Object.entries(toolCall)) {
		if (
			!key.endsWith("ToolCall") ||
			value === null ||
			typeof value !== "object"
		) {
			continue;
		}
		const body = value as { args?: unknown; result?: unknown };
		const args =
			body.args !== null && typeof body.args === "object"
				? (body.args as Record<string, unknown>)
				: {};
		let ok: boolean | undefined;
		if (body.result !== null && typeof body.result === "object") {
			const result = body.result as Record<string, unknown>;
			if ("success" in result) ok = true;
			else if ("error" in result || "failure" in result) ok = false;
		}
		return { tool: toolName(key), summary: clipSummary(firstString(args)), ok };
	}
	return undefined;
};

const noteText = (content: readonly unknown[] | undefined) =>
	(content ?? [])
		.flatMap((block) => {
			const text = TextBlock.safeParse(block);
			return text.success && text.data.text.trim() !== ""
				? [text.data.text.trim()]
				: [];
		})
		.join("\n");

export const createCursorTranscript = () => {
	let reply = "";
	let failure: string | undefined;
	let sequence = 0;
	const opened = new Set<string>();
	const push = (line: string): RunStep[] => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return [];
		}
		const event = CursorLine.safeParse(parsed);
		if (!event.success) return [];
		switch (event.data.type) {
			case "assistant": {
				if (event.data.timestamp_ms !== undefined) return [];
				const text = noteText(event.data.message?.content);
				return text === "" ? [] : [{ kind: "note", text }];
			}
			case "tool_call": {
				const described = describeTool(event.data.tool_call ?? {});
				if (described === undefined) return [];
				sequence += 1;
				const callId = event.data.call_id ?? `cursor-${sequence}`;
				if (event.data.subtype === "started") {
					opened.add(callId);
					return [
						{
							kind: "tool",
							callId,
							tool: described.tool,
							summary: described.summary,
						},
					];
				}
				if (event.data.subtype !== "completed") return [];
				const steps: RunStep[] = [];
				if (!opened.has(callId)) {
					steps.push({
						kind: "tool",
						callId,
						tool: described.tool,
						summary: described.summary,
					});
				}
				steps.push({
					kind: "tool-result",
					callId,
					ok: described.ok !== false,
				});
				return steps;
			}
			case "result": {
				if (event.data.subtype === "success" && event.data.is_error !== true) {
					reply = event.data.result ?? "";
					return [];
				}
				failure = event.data.result?.trim() || "Cursor 这次运行失败了。";
				return [];
			}
			default:
				return [];
		}
	};
	return {
		push,
		finish: (): { reply?: string; error?: string } => {
			if (failure !== undefined) return { error: failure };
			if (reply.trim() === "") {
				return { error: "Cursor 结束了，但没有写出回复。" };
			}
			return { reply };
		},
	};
};

// This version does not show or save Cursor effort or Fast, and it does
// not pass them. The run passes only the base model id. A later version
// can pass them with an official model id. Do not invent a hyphen or
// bracket id, and do not add a separate flag.
export const cursorModelArgument = (model: RunRequest["model"]): string =>
	model;

export const cursorArgs = (request: RunRequest): string[] => {
	const permissions = cursorPermissionsOf(request.permissions);
	return [
		"--print",
		"--trust",
		"--output-format",
		"stream-json",
		"--sandbox",
		permissions.sandbox,
		...(permissions.force ? ["--force"] : []),
		"--model",
		cursorModelArgument(request.model),
		...(request.images ?? []).flatMap((image) => ["--image", image.path]),
	];
};

export const createCursorRunner =
	({
		command = "agent",
		run = runCommand,
		env,
		pathBase,
		childrenDir,
	}: CliRunnerOptions = {}): AgentRunner =>
	async (request, emit) => {
		const transcript = createCursorTranscript();
		let outcome: CommandResult;
		try {
			const childEnv = env ?? process.env;
			const base = pathBase ?? request.workspace.rootPath;
			const blocked = blockedLaunchRoots(
				request.workspace.rootPath,
				request.workspace.scratchDir,
			);
			const resolved =
				run === runCommand &&
				(command === "agent" || command === "cursor-agent")
					? await resolveCursorCommand(base, childEnv, blocked, (path) =>
							readCommandText(path, ["--version"], base, childEnv, 8_000),
						)
					: undefined;
			if (resolved?.kind === "blocked") {
				throw new RunnerFailedError({
					reason: "agent",
					detail:
						"PATH 上先找到的 agent 在工作目录或 Agent 的临时目录里，Pupa 不会运行它。请把 Cursor 装到这些目录以外，然后再 @ 它一次。",
				});
			}
			if (resolved?.kind === "missing") {
				const missing = new Error(`spawn ${command} ENOENT`);
				(missing as NodeJS.ErrnoException).code = "ENOENT";
				throw missing;
			}
			if (resolved?.kind === "timeout") {
				throw new RunnerFailedError({
					reason: "agent",
					detail: `检查 Cursor 超时了。${basename(resolved.path)} --version 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。`,
				});
			}
			const launch =
				run === runCommand
					? launchOutsideWorkspace(
							resolved?.kind === "found" ? resolved.path : command,
							request.workspace.rootPath,
							childEnv,
							"Cursor",
							pathBase,
							request.workspace.scratchDir,
						)
					: undefined;
			outcome = await run({
				command: launch?.command ?? command,
				args: cursorArgs(request),
				cwd: request.workspace.rootPath,
				input: taskText(request),
				signal: request.signal,
				env: launch?.env,
				blocked: launch?.blocked,
				childrenDir,
				onLine: (line) => {
					for (const step of transcript.push(line)) emit(step);
				},
			});
		} catch (error) {
			if (isMissingCommand(error)) {
				throw new RunnerFailedError({
					reason: "agent",
					detail: `这台电脑上找不到 Cursor（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
				});
			}
			throw error;
		}
		if (request.signal.aborted) {
			throw request.signal.reason ?? new Error("aborted");
		}
		return finishCli("Cursor", transcript.finish(), outcome);
	};
