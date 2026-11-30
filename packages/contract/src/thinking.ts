import { z } from "zod";
import type { AgentModel, RunnerKind } from "./events.ts";

// Native thinking and speed for one program. Null means the user has not
// picked a value. The page shows that model's verified official default, and
// the runner omits the flag. There is no "程序默认" label.

export const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof Effort>;

export const CursorEffort = z.enum(["low", "medium", "high", "xhigh"]);
export type CursorEffort = z.infer<typeof CursorEffort>;

export const ClaudeThinking = z.object({
	runner: z.literal("claude-code"),
	effort: Effort.nullable(),
	ultracode: z.boolean(),
});
export type ClaudeThinking = z.infer<typeof ClaudeThinking>;

export const CodexThinking = z.object({
	runner: z.literal("codex"),
	modelReasoningEffort: Effort.nullable(),
	serviceTier: z.literal("fast").nullable(),
});
export type CodexThinking = z.infer<typeof CodexThinking>;

export const CursorThinking = z.object({
	runner: z.literal("cursor"),
	reasoningEffort: CursorEffort.nullable(),
	fast: z.boolean().nullable(),
});
export type CursorThinking = z.infer<typeof CursorThinking>;

export const Thinking = z.discriminatedUnion("runner", [
	ClaudeThinking,
	CodexThinking,
	CursorThinking,
]);
export type Thinking = z.infer<typeof Thinking>;

const claudeEffort = ["low", "medium", "high", "xhigh", "max"] as const;
const codexEffort = ["low", "medium", "high", "xhigh", "max"] as const;
const grokEffort = ["xhigh", "high", "medium", "low"] as const;
const grok45Effort = ["high", "medium", "low"] as const;

// Verified official defaults for the models Pupa can add, read 2026-11-30.
// A model absent from this map has no verified default.
const officialEffortByModel: Partial<Record<AgentModel, Effort>> = {
	"claude-opus-5-5": "medium",
	"claude-sonnet-5-5": "medium",
	"claude-haiku-5-5": "medium",
	"claude-fable-5-2": "medium",
	"gpt-6.1-sol": "medium",
	"grok-4.7": "high",
	"grok-4.6": "high",
	"grok-4.5": "high",
};

export const officialEffort = (model: AgentModel): Effort | null =>
	officialEffortByModel[model] ?? null;

export const effortOptions = (
	runner: RunnerKind,
	model: AgentModel,
): readonly Effort[] => {
	switch (runner) {
		case "claude-code":
			return claudeEffort;
		case "codex":
			return codexEffort;
		case "cursor":
			if (model === "composer-2.5") return [];
			if (model === "grok-4.5") return grok45Effort;
			return grokEffort;
		default: {
			const _exhaustive: never = runner;
			return _exhaustive;
		}
	}
};

export const initialThinking = (
	runner: RunnerKind,
	_model: AgentModel,
): Thinking => {
	switch (runner) {
		case "claude-code":
			return { runner, effort: null, ultracode: false };
		case "codex":
			return { runner, modelReasoningEffort: null, serviceTier: null };
		case "cursor":
			return { runner, reasoningEffort: null, fast: null };
		default: {
			const _exhaustive: never = runner;
			return _exhaustive;
		}
	}
};

const effortOf = (thinking: Thinking): Effort | null => {
	switch (thinking.runner) {
		case "claude-code":
			return thinking.effort;
		case "codex":
			return thinking.modelReasoningEffort;
		case "cursor":
			return thinking.reasoningEffort;
		default: {
			const _exhaustive: never = thinking;
			return _exhaustive;
		}
	}
};

const withEffort = (thinking: Thinking, effort: Effort | null): Thinking => {
	switch (thinking.runner) {
		case "claude-code":
			return { ...thinking, effort };
		case "codex":
			return { ...thinking, modelReasoningEffort: effort };
		case "cursor": {
			const parsed = CursorEffort.safeParse(effort);
			return {
				...thinking,
				reasoningEffort: parsed.success ? parsed.data : null,
			};
		}
		default: {
			const _exhaustive: never = thinking;
			return _exhaustive;
		}
	}
};

