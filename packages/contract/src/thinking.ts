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

export const ServiceTier = z.enum(["fast", "ultrafast"]);
export type ServiceTier = z.infer<typeof ServiceTier>;

export const serviceTierOptions = ServiceTier.options;

export const CodexThinking = z.object({
	runner: z.literal("codex"),
	modelReasoningEffort: Effort.nullable(),
	serviceTier: ServiceTier.nullable(),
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

// Verified official defaults for the models Pupa can add, read 2026-11-30.
// A model absent from this map has no verified default. Cursor is absent:
// this version does not show or save its effort or Fast.
const officialEffortByModel: Partial<Record<AgentModel, Effort>> = {
	"claude-opus-5-5": "medium",
	"claude-sonnet-5-5": "medium",
	"claude-haiku-5-5": "medium",
	"claude-fable-5-2": "medium",
	"gpt-6.1-sol": "medium",
};

export const officialEffort = (model: AgentModel): Effort | null =>
	officialEffortByModel[model] ?? null;

// This version has no Cursor thinking section. Claude and Codex still do.
export const offersThinking = (
	runner: RunnerKind,
): runner is Exclude<RunnerKind, "cursor"> => runner !== "cursor";

export const effortOptions = (
	runner: RunnerKind,
	_model: AgentModel,
): readonly Effort[] => {
	switch (runner) {
		case "claude-code":
			return claudeEffort;
		case "codex":
			return codexEffort;
		case "cursor":
			return [];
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

export const effortText: Record<Effort, string> = {
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

export const serviceTierText: Record<ServiceTier, string> = {
	fast: "fast",
	ultrafast: "ultrafast",
};

export const thinkingRows = {
	effort: "思考强度",
	speed: "速度",
	ultracode: "超级编码",
} as const;

export const offText = "关";

export const ultracodeText = {
	off: "off",
	on: "ultracode",
} as const;

export type ThinkingMarkKind = "effort" | "speed" | "ultracode";

export type ThinkingMarkPart = {
	kind: ThinkingMarkKind;
	text: string;
};

export const thinkingNotice = (
	missing: Effort,
	fallback: Effort | null,
): string =>
	fallback === null
		? `这个模型没有${effortText[missing]}。`
		: `这个模型没有${effortText[missing]}，已回到${effortText[fallback]}。`;

// Switch models inside one program. An explicit tier the new model lacks
// clears back to unset, so the row shows that model's official default, or
// stays blank when none is verified. Cursor has no thinking row this version.
export const retargetThinking = (
	current: Thinking,
	previousModel: AgentModel,
	nextModel: AgentModel,
): { thinking: Thinking; notice: string | null } => {
	const options = effortOptions(current.runner, nextModel);
	if (current.runner === "cursor") {
		return { thinking: current, notice: null };
	}
	const shown = shownEffort(previousModel, current);
	if (shown !== null && !options.includes(shown)) {
		const fallback = officialEffort(nextModel);
		return {
			thinking: withEffort(current, null),
			notice: thinkingNotice(shown, fallback),
		};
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
	if (runner === "cursor") return undefined;
	const draft = sent ?? initialThinking(runner, model);
	if (draft.runner !== runner) return undefined;
	const resolved = resolvedThinking(model, draft);
	return thinkingFits(model, resolved) ? resolved : undefined;
};

export const thinkingMarks = (
	model: AgentModel,
	thinking: Thinking | undefined,
): ThinkingMarkPart[] => {
	const value = thinking ?? initialThinking(runnerFor(model), model);
	if (value.runner === "cursor") return [];
	const parts: ThinkingMarkPart[] = [];
	const effort = shownEffort(model, value);
	if (effort !== null && effortOptions(value.runner, model).includes(effort)) {
		parts.push({ kind: "effort", text: effortText[effort] });
	}
	switch (value.runner) {
		case "claude-code":
			if (value.ultracode) {
				parts.push({ kind: "ultracode", text: ultracodeText.on });
			}
			break;
		case "codex":
			if (value.serviceTier !== null) {
				parts.push({
					kind: "speed",
					text: serviceTierText[value.serviceTier],
				});
			}
			break;
		default: {
			const _exhaustive: never = value;
			return _exhaustive;
		}
	}
	return parts;
};

export const thinkingLabel = (
	model: AgentModel,
	thinking: Thinking | undefined,
): string | null => {
	const parts = thinkingMarks(model, thinking);
	return parts.length === 0 ? null : parts.map((part) => part.text).join(" · ");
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
