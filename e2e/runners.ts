import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRunner, Runners } from "../src/runtime/runner.ts";
import { createScriptedRunner } from "../src/runtime/runners/scripted.ts";
import { e2e } from "./contract.ts";

const scripted = createScriptedRunner({
	steps: [
		{ kind: "note", text: "我先看一下工作目录里有什么。" },
		{ kind: "tool", callId: "e2e-1", tool: "Bash", summary: "ls -la" },
		{ kind: "tool-result", callId: "e2e-1", ok: true },
		{ kind: "tool", callId: "e2e-2", tool: "Write", summary: "hello.txt" },
		{ kind: "tool-result", callId: "e2e-2", ok: true },
		{ kind: "note", text: e2e.scriptedReply },
	],
	reply: e2e.scriptedReply,
	stepDelayMs: e2e.stepDelayMs,
});

const failing: AgentRunner = async ({ signal }, emit) => {
	emit({ kind: "note", text: "我来跑一下构建。" });
	emit({
		kind: "tool",
		callId: "e2e-fail",
		tool: "Bash",
		summary: "pnpm build",
	});
	await delay(e2e.stepDelayMs, undefined, { signal });
	emit({ kind: "tool-result", callId: "e2e-fail", ok: false });
	throw new Error(e2e.failureText);
};

const denied = createScriptedRunner({
	steps: [
		{
			kind: "tool",
			callId: "e2e-denied",
			tool: "Bash",
			summary: "rm -rf build",
		},
		{ kind: "tool-result", callId: "e2e-denied", ok: false },
	],
	reply: e2e.deniedReply,
	stepDelayMs: 0,
});

const longSteps = createScriptedRunner({
	steps: [
		{ kind: "note", text: e2e.longNote },
		{
			kind: "tool",
			callId: "build",
			tool: "Bash",
			summary: e2e.longToolSummary,
		},
		{ kind: "tool-result", callId: "build", ok: false },
		...Array.from({ length: 64 }, (_, n) => ({
			kind: "note" as const,
			text: `后续步骤 ${n + 1}`,
		})),
	],
	stepDelayMs: 0,
});

const requestSection = (prompt: string) =>
	prompt.split("Request to act on:").at(-1) ?? "";

const currentFocus = (prompt: string) => {
	const line = prompt
		.split("\n")
		.find((item) => item.startsWith("Current focus:"));
	const value = line?.slice("Current focus:".length).trim() ?? "";
	return value === "" || value === "(none)" ? "（还没有）" : value;
};

const reading: AgentRunner = async (request) => ({
	reply: `我看到的眼前这一步：${currentFocus(request.prompt)}`,
});

const writing: AgentRunner = async () => ({
	reply: [
		"我把眼前这一步往后移了。",
		"```pupa-context",
		JSON.stringify({
			patches: [{ op: "advance-focus", focus: e2e.contextWriteFocus }],
		}),
		"```",
	].join("\n"),
});

const proposing: AgentRunner = async (request) => ({
	reply: [
		e2e.checkReplyText,
		"```pupa-check",
		JSON.stringify({
			checks: [
				e2e.checkTitle,
				...(request.prompt.includes(e2e.checkPairTrigger)
					? [e2e.checkPairTitle]
					: []),
			].map((title) => ({ title, command: e2e.checkCommand })),
		}),
		"```",
	].join("\n"),
});

// Proposes a check the room will really run, fails it once, and fixes it on
// the repair run the failure buys.
const checking: AgentRunner = async (request) => {
	// A repair run comes with the failing check in its system prompt. That
	// branch comes first: the room's whole transcript is in the prompt, so the
	// trigger that asked for the proposal is still in it.
	if (request.systemPrompt.includes("failed on the last run")) {
		writeFileSync(join(request.workspace.rootPath, "built.txt"), "built\n");
		return { reply: e2e.checkRepairReply };
	}
	if (requestSection(request.prompt).includes(e2e.checkRunTrigger)) {
		return {
			reply: [
				e2e.checkReplyText,
				"```pupa-check",
				JSON.stringify({
					checks: [{ title: e2e.checkRunTitle, command: e2e.checkRunCommand }],
				}),
				"```",
			].join("\n"),
		};
	}
	return { reply: e2e.checkRunReply };
};

