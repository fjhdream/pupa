import { query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { RunStep } from "../../shared/events.ts";
import type { AgentRunner } from "../runs.ts";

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

const proxyVariables = new Set([
	"http_proxy",
	"https_proxy",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"all_proxy",
	"ALL_PROXY",
]);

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
			throw new Error(
				`Claude Code ended with result ${result.subtype}${result.is_error ? " (is_error)" : ""}: ${detail}`,
			);
		}
		default:
			return { kind: "steps", steps: [] };
	}
};

export const claudeCodeRunner: AgentRunner = async (request, emit) => {
	const abortController = new AbortController();
	const abort = () => abortController.abort(request.signal.reason);
	request.signal.throwIfAborted();
	request.signal.addEventListener("abort", abort, { once: true });
	try {
		const messages = query({
			prompt: request.prompt,
			options: {
				cwd: request.workspaceDir,
				model: request.agent.model,
				permissionMode: "auto",
				permissionPrompts: "none",
				settingSources: ["project"],
				persistSession: false,
				abortController,
				systemPrompt: {
					type: "preset",
					preset: "claude_code",
					append: request.systemPrompt,
				},
				env: Object.fromEntries(
					Object.entries(process.env).filter(
						([name]) => !proxyVariables.has(name),
					),
				),
			},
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
