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
	tool_name: z.string().optional(),
	tool_info: ToolInfo.optional(),
});

const ResultBody = z.object({
	status: z.string().optional(),
	response: z.string().optional(),
	error: z.unknown().optional(),
});

// Headless stream-json names the line with `event` and nests the payload.
// https://antigravity.google/docs/cli/headless/
const AntigravityLine = z.object({
	event: z.string(),
	step_update: StepUpdate.optional(),
	result: ResultBody.optional(),
});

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

export const createAntigravityTranscript = () => {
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
		const event = AntigravityLine.safeParse(parsed);
		if (!event.success) return [];
		if (event.data.event === "init") return [];
		if (event.data.event === "step_update") {
			const step = event.data.step_update;
			if (step?.step_type !== "tool") return [];
			if (step.state === "ACTIVE") return [];
			sequence += 1;
			const callId = `antigravity-${step.step_index ?? sequence}`;
			if (opened.has(callId)) return [];
			opened.add(callId);
			const info = step.tool_info;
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
					ok: !toolFailed(info?.error),
				},
			];
		}
		if (event.data.event !== "result") return [];
		const status = event.data.result?.status;
		if (status === "SUCCESS") {
			const response = event.data.result?.response;
			if (response === undefined || response.trim() === "") {
				reply = "";
				failure = emptyReply;
				return [];
			}
			reply = response;
			failure = undefined;
			return [];
		}
		reply = "";
		failure = errorText(event.data.result?.error) ?? failedRun;
		return [];
	};
	return {
		push,
		finish: (): { reply?: string; error?: string } => {
			if (failure !== undefined) return { error: failure };
			if (reply.trim() === "") return { error: emptyReply };
			return { reply };
		},
	};
};

export const antigravityArgs = (request: RunRequest): string[] => {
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
		let outcome: CommandResult;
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
			outcome = await run({
				command: launch?.command ?? command,
				args: antigravityArgs(request),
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
					detail: `这台电脑上找不到 Antigravity CLI（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
				});
			}
			throw error;
		}
		if (request.signal.aborted) {
			throw request.signal.reason ?? new Error("aborted");
		}
		return finishCli("Antigravity CLI", transcript.finish(), outcome);
	};