// Puts a deliverable in the outbox and proposes a check that reads it, so a
// check that runs after publishing would see a file that is no longer there.
const publishing: AgentRunner = async (request) => {
	if (requestSection(request.prompt).includes(e2e.checkOutboxTrigger)) {
		return {
			reply: [
				e2e.checkReplyText,
				"```pupa-check",
				JSON.stringify({
					checks: [
						{ title: e2e.checkOutboxTitle, command: e2e.checkOutboxCommand },
					],
				}),
				"```",
			].join("\n"),
		};
	}
	mkdirSync(request.workspace.outboxPath, { recursive: true });
	writeFileSync(
		join(request.workspace.outboxPath, "report.csv"),
		"hour,error_rate\n0,0.015\n",
	);
	return { reply: e2e.checkOutboxReply };
};

// Proposes a check it never satisfies, so the room keeps showing it red and
// still buys only one repair run.
const stuck: AgentRunner = async (request) => {
	if (requestSection(request.prompt).includes(e2e.checkStuckTrigger)) {
		return {
			reply: [
				e2e.checkReplyText,
				"```pupa-check",
				JSON.stringify({
					checks: [
						{ title: e2e.checkStuckTitle, command: e2e.checkStuckCommand },
					],
				}),
				"```",
			].join("\n"),
		};
	}
	return { reply: e2e.checkStuckReply };
};

// Says something, then works long enough for the test to change the room's
// mind about a check while the turn is still running.
const slowChecking: AgentRunner = async (request, emit) => {
	const { signal } = request;
	if (requestSection(request.prompt).includes(e2e.checkWithdrawTrigger)) {
		return {
			reply: [
				e2e.checkReplyText,
				"```pupa-check",
				JSON.stringify({
					checks: [
						{
							title: e2e.checkWithdrawTitle,
							command: e2e.checkWithdrawCommand,
						},
					],
				}),
				"```",
			].join("\n"),
		};
	}
	emit({ kind: "note", text: e2e.checkSlowNote });
	await delay(2_000, undefined, { signal });
	return { reply: e2e.checkSlowReply };
};

const hold = createScriptedRunner({
	steps: [{ kind: "note", text: "我还在看。" }],
	reply: "看完了。",
	stepDelayMs: 15_000,
});

const runnerFor = (request: string): AgentRunner => {
	if (request.includes(e2e.holdTrigger)) return hold;
	if (request.includes(e2e.failTrigger)) return failing;
	if (request.includes(e2e.deniedTrigger)) return denied;
	if (request.includes(e2e.longStepsTrigger)) return longSteps;
	if (request.includes(e2e.contextReadTrigger)) return reading;
	if (request.includes(e2e.contextWriteTrigger)) return writing;
	if (request.includes(e2e.checkProposeTrigger)) return proposing;
	if (request.includes(e2e.checkRunTrigger)) return checking;
	if (request.includes(e2e.checkBuildTrigger)) return checking;
	if (request.includes(e2e.checkStuckTrigger)) return stuck;
	if (request.includes(e2e.checkStuckBuildTrigger)) return stuck;
	if (request.includes(e2e.checkStuckReply)) return stuck;
	if (request.includes(e2e.checkSlowTrigger)) return slowChecking;
	if (request.includes(e2e.checkWithdrawTrigger)) return slowChecking;
	if (request.includes(e2e.checkOutboxTrigger)) return publishing;
	if (request.includes(e2e.checkOutboxBuildTrigger)) return publishing;
	// A repair run's request is the agent's own last reply.
	if (request.includes(e2e.checkRunReply)) return checking;
	return scripted;
};

export const scriptedRunners: Runners = {
	"claude-code": (request, emit) =>
		runnerFor(requestSection(request.prompt))(request, emit),
};

export const localRunners: Runners = {
	...scriptedRunners,
	codex: createScriptedRunner({
		steps: [{ kind: "note", text: "我看一下工作目录。" }],
		reply: e2e.localCodexReply,
		stepDelayMs: e2e.stepDelayMs,
	}),
	cursor: scriptedRunners["claude-code"],
	antigravity: scriptedRunners["claude-code"],
};
