import { z } from "zod";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import { antigravityPermissionsOf } from "../../../packages/contract/src/permissions.ts";
import {
	type AgentRunner,
	assertRunnerAttachments,
	type RunRequest,
} from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import {
	type AcpSpawn,
	acpContentBlocks,
	configOptionValues,
	MAX_PERMISSION_FOLLOW_UPS,
	permissionDeniedFollowUpPrompt,
	runAcpSession,
} from "./acp.ts";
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

const ToolInfo = z.object({
	name: z.string().optional(),
	parameters: z.unknown().optional(),
	output: z.unknown().optional(),
	error: z.unknown().optional(),
});

const StepUpdate = z.object({
	step_index: z.number().optional(),
	state: z.string().optional(),
	step_type: z.string().optional(),
	text_delta: z.string().optional(),
	tool_name: z.string().optional(),
	tool_info: ToolInfo.optional(),
});

const DeniedAction = z.object({
	action: z.string().optional(),
	display_name: z.string().optional(),
});

const ResultBody = z.object({
	status: z.string().optional(),
	response: z.string().optional(),
	error: z.unknown().optional(),
	conversation_id: z.string().optional(),
	denied_actions: z.array(DeniedAction).optional(),
});

// Headless stream-json names the line with `event` and nests the payload.
// https://antigravity.google/docs/cli/headless/
const AntigravityLine = z.object({
	event: z.string(),
	conversation_id: z.string().optional(),
	step_update: StepUpdate.optional(),
	result: ResultBody.optional(),
});

export type AntigravityTurnOutcome =
	| { kind: "reply"; reply: string }
	| {
			kind: "permission-interrupted";
			conversationId?: string;
			fallbackReply?: string;
	  }
	| { kind: "error"; error: string };

const emptyReply = "Antigravity CLI 结束了，但没有写出回复。";
const failedRun = "Antigravity CLI 这次运行失败了。";

const toolFailed = (error: unknown) => {
	if (error === undefined || error === null || error === false) return false;
	if (typeof error === "string") return error.trim() !== "";
	return true;
};

const parameterSummary = (parameters: unknown) => {
	if (typeof parameters === "string") return clipSummary(parameters);
	if (parameters === undefined) return "";
	try {
		return clipSummary(JSON.stringify(parameters));
	} catch {
		return "";
	}
};

const errorText = (value: unknown): string | undefined => {
	if (typeof value === "string" && value.trim() !== "") return value.trim();
	if (
		value !== null &&
		typeof value === "object" &&
		"message" in value &&
		typeof value.message === "string" &&
		value.message.trim() !== ""
	) {
		return value.message.trim();
	}
	return undefined;
};

function nonEmptyString(value: string | undefined): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

function turnToCliResult(turn: AntigravityTurnOutcome): {
	reply?: string;
	error?: string;
} {
	switch (turn.kind) {
		case "reply":
			return { reply: turn.reply };
		case "error":
			return { error: turn.error };
		case "permission-interrupted":
			return turn.fallbackReply !== undefined
				? { reply: turn.fallbackReply }
				: { error: emptyReply };
		default: {
			const _exhaustive: never = turn;
			return _exhaustive;
		}
	}
}

