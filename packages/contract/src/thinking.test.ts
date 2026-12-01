import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentModel } from "./events.ts";
import {
	concreteThinking,
	effortOptions,
	initialThinking,
	offersThinking,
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
	for (const model of [
		"gpt-6.2-sol",
		"gpt-6.1-terra",
		"gpt-6-sol",
		"gpt-6-luna",
		"grok-4.7",
		"grok-4.6",
		"grok-4.5",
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
	assert.equal(
		thinkingLabel("gpt-6.2-sol", {
			runner: "codex",
			modelReasoningEffort: null,
			serviceTier: "ultrafast",
		}),
		"ultrafast",
	);
	assert.equal(
		thinkingLabel("gpt-6.1-sol", {
			runner: "codex",
			modelReasoningEffort: null,
			serviceTier: "fast",
		}),
		"medium · fast",
	);

	for (const model of ["grok-4.7", "grok-4.5", "composer-2.5"] as const) {
		assert.equal(thinkingLabel(model, initialThinking("cursor", model)), null);
		assert.equal(
			thinkingLabel(model, {
				runner: "cursor",
				reasoningEffort: "xhigh",
				fast: true,
			}),
			null,
		);
	}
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
	assert.deepEqual(effortOptions("cursor", "grok-4.7"), []);
	assert.deepEqual(effortOptions("cursor", "grok-4.5"), []);
	assert.deepEqual(effortOptions("cursor", "composer-2.5"), []);
	assert.equal(offersThinking("claude-code"), true);
	assert.equal(offersThinking("codex"), true);
	assert.equal(offersThinking("cursor"), false);
	assert.equal(offersThinking("antigravity"), true);
	assert.deepEqual(effortOptions("antigravity", "gemini-4-hydrogen"), [
		"low",
		"medium",
		"high",
		"xhigh",
	]);
	assert.deepEqual(effortOptions("antigravity", "gemini-4-neon"), [
		"low",
		"medium",
		"high",
		"xhigh",
	]);
	assert.deepEqual(effortOptions("antigravity", "gemini-4-carbon"), [
		"low",
		"medium",
		"high",
	]);
	assert.deepEqual(effortOptions("antigravity", "claude-sonnet-5-5"), [
		"low",
		"medium",
		"high",
		"max",
	]);
	assert.deepEqual(effortOptions("antigravity", "claude-opus-5-5"), [
		"low",
		"medium",
		"high",
		"max",
	]);
	assert.deepEqual(effortOptions("antigravity", "gemini-pro-orchestrator"), []);
	assert.deepEqual(effortOptions("claude-code", "claude-sonnet-5-5"), [
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
});

test("cursor model switches do not invent a thinking notice", () => {
	const current = {
		runner: "cursor" as const,
		reasoningEffort: "xhigh" as const,
		fast: true,
	};
	const next = retargetThinking(current, "grok-4.7", "grok-4.5");
	assert.equal(next.notice, null);
	assert.equal(thinkingLabel("grok-4.5", next.thinking), null);
	assert.equal(
		retargetThinking(current, "grok-4.7", "composer-2.5").notice,
		null,
	);
});

test("an unset effort follows the new model's official default", () => {
	const unset = initialThinking("codex", "gpt-6.1-sol");
	const next = retargetThinking(unset, "gpt-6.1-sol", "gpt-6.2-sol");
	assert.equal(next.notice, null);
	assert.equal(next.thinking.runner, "codex");
	if (next.thinking.runner !== "codex") return;
	assert.equal(next.thinking.modelReasoningEffort, null);
	assert.equal(shownEffort("gpt-6.2-sol", next.thinking), null);
	assert.equal(thinkingNotice("xhigh", null), "这个模型没有xhigh。");
	assert.equal(
		thinkingNotice("xhigh", "medium"),
		"这个模型没有xhigh，已回到medium。",
	);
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
		concreteThinking("cursor", "grok-4.7", {
			runner: "cursor",
			reasoningEffort: "xhigh",
			fast: true,
		}),
		undefined,
	);
	assert.equal(
		concreteThinking("cursor", "composer-2.5", undefined),
		undefined,
	);
});

test("antigravity keeps an unset effort and does not borrow Claude's medium", () => {
	const hydrogen = initialThinking("antigravity", "gemini-4-hydrogen");
	assert.equal(shownEffort("gemini-4-hydrogen", hydrogen), null);
	assert.deepEqual(
		concreteThinking("antigravity", "gemini-4-hydrogen", hydrogen),
		hydrogen,
	);
	assert.equal(thinkingFits("gemini-4-hydrogen", hydrogen), true);
	assert.equal(
		thinkingFits("gemini-4-hydrogen", {
			runner: "antigravity",
			effort: "xhigh",
		}),
		true,
	);
	assert.equal(
		thinkingFits("gemini-4-carbon", { runner: "antigravity", effort: "xhigh" }),
		false,
	);
	assert.equal(
		concreteThinking("antigravity", "gemini-4-carbon", {
			runner: "antigravity",
			effort: "xhigh",
		}),
		undefined,
	);
	assert.equal(
		thinkingFits("gemini-pro-orchestrator", {
			runner: "antigravity",
			effort: null,
		}),
		true,
	);
	assert.equal(
		thinkingFits("gemini-pro-orchestrator", {
			runner: "antigravity",
			effort: "low",
		}),
		false,
	);

	const claudeOnAntigravity = initialThinking(
		"antigravity",
		"claude-sonnet-5-5",
	);
	assert.equal(officialEffort("claude-sonnet-5-5"), "medium");
	assert.equal(shownEffort("claude-sonnet-5-5", claudeOnAntigravity), null);
	assert.equal(thinkingLabel("claude-sonnet-5-5", claudeOnAntigravity), null);
	assert.deepEqual(
		concreteThinking("antigravity", "claude-sonnet-5-5", claudeOnAntigravity),
		{ runner: "antigravity", effort: null },
	);
	assert.equal(
		thinkingLabel("claude-sonnet-5-5", {
			runner: "claude-code",
			effort: null,
			ultracode: false,
		}),
		"medium",
	);
	assert.equal(
		thinkingLabel("claude-opus-5-5", {
			runner: "antigravity",
			effort: "high",
		}),
		"high",
	);

	const retargeted = retargetThinking(
		{ runner: "antigravity", effort: "xhigh" },
		"gemini-4-hydrogen",
		"gemini-4-carbon",
	);
	assert.equal(retargeted.notice, "这个模型没有xhigh。");
	assert.deepEqual(retargeted.thinking, {
		runner: "antigravity",
		effort: null,
	});
	const orchestrator = retargetThinking(
		{ runner: "antigravity", effort: "high" },
		"gemini-4-hydrogen",
		"gemini-pro-orchestrator",
	);
	assert.equal(orchestrator.notice, "这个模型没有high。");
	assert.deepEqual(orchestrator.thinking, {
		runner: "antigravity",
		effort: null,
	});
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
