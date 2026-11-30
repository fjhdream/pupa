import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentModel } from "./events.ts";
import {
	effortOptions,
	initialThinking,
	officialEffort,
	resolvedThinking,
	retargetThinking,
	shownEffort,
	thinkingFits,
	thinkingLabel,
	thinkingNotice,
} from "./thinking.ts";

test("verified official defaults are the only preselected efforts", () => {
	const medium = [
		"claude-opus-5-5",
		"claude-sonnet-5-5",
		"claude-haiku-5-5",
		"claude-fable-5-2",
		"gpt-6.1-sol",
	] as const satisfies readonly AgentModel[];
	for (const model of medium) assert.equal(officialEffort(model), "medium");
	for (const model of ["grok-4.7", "grok-4.6", "grok-4.5"] as const) {
		assert.equal(officialEffort(model), "high");
	}
	for (const model of [
		"gpt-6.2-sol",
		"gpt-6.1-terra",
		"gpt-6-sol",
		"gpt-6-luna",
		"composer-2.5",
	] as const) {
		assert.equal(officialEffort(model), null);
	}
});

test("an unset effort shows the official default and stays blank without one", () => {
	const claude = initialThinking("claude-code", "claude-opus-5-5");
	assert.equal(shownEffort("claude-opus-5-5", claude), "medium");
	assert.equal(thinkingLabel("claude-opus-5-5", claude), "medium");

	const sol = initialThinking("codex", "gpt-6.2-sol");
	assert.equal(shownEffort("gpt-6.2-sol", sol), null);
	assert.equal(thinkingLabel("gpt-6.2-sol", sol), null);
	assert.equal(
		thinkingLabel("gpt-6.1-sol", initialThinking("codex", "gpt-6.1-sol")),
		"medium",
	);

	const grok = initialThinking("cursor", "grok-4.7");
	assert.equal(thinkingLabel("grok-4.7", grok), "high");
	assert.equal(
		thinkingLabel("grok-4.7", {
			runner: "cursor",
			reasoningEffort: null,
			fast: true,
		}),
		"high · fast",
	);
	assert.equal(
		thinkingLabel("composer-2.5", initialThinking("cursor", "composer-2.5")),
		null,
	);
});

test("each program keeps its own option names", () => {
	assert.deepEqual(effortOptions("claude-code", "claude-opus-5-5"), [
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	assert.deepEqual(effortOptions("codex", "gpt-6.2-sol"), [
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	assert.deepEqual(effortOptions("cursor", "grok-4.7"), [
		"xhigh",
		"high",
		"medium",
		"low",
	]);
	assert.deepEqual(effortOptions("cursor", "grok-4.5"), [
		"high",
		"medium",
		"low",
	]);
	assert.deepEqual(effortOptions("cursor", "composer-2.5"), []);
});

test("a missing tier returns to the new model's official default", () => {
	const current = {
		runner: "cursor" as const,
		reasoningEffort: "xhigh" as const,
		fast: true,
	};
	const next = retargetThinking(current, "grok-4.7", "grok-4.5");
	assert.equal(next.thinking.runner, "cursor");
	if (next.thinking.runner !== "cursor") return;
	assert.equal(next.thinking.reasoningEffort, null);
	assert.equal(next.thinking.fast, true);
	assert.equal(next.notice, "这个模型没有 xhigh，已回到 high。");
	assert.equal(shownEffort("grok-4.5", next.thinking), "high");
});

test("an unset effort follows the new model's official default", () => {
	const unset = initialThinking("codex", "gpt-6.1-sol");
	const next = retargetThinking(unset, "gpt-6.1-sol", "gpt-6.2-sol");
	assert.equal(next.notice, null);
	assert.equal(next.thinking.runner, "codex");
	if (next.thinking.runner !== "codex") return;
	assert.equal(next.thinking.modelReasoningEffort, null);
	assert.equal(shownEffort("gpt-6.2-sol", next.thinking), null);
	assert.equal(thinkingNotice("xhigh", null), "这个模型没有 xhigh。");
});

test("composer drops effort without a sentence", () => {
	const next = retargetThinking(
		{ runner: "cursor", reasoningEffort: "xhigh", fast: null },
		"grok-4.7",
		"composer-2.5",
	);
	assert.equal(next.notice, null);
	assert.equal(next.thinking.runner, "cursor");
	if (next.thinking.runner !== "cursor") return;
	assert.equal(next.thinking.reasoningEffort, null);
	assert.equal(thinkingLabel("composer-2.5", next.thinking), null);
});

test("saving resolves the shown effort and rejects a tier the model lacks", () => {
	const draft = initialThinking("claude-code", "claude-haiku-5-5");
	const saved = resolvedThinking("claude-haiku-5-5", draft);
	assert.equal(saved.runner === "claude-code" && saved.effort, "medium");
	assert.equal(thinkingFits("claude-haiku-5-5", saved), true);

	const blank = resolvedThinking(
		"gpt-6.2-sol",
		initialThinking("codex", "gpt-6.2-sol"),
	);
	assert.equal(blank.runner === "codex" && blank.modelReasoningEffort, null);
	assert.equal(thinkingFits("gpt-6.2-sol", blank), true);
	assert.equal(
		thinkingFits("grok-4.5", {
			runner: "cursor",
			reasoningEffort: "xhigh",
			fast: true,
		}),
		false,
	);
});

test("ultracode is a separate flag and stays off until chosen", () => {
	const draft = initialThinking("claude-code", "claude-opus-5-5");
	assert.equal(draft.runner === "claude-code" && draft.ultracode, false);
	assert.equal(
		thinkingLabel("claude-opus-5-5", {
			runner: "claude-code",
			effort: "xhigh",
			ultracode: true,
		}),
		"xhigh · ultracode",
	);
});
