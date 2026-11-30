import { setTimeout as sleep } from "node:timers/promises";
import type { AgentRunner } from "../../src/runtime/runner.ts";

// The word that marks a scenario's burst. Its steps carry bt= instead of
// st=, so the feeds measure them apart from every other agent's steps.
export const burstWord = "burst";

// The fake agent the machine programs run. The message that mentions it
// says how many steps to stream and how often: "steps=200 every=5". Each
// step and the reply carry the time they were made.
export const createFakeAgent = ({
	now,
	defaults,
	started,
	stepped,
	finished,
}: {
	now: () => number;
	defaults: () => { steps: number; every: number };
	started(): void;
	stepped(): void;
	finished(replied: boolean): void;
}): AgentRunner =>
	async function fakeAgent(job, emit) {
		started();
		let replied = false;
		try {
			// The prompt ends with the message that mentioned the agent.
			const asked = job.prompt.slice(
				job.prompt.lastIndexOf("Request to act on:"),
			);
			const steps = Number(/steps=(\d+)/.exec(asked)?.[1] ?? defaults().steps);
			const every = Number(/every=(\d+)/.exec(asked)?.[1] ?? defaults().every);
			const marker = new RegExp(`\\b${burstWord}\\b`).test(asked) ? "bt" : "st";
			for (let step = 0; step < steps; step += 1) {
				await sleep(every, undefined, { signal: job.signal });
				emit({ kind: "note", text: `${marker}=${now()};` });
				stepped();
			}
			replied = true;
			return { reply: `rt=${now()}; done` };
		} finally {
			finished(replied);
		}
	};