export const createAntigravityTranscript = () => {
	let reply = "";
	let failure: string | undefined;
	let deniedCount = 0;
	let toolErrorAfterResponseText = false;
	let sequence = 0;
	let conversationId: string | undefined;
	const opened = new Set<string>();
	function beginTurn() {
		reply = "";
		failure = undefined;
		deniedCount = 0;
		toolErrorAfterResponseText = false;
	}
	function finishTurn(): AntigravityTurnOutcome {
		if (failure !== undefined) {
			return { kind: "error", error: failure };
		}
		if (
			deniedCount > 0 &&
			(reply.trim() === "" || toolErrorAfterResponseText)
		) {
			return {
				kind: "permission-interrupted",
				...(conversationId === undefined ? {} : { conversationId }),
				...(reply.trim() === "" ? {} : { fallbackReply: reply }),
			};
		}
		if (reply.trim() === "") {
			return { kind: "error", error: emptyReply };
		}
		return { kind: "reply", reply };
	}
	const push = (line: string): RunStep[] => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return [];
		}
		const event = AntigravityLine.safeParse(parsed);
		if (!event.success) return [];
		const lineConversationId = nonEmptyString(event.data.conversation_id);
		if (lineConversationId !== undefined) {
			conversationId = lineConversationId;
		}
		if (event.data.event === "init") return [];
		if (event.data.event === "step_update") {
			const step = event.data.step_update;
			if (step?.step_type === "agent_response") {
				if (
					typeof step.text_delta === "string" &&
					step.text_delta.trim() !== ""
				) {
					toolErrorAfterResponseText = false;
				}
				return [];
			}
			if (step?.step_type !== "tool") return [];
			if (step.state === "ACTIVE") return [];
			sequence += 1;
			const callId = `antigravity-${step.step_index ?? sequence}`;
			if (opened.has(callId)) return [];
			opened.add(callId);
			const info = step.tool_info;
			const failed = toolFailed(info?.error);
			if (failed) {
				toolErrorAfterResponseText = true;
			}
			const tool = info?.name || step.tool_name || "tool";
			return [
				{
					kind: "tool",
					callId,
					tool,
					summary: parameterSummary(info?.parameters),
				},
				{
					kind: "tool-result",
					callId,
					ok: !failed,
				},
			];
		}
		if (event.data.event !== "result") return [];
		const resultConversationId = nonEmptyString(
			event.data.result?.conversation_id,
		);
		if (resultConversationId !== undefined) {
			conversationId = resultConversationId;
		}
		const status = event.data.result?.status;
		if (status === "SUCCESS") {
			const response = event.data.result?.response ?? "";
			deniedCount = event.data.result?.denied_actions?.length ?? 0;
			if (deniedCount === 0 && response.trim() === "") {
				reply = "";
				failure = emptyReply;
				return [];
			}
			reply = response;
			failure = undefined;
			return [];
		}
		deniedCount = 0;
		reply = "";
		failure = errorText(event.data.result?.error) ?? failedRun;
		return [];
	};
	return {
		push,
		beginTurn,
		finishTurn,
		finish: (): { reply?: string; error?: string } =>
			turnToCliResult(finishTurn()),
	};
};

export const antigravityArgs = (
	request: RunRequest,
	conversationId?: string,
): string[] => {
	const permissions = antigravityPermissionsOf(request.permissions);
	const effort =
		request.model.startsWith("gemini-pro-orchestrator") ||
		request.thinking?.runner !== "antigravity" ||
		request.thinking.effort === null
			? []
			: ["--effort", request.thinking.effort];
	return [
		"--output-format",
		"stream-json",
		"--input-format",
		"text",
		"--disable-slash-commands",
		...(conversationId === undefined ? [] : ["--conversation", conversationId]),
		"--mode",
		permissions.mode,
		...(permissions.mode === "auto" ? ["--sandbox"] : []),
		...(permissions.dangerouslySkipPermissions
			? ["--dangerously-skip-permissions"]
			: []),
		"--model",
		request.model,
		...effort,
	];
};

export const antigravityAcpArgs = (request: RunRequest): string[] => {
	const permissions = antigravityPermissionsOf(request.permissions);
	return [
		"acp",
		"--stdio",
		...(permissions.mode === "auto" ? ["--sandbox"] : []),
		...(permissions.dangerouslySkipPermissions
			? ["--dangerously-skip-permissions"]
			: []),
	];
};

type AntigravityRunnerOptions = CliRunnerOptions & {
	acpSpawn?: AcpSpawn;
};

