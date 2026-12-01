import { z } from "zod";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import { imageSentences } from "../../../packages/contract/src/images.ts";
import { antigravityPermissionsOf } from "../../../packages/contract/src/permissions.ts";
import type { AgentRunner, RunRequest } from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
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

const ResultBody = z.object({
	status: z.string().optional(),
	response: z.string().optional(),
	error: z.unknown().optional(),
});

const AntigravityLine = z.object({
	type: z.string(),
	step_type: z.string().optional(),
	tool_name: z.string().optional(),
	tool_info: ToolInfo.optional(),
	result: ResultBody.optional(),
	error: z.unknown().optional(),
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
	const push = (line: string): RunStep[] => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return [];
		}
		const event = AntigravityLine.safeParse(parsed);
		if (!event.success) return [];
		if (event.data.type === "init") return [];
		if (event.data.type === "step_update") {
			if (event.data.step_type !== "tool") return [];
			sequence += 1;
			const callId = `antigravity-${sequence}`;
			const info = event.data.tool_info;
			const tool = info?.name || event.data.tool_name || "tool";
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
		if (event.data.type !== "result") return [];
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
		failure =
			errorText(event.data.result?.error) ??
			errorText(event.data.error) ??
			failedRun;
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
		request.model === "gemini-pro-orchestrator" ||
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

export const createAntigravityRunner =
	({
		command = "agy",
		run = runCommand,
		env,
		pathBase,
		childrenDir,
	}: CliRunnerOptions = {}): AgentRunner =>
	async (request, emit) => {
		if ((request.images?.length ?? 0) > 0) {
			throw new RunnerFailedError({
				reason: "agent",
				detail: imageSentences.antigravity,
			});
		}
		const transcript = createAntigravityTranscript();
		let outcome: CommandResult;
		try {
			const launch =
				run === runCommand
					? launchOutsideWorkspace(
							command,
							request.workspaceDir,
							env ?? process.env,
							"Antigravity CLI",
							pathBase,
						)
					: undefined;
			outcome = await run({
				command: launch?.command ?? command,
				args: antigravityArgs(request),
				cwd: request.workspaceDir,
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
