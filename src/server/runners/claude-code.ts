import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { type HookCallback, query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { RunStep } from "../../shared/events.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import type { AgentRunner, RunRequest } from "../runs.ts";
import {
	agentEnvironment,
	agentTools,
	fileToolVerdict,
	type Isolation,
	prepareScratchDir,
	sandboxFor,
	scratchDirFor,
} from "./confine.ts";
import { projectInstructions } from "./project-instructions.ts";

const summaryKeys = [
	"description",
	"command",
	"file_path",
	"notebook_path",
	"pattern",
	"url",
	"query",
	"path",
	"prompt",
	"skill",
] as const;
const summaryLength = 160;

const Typed = z.object({ type: z.string() });
const AssistantMessage = z.object({
	message: z.object({ content: z.array(z.unknown()) }),
});
const UserMessage = z.object({
	message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }),
});
const ResultMessage = z.object({
	subtype: z.string(),
	is_error: z.boolean(),
	result: z.string().optional(),
	errors: z.array(z.string()).optional(),
	startup_failure_reason: z.string().optional(),
});
const TextBlock = z.object({ text: z.string() });
const ToolUseBlock = z.object({
	id: z.string(),
	name: z.string(),
	input: z.record(z.string(), z.unknown()),
});
const ToolResultBlock = z.object({
	tool_use_id: z.string(),
	is_error: z.boolean().optional(),
});

export type SdkEvent =
	| { kind: "steps"; steps: RunStep[] }
	| { kind: "reply"; text: string };

const typeOf = (value: unknown) => Typed.safeParse(value).data?.type;

const clip = (text: string) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= summaryLength
		? flat
		: `${flat.slice(0, summaryLength - 1)}…`;
};

const summarize = (input: Record<string, unknown>) => {
	for (const key of summaryKeys) {
		const value = input[key];
		if (typeof value === "string" && value.trim() !== "") return clip(value);
	}
	return "";
};

const assistantSteps = (block: unknown): RunStep[] => {
	switch (typeOf(block)) {
		case "text": {
			const { text } = TextBlock.parse(block);
			return text.trim() === "" ? [] : [{ kind: "note", text }];
		}
		case "tool_use": {
			const { id, name, input } = ToolUseBlock.parse(block);
			return [
				{ kind: "tool", callId: id, tool: name, summary: summarize(input) },
			];
		}
		default:
			return [];
	}
};

const userSteps = (block: unknown): RunStep[] => {
	if (typeOf(block) !== "tool_result") return [];
	const { tool_use_id, is_error } = ToolResultBlock.parse(block);
	return [{ kind: "tool-result", callId: tool_use_id, ok: is_error !== true }];
};

export const mapSdkMessage = (message: unknown): SdkEvent => {
	switch (typeOf(message)) {
		case "assistant": {
			const { content } = AssistantMessage.parse(message).message;
			return { kind: "steps", steps: content.flatMap(assistantSteps) };
		}
		case "user": {
			const { content } = UserMessage.parse(message).message;
			return {
				kind: "steps",
				steps: typeof content === "string" ? [] : content.flatMap(userSteps),
			};
		}
		case "result": {
			const result = ResultMessage.parse(message);
			if (result.subtype === "success" && !result.is_error) {
				return { kind: "reply", text: result.result ?? "" };
			}
			const detail = result.errors?.join("; ") || result.result || "no detail";
			if (result.startup_failure_reason === "sandbox_required_unavailable") {
				throw new RunnerFailedError({
					reason: "sandbox-unavailable",
					detail: `The sandbox that confines the agent could not start, so the agent did not run: ${detail}`,
				});
			}
			throw new Error(
				`Claude Code ended with result ${result.subtype}${result.is_error ? " (is_error)" : ""}: ${detail}`,
			);
		}
		default:
			return { kind: "steps", steps: [] };
	}
};

const confineFileTools =
	(workspace: string): HookCallback =>
	async (input) => {
		if (input.hook_event_name !== "PreToolUse") return {};
		const verdict = fileToolVerdict({
			tool: input.tool_name,
			input: input.tool_input,
			workspace,
		});
		return verdict.allowed
			? {}
			: {
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason: verdict.reason,
					},
				};
	};

export const openAgentSession = ({
	request,
	isolation,
	abortController,
}: {
	request: RunRequest;
	isolation: Isolation;
	abortController: AbortController;
}) => {
	const workspace = realpathSync.native(request.workspaceDir);
	const scratchDir = scratchDirFor(workspace);
	prepareScratchDir(scratchDir);
	const env = agentEnvironment(process.env, scratchDir);
	return query({
		prompt: request.prompt,
		options: {
			cwd: workspace,
			model: request.model,
			tools: agentTools,
			permissionMode: "auto",
			permissionPrompts: "none",
			settingSources: [],
			strictMcpConfig: true,
			settings: { disableClaudeAiConnectors: true },
			sandbox: sandboxFor({
				workspaceDir: workspace,
				home: realpathSync.native(homedir()),
				isolation,
				env,
			}),
			hooks: {
				PreToolUse: [
					{ hooks: [confineFileTools(workspace)], onFailure: "block" },
				],
			},
			persistSession: false,
			abortController,
			systemPrompt: {
				type: "preset",
				preset: "claude_code",
				append: [request.systemPrompt, projectInstructions(workspace)]
					.filter((part) => part !== undefined && part !== "")
					.join("\n\n"),
			},
			env,
		},
	});
};

export const createClaudeCodeRunner =
	(isolation: Isolation): AgentRunner =>
	async (request, emit) => {
		const abortController = new AbortController();
		const abort = () => abortController.abort(request.signal.reason);
		request.signal.throwIfAborted();
		request.signal.addEventListener("abort", abort, { once: true });
		try {
			const messages = openAgentSession({
				request,
				isolation,
				abortController,
			});
			for await (const message of messages) {
				const event = mapSdkMessage(message);
				if (event.kind === "reply") return { reply: event.text };
				for (const step of event.steps) emit(step);
			}
			throw new Error("Claude Code exited without sending a result.");
		} finally {
			request.signal.removeEventListener("abort", abort);
		}
	};
