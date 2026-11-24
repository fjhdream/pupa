import { setTimeout as delay } from "node:timers/promises";
import { createScriptedRunner } from "../src/server/runners/scripted.ts";
import type { AgentRunner, Runners } from "../src/server/runs.ts";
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

const requestSection = (prompt: string) =>
	prompt.split("Request to act on:").at(-1) ?? "";

const runnerFor = (request: string): AgentRunner => {
	if (request.includes(e2e.failTrigger)) return failing;
	if (request.includes(e2e.deniedTrigger)) return denied;
	return scripted;
};

export const scriptedRunners: Runners = {
	"claude-code": (request, emit) =>
		runnerFor(requestSection(request.prompt))(request, emit),
};
