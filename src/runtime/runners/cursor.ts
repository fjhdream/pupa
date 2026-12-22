import { z } from "zod";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import { isImageMediaType } from "../../../packages/contract/src/images.ts";
import { cursorPermissionsOf } from "../../../packages/contract/src/permissions.ts";
import { ownerToolName, ownerToolServer } from "../owner-tool.ts";
import {
	type AgentRunner,
	assertRunnerAttachments,
	type RunRequest,
} from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import { type AcpSpawn, acpContentBlocks, runAcpSession } from "./acp.ts";
import {
	type CliRunnerOptions,
	type CommandResult,
	clipSummary,
	finishCli,
	isMissingCommand,
	launchOutsideWorkspace,
	runCommand,
	taskText,
} from "./command.ts";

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
	result: z.unknown().optional(),
});

const resultOk = (value: unknown): boolean | undefined => {
	if (value === null || typeof value !== "object") return undefined;
	const result = value as Record<string, unknown>;
	if ("success" in result) return true;
	if (
		"error" in result ||
		"failure" in result ||
		"spawnError" in result ||
		"rejected" in result
	) {
		return false;
	}
	return undefined;
};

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
			ok: resultOk(parsed.data.result),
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
		return {
			tool: toolName(key),
			summary: clipSummary(firstString(args)),
			ok: resultOk(body.result),
		};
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
				failure = event.data.result?.trim() || "Grok CLI 这次运行失败了。";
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
				return { error: "Grok CLI 结束了，但没有写出回复。" };
			}
			return { reply };
		},
	};
};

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
		request.model,
		...(request.images ?? []).flatMap((image) => ["--image", image.path]),
	];
};

// Grok names an MCP tool `server__tool` and calls it through its own
// `use_tool`. A second `__` is not allowed, so this names one tool only. A
// server that the workspace defines under the same name loses to the one Pupa
// passes in `session/new`.
const ownerToolKey = `${ownerToolServer}__${ownerToolName}`;

const OwnerToolPermission = z.object({
	toolCall: z.object({
		rawInput: z.object({
			variant: z.literal("UseTool"),
			tool_name: z.literal(ownerToolKey),
		}),
	}),
});

function asksForOwnerTool(params: unknown): boolean {
	return OwnerToolPermission.safeParse(params).success;
}

const GrokToolUpdate = z.object({
	update: z.looseObject({
		toolCallId: z.string(),
		title: z.string().optional(),
		status: z.string().optional(),
		rawInput: z
			.looseObject({
				tool_name: z.string().optional(),
				query: z.string().optional(),
				command: z.string().optional(),
				target_file: z.string().optional(),
			})
			.optional(),
		rawOutput: z.object({ exit_code: z.number().optional() }).optional(),
	}),
});

type GrokToolCall = z.infer<typeof GrokToolUpdate>["update"];

function concernsOwnerTool({ title, rawInput }: GrokToolCall): boolean {
	return (
		(title === "use_tool" && rawInput?.tool_name === ownerToolKey) ||
		(title === "search_tool" &&
			[ownerToolServer, ownerToolName].some((name) =>
				rawInput?.query?.includes(name),
			))
	);
}

// Keeps the transcript of an ACP run the same as that of a `--print` run: the
// same names for a command and a file read, and a command that exits with an
// error is a failed step, which ACP calls completed. The owner tool is left
// out, because the machine program puts its own step for it there.
function createPrintLikeUpdates(): (params: unknown) => unknown {
	const hidden = new Set<string>();
	return (params) => {
		const parsed = GrokToolUpdate.safeParse(params);
		if (!parsed.success) return params;
		const { update } = parsed.data;
		if (concernsOwnerTool(update)) hidden.add(update.toolCallId);
		if (hidden.has(update.toolCallId)) return undefined;
		const { title, status, rawInput, rawOutput } = update;
		const exitCode = rawOutput?.exit_code ?? 0;
		return {
			update: {
				...update,
				...(title === "run_terminal_command" && {
					name: "Shell",
					title: rawInput?.command,
				}),
				...(title === "read_file" && {
					name: "Read",
					title: rawInput?.target_file,
				}),
				...(status === "completed" && exitCode !== 0 && { status: "failed" }),
			},
		};
	};
}

