import type { RunStep } from "../../../packages/contract/src/events.ts";
import type { AgentRunner } from "../runner.ts";

export type Script = {
	steps: readonly RunStep[];
	reply: string;
	stepDelayMs: number;
};

export const defaultScript: Script = {
	steps: [
		{ kind: "note", text: "Reading the request." },
		{
			kind: "tool",
			callId: "scripted-1",
			tool: "Bash",
			summary: "List the workspace",
		},
		{ kind: "tool-result", callId: "scripted-1", ok: true },
	],
	reply: "Done. I listed the workspace and found nothing to change.",
	stepDelayMs: 0,
};

const pause = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		signal.throwIfAborted();
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});

export const createScriptedRunner =
	(overrides: Partial<Script> = {}): AgentRunner =>
	async ({ signal }, emit) => {
		const script = { ...defaultScript, ...overrides };
		for (const step of script.steps) {
			await pause(script.stepDelayMs, signal);
			emit(step);
		}
		await pause(script.stepDelayMs, signal);
		return { reply: script.reply };
	};
