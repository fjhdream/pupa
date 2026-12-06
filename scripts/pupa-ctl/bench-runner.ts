import {
	setImmediate as nextImmediate,
	setTimeout as sleep,
} from "node:timers/promises";
import type { RunStep } from "../../packages/contract/src/events.ts";
import type { AgentRunner, Runners } from "../../src/runtime/runner.ts";

export type BenchRunnerDefaults = {
	steps: number;
	intervalMs: number;
};

const defaultRunnerConfig: BenchRunnerDefaults = {
	steps: 180,
	intervalMs: 4,
};

const noteTemplates = [
	(step: number) =>
		`Inspecting **room projection** at step ${step} in \`src/server/modules/rooms/room.ts\` ([snapshot loader](src/server/modules/rooms/room.ts#L120)).`,
	(step: number) =>
		`Checking **timeline batching** at step ${step} for \`reduceRoom\` and verifying \`lastSeq\` ordering.`,
	(step: number) =>
		`Comparing **render frame budget** at step ${step} in [Timeline.tsx](web/src/room/Timeline.tsx) with \`useMemo\` cache hits.`,
	(step: number) =>
		`Auditing **event replay throughput** at step ${step}: \`eventsAfter\` tail size stays bounded below snapshot cadence.`,
] as const;

const toolTemplates = [
	{ tool: "Read", summary: "src/server/modules/rooms/room.ts:1-140" },
	{ tool: "Bash", summary: "pnpm exec tsc -p tsconfig.ctl.json" },
	{ tool: "Edit", summary: "web/src/room/Timeline.tsx (+14 -6)" },
	{ tool: "Read", summary: "packages/contract/src/room.ts:105-240" },
	{ tool: "Bash", summary: "node --test packages/contract/src/room.test.ts" },
	{ tool: "Edit", summary: "src/server/store.ts (+8 -3)" },
] as const;

export const buildBenchStep = (
	index: number,
	totalSteps: number,
	callPrefix = "bench",
): RunStep => {
	const phase = index % 3;
	const callIndex = Math.floor(index / 3) + 1;
	const callId = `${callPrefix}-${callIndex}`;
	if (phase === 1 && index + 1 < totalSteps) {
		const spec = toolTemplates[callIndex % toolTemplates.length] ?? {
			tool: "Read",
			summary: "src/server/modules/rooms/room.ts",
		};
		return {
			kind: "tool",
			callId,
			tool: spec.tool,
			summary: `${spec.summary} [#${callIndex}]`,
		};
	}
	if (phase === 2) {
		return { kind: "tool-result", callId, ok: true };
	}
	const renderNote =
		noteTemplates[index % noteTemplates.length] ?? noteTemplates[0];
	return { kind: "note", text: renderNote(index + 1) };
};

export const buildBenchReply = (steps: number): string =>
	[
		"## Benchmark Run Summary",
		"",
		`Completed deterministic stream pass with **${steps} steps** and paired tool calls.`,
		"",
		"### Key Observations",
		"- Verified `room_snapshots` checkpoint plus tail replay stays consistent across restarts.",
		"- Confirmed timeline Markdown rendering handles headings, lists, and fenced code blocks.",
		`- Marker: \`bench-done: steps=${steps}\``,
		"",
		"```ts",
		"export const benchSummary = {",
		`	steps: ${steps},`,
		'	status: "ok",',
		"} as const;",
		"```",
	].join("\n");

const parseRequestTail = (
	prompt: string,
	defaults: BenchRunnerDefaults,
): BenchRunnerDefaults => {
	const markerIndex = prompt.lastIndexOf("Request to act on:");
	const tail = markerIndex === -1 ? prompt : prompt.slice(markerIndex);
	const parsedSteps = /steps=(\d+)/.exec(tail)?.[1];
	const parsedInterval = /(?:every|interval)=(\d+)/.exec(tail)?.[1];
	const steps =
		parsedSteps === undefined ? defaults.steps : Number(parsedSteps);
	const intervalMs =
		parsedInterval === undefined ? defaults.intervalMs : Number(parsedInterval);
	return {
		steps: Number.isFinite(steps) && steps >= 0 ? steps : defaults.steps,
		intervalMs:
			Number.isFinite(intervalMs) && intervalMs >= 0
				? intervalMs
				: defaults.intervalMs,
	};
};

const abortErrorOf = (signal: AbortSignal): Error => {
	if (signal.reason instanceof Error) return signal.reason;
	const error = new Error("The benchmark runner was aborted.");
	error.name = "AbortError";
	return error;
};

export const createBenchRunner = (
	defaults: BenchRunnerDefaults = defaultRunnerConfig,
): AgentRunner =>
	async function benchRunner(job, emit) {
		const { steps, intervalMs } = parseRequestTail(job.prompt, defaults);
		for (let index = 0; index < steps; index += 1) {
			if (job.signal.aborted) throw abortErrorOf(job.signal);
			if (intervalMs > 0) {
				await sleep(intervalMs, undefined, { signal: job.signal });
			} else if (index > 0 && index % 8 === 0) {
				await nextImmediate(undefined, { signal: job.signal });
			}
			emit(buildBenchStep(index, steps));
		}
		if (job.signal.aborted) throw abortErrorOf(job.signal);
		return { reply: buildBenchReply(steps) };
	};

export const benchRunners = (defaults?: BenchRunnerDefaults): Runners => {
	const runner = createBenchRunner(defaults);
	return {
		"claude-code": runner,
		codex: runner,
		cursor: runner,
		antigravity: runner,
	};
};