// Grok sends loopback requests to the proxy too unless told not to.
function withoutProxyFor(
	hostname: string,
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const set = ["NO_PROXY", "no_proxy"].filter((name) => env[name]);
	const names = set.length === 0 ? ["NO_PROXY"] : set;
	return {
		...env,
		...Object.fromEntries(
			names.map((name) => [
				name,
				env[name] ? `${env[name]},${hostname}` : hostname,
			]),
		),
	};
}

export const cursorAcpArgs = (request: RunRequest): string[] => {
	const permissions = cursorPermissionsOf(request.permissions);
	return [
		// `--print` trusts the folder, which loads its AGENTS.md and skills. A run
		// that moves to ACP for the owner tool keeps that.
		...(request.ownerTool === undefined ? [] : ["--trust"]),
		"agent",
		"--no-leader",
		"--model",
		request.model,
		...(permissions.force ? ["--always-approve"] : []),
		"stdio",
	];
};

type CursorRunnerOptions = CliRunnerOptions & {
	acpSpawn?: AcpSpawn;
};

export const createCursorRunner =
	({
		command = "grok",
		run = runCommand,
		env,
		pathBase,
		childrenDir,
		acpSpawn,
	}: CursorRunnerOptions = {}): AgentRunner =>
	async (request, emit) => {
		const images = request.images ?? [];
		assertRunnerAttachments("cursor", request.model, "Grok CLI", images);
		const { ownerTool } = request;
		// `--print` has no flag for an MCP server.
		const needsAcp =
			ownerTool !== undefined ||
			images.some(
				(item) =>
					item.delivery === "native-link" || !isImageMediaType(item.mediaType),
			);
		if (needsAcp) {
			const permissions = cursorPermissionsOf(request.permissions);
			try {
				const launch =
					acpSpawn === undefined
						? launchOutsideWorkspace(
								command,
								request.workspace.rootPath,
								env ?? process.env,
								"Grok CLI",
								pathBase,
								request.workspace.scratchDir,
							)
						: undefined;
				const acpEnv: NodeJS.ProcessEnv = {
					...(launch?.env ?? env ?? process.env),
				};
				if (permissions.sandbox === "disabled") {
					delete acpEnv.GROK_SANDBOX;
				} else {
					acpEnv.GROK_SANDBOX = "workspace";
				}
				return await runAcpSession({
					program: "Grok CLI",
					command: launch?.command ?? command,
					args: cursorAcpArgs(request),
					cwd: request.workspace.rootPath,
					env:
						ownerTool === undefined
							? acpEnv
							: withoutProxyFor(new URL(ownerTool.url).hostname, acpEnv),
					blocked: launch?.blocked,
					signal: request.signal,
					childrenDir,
					prompt: acpContentBlocks(taskText(request), images),
					emit,
					...(ownerTool === undefined
						? {}
						: {
								mcpServers: [
									{
										type: "http",
										name: ownerToolServer,
										url: ownerTool.url,
										headers: [],
									},
								],
								allowsPermission: asksForOwnerTool,
								reviseUpdate: createPrintLikeUpdates(),
							}),
					spawn: acpSpawn,
				});
			} catch (error) {
				if (isMissingCommand(error)) {
					throw new RunnerFailedError({
						reason: "agent",
						detail: `这台电脑上找不到 Grok CLI（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
					});
				}
				throw error;
			}
		}
		const transcript = createCursorTranscript();
		let outcome: CommandResult;
		try {
			const launch =
				run === runCommand
					? launchOutsideWorkspace(
							command,
							request.workspace.rootPath,
							env ?? process.env,
							"Grok CLI",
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
					detail: `这台电脑上找不到 Grok CLI（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
				});
			}
			throw error;
		}
		if (request.signal.aborted) {
			throw request.signal.reason ?? new Error("aborted");
		}
		return finishCli("Grok CLI", transcript.finish(), outcome);
	};
