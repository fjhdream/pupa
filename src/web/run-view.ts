import type { RunStep } from "../../packages/contract/src/events.ts";
import type { Run } from "../../packages/contract/src/room.ts";

export type ToolState = "running" | "succeeded" | "failed" | "interrupted";

export type StepView =
	| { kind: "note"; key: number; text: string }
	| {
			kind: "tool";
			key: number;
			tool: string;
			summary: string;
			state: ToolState;
	  };

const toolState = (ok: boolean | undefined, runOver: boolean): ToolState => {
	if (ok === undefined) return runOver ? "interrupted" : "running";
	return ok ? "succeeded" : "failed";
};

export const pairSteps = (
	steps: readonly RunStep[],
	runOver: boolean,
): StepView[] => {
	const results = new Map<string, boolean>();
	for (const step of steps) {
		if (step.kind === "tool-result") results.set(step.callId, step.ok);
	}
	return steps.flatMap((step, key): StepView[] => {
		switch (step.kind) {
			case "note":
				return [{ kind: "note", key, text: step.text }];
			case "tool":
				return [
					{
						kind: "tool",
						key,
						tool: step.tool,
						summary: step.summary,
						state: toolState(results.get(step.callId), runOver),
					},
				];
			case "tool-result":
				return [];
			default: {
				const _exhaustive: never = step;
				return _exhaustive;
			}
		}
	});
};

export const failedToolCount = (steps: readonly StepView[]): number =>
	steps.filter((step) => step.kind === "tool" && step.state === "failed")
		.length;

export const elapsedMs = (run: Run, now: number): number => {
	const { status } = run;
	switch (status.kind) {
		case "queued":
			return 0;
		case "running":
			return now - Date.parse(status.startedAt);
		case "finished":
			return (
				Date.parse(status.finishedAt) -
				Date.parse(status.startedAt ?? status.finishedAt)
			);
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};