// What the collapsed row, the member list, and the @ candidate show.
// An unset effort displays the model's verified official default.
export const shownEffort = (
	model: AgentModel,
	thinking: Thinking,
): Effort | null => effortOf(thinking) ?? officialEffort(model);

export const thinkingNotice = (
	missing: string,
	fallback: Effort | null,
): string =>
	fallback === null
		? `这个模型没有 ${missing}。`
		: `这个模型没有 ${missing}，已回到 ${fallback}。`;

// Switch models inside one program. An explicit tier the new model lacks
// clears back to unset, so the row shows that model's official default, or
// stays blank when none is verified. Composer 2.5 has no effort row, so
// dropping the previous tier does not add a sentence.
export const retargetThinking = (
	current: Thinking,
	previousModel: AgentModel,
	nextModel: AgentModel,
): { thinking: Thinking; notice: string | null } => {
	const options = effortOptions(current.runner, nextModel);
	if (current.runner === "cursor" && options.length === 0) {
		return {
			thinking: { ...current, reasoningEffort: null },
			notice: null,
		};
	}
	const shown = shownEffort(previousModel, current);
	if (shown !== null && !options.includes(shown)) {
		const fallback = officialEffort(nextModel);
		return {
			thinking: withEffort(current, null),
			notice: thinkingNotice(shown, fallback),
		};
	}
	if (
		current.runner === "cursor" &&
		current.reasoningEffort === null &&
		options.length > 0
	) {
		return { thinking: current, notice: null };
	}
	return { thinking: current, notice: null };
};

export const resolvedThinking = (
	model: AgentModel,
	thinking: Thinking,
): Thinking => withEffort(thinking, shownEffort(model, thinking));

const allowedEffort = (model: AgentModel, thinking: Thinking): boolean => {
	const effort = effortOf(thinking);
	if (effort === null) return officialEffort(model) === null;
	return effortOptions(thinking.runner, model).includes(effort);
};

// A saved or snapshotted value must be one this model can run.
export const thinkingFits = (model: AgentModel, thinking: Thinking): boolean =>
	allowedEffort(model, thinking);

// Fill an unset effort with the verified official default, then refuse a
// tier this model does not offer. A runner mismatch is refused too.
export const concreteThinking = (
	runner: RunnerKind,
	model: AgentModel,
	sent: Thinking | undefined,
): Thinking | undefined => {
	const draft = sent ?? initialThinking(runner, model);
	if (draft.runner !== runner) return undefined;
	const resolved = resolvedThinking(model, draft);
	return thinkingFits(model, resolved) ? resolved : undefined;
};

export const thinkingLabel = (
	model: AgentModel,
	thinking: Thinking | undefined,
): string | null => {
	const value = thinking ?? initialThinking(runnerFor(model), model);
	const parts: string[] = [];
	const effort = shownEffort(model, value);
	if (effort !== null && effortOptions(value.runner, model).includes(effort)) {
		parts.push(effort);
	}
	switch (value.runner) {
		case "claude-code":
			if (value.ultracode) parts.push("ultracode");
			break;
		case "codex":
			if (value.serviceTier !== null) parts.push(value.serviceTier);
			break;
		case "cursor":
			if (value.fast === true) parts.push("fast");
			else if (value.fast === false) parts.push("标准速度");
			break;
		default: {
			const _exhaustive: never = value;
			return _exhaustive;
		}
	}
	return parts.length === 0 ? null : parts.join(" · ");
};

const runnerFor = (model: AgentModel): RunnerKind => {
	switch (model) {
		case "claude-opus-5-5":
		case "claude-sonnet-5-5":
		case "claude-haiku-5-5":
		case "claude-fable-5-2":
			return "claude-code";
		case "gpt-6.2-sol":
		case "gpt-6.1-sol":
		case "gpt-6.1-terra":
		case "gpt-6-sol":
		case "gpt-6-luna":
			return "codex";
		case "grok-4.7":
		case "grok-4.6":
		case "grok-4.5":
		case "composer-2.5":
			return "cursor";
		default: {
			const _exhaustive: never = model;
			return _exhaustive;
		}
	}
};