export const createAntigravityRunner =
	({
		command = "agy",
		run = runCommand,
		env,
		pathBase,
		childrenDir,
		acpSpawn,
	}: AntigravityRunnerOptions = {}): AgentRunner =>
	async (request, emit) => {
		const images = request.images ?? [];
		assertRunnerAttachments(
			"antigravity",
			request.model,
			"Antigravity CLI",
			images,
		);
		if (images.length > 0) {
			const permissions = antigravityPermissionsOf(request.permissions);
			const desiredEffort =
				request.model.startsWith("gemini-pro-orchestrator") ||
				request.thinking?.runner !== "antigravity" ||
				request.thinking.effort === null
					? undefined
					: request.thinking.effort;
			try {
				const launch =
					acpSpawn === undefined
						? launchOutsideWorkspace(
								command,
								request.workspace.rootPath,
								env ?? process.env,
								"Antigravity CLI",
								pathBase,
								request.workspace.scratchDir,
							)
						: undefined;
				return await runAcpSession({
					program: "Antigravity CLI",
					command: launch?.command ?? command,
					args: antigravityAcpArgs(request),
					cwd: request.workspace.rootPath,
					env: launch?.env ?? env,
					blocked: launch?.blocked,
					signal: request.signal,
					childrenDir,
					sessionMeta:
						request.systemPrompt === ""
							? undefined
							: {
									antigravity: {
										systemPrompt: { append: request.systemPrompt },
									},
								},
					prompt: acpContentBlocks(request.prompt, images),
					emit,
					configureSession: async ({ configOptions, setConfigOption }) => {
						const afterModel = await setConfigOption("model", request.model);
						if (desiredEffort !== undefined) {
							const offered = configOptionValues(
								afterModel.length > 0 ? afterModel : configOptions,
								"thought_level",
							);
							const chosen = offered.includes(desiredEffort)
								? desiredEffort
								: desiredEffort === "max" && offered.includes("high")
									? "high"
									: undefined;
							if (chosen !== undefined) {
								await setConfigOption("thought_level", chosen);
							}
						}
						await setConfigOption("mode", permissions.mode);
					},
					spawn: acpSpawn,
				});
			} catch (error) {
				if (isMissingCommand(error)) {
					throw new RunnerFailedError({
						reason: "agent",
						detail: `这台电脑上找不到 Antigravity CLI（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
					});
				}
				throw error;
			}
		}
		const transcript = createAntigravityTranscript();
		let resumeConversationId: string | undefined;
		let finalTurn: AntigravityTurnOutcome = {
			kind: "error",
			error: emptyReply,
		};
		let finalOutcome: CommandResult = { code: 0, stderr: "" };
		try {
			const launch =
				run === runCommand
					? launchOutsideWorkspace(
							command,
							request.workspace.rootPath,
							env ?? process.env,
							"Antigravity CLI",
							pathBase,
							request.workspace.scratchDir,
						)
					: undefined;
			for (
				let attempt = 0;
				attempt <= MAX_PERMISSION_FOLLOW_UPS;
				attempt += 1
			) {
				if (attempt > 0) {
					transcript.beginTurn();
				}
				finalOutcome = await run({
					command: launch?.command ?? command,
					args: antigravityArgs(
						request,
						attempt === 0 ? undefined : resumeConversationId,
					),
					cwd: request.workspace.rootPath,
					input:
						attempt === 0
							? taskText(request)
							: permissionDeniedFollowUpPrompt(
									attempt === MAX_PERMISSION_FOLLOW_UPS,
								),
					signal: request.signal,
					env: launch?.env,
					blocked: launch?.blocked,
					childrenDir,
					onLine: (line) => {
						for (const step of transcript.push(line)) emit(step);
					},
				});
				if (request.signal.aborted) {
					throw request.signal.reason ?? new Error("aborted");
				}
				finalTurn = transcript.finishTurn();
				if (
					finalOutcome.code === 0 &&
					finalTurn.kind === "permission-interrupted" &&
					finalTurn.conversationId !== undefined &&
					attempt < MAX_PERMISSION_FOLLOW_UPS
				) {
					resumeConversationId = finalTurn.conversationId;
					continue;
				}
				break;
			}
		} catch (error) {
			if (isMissingCommand(error)) {
				throw new RunnerFailedError({
					reason: "agent",
					detail: `这台电脑上找不到 Antigravity CLI（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
				});
			}
			throw error;
		}
		return finishCli(
			"Antigravity CLI",
			turnToCliResult(finalTurn),
			finalOutcome,
		);
	};
