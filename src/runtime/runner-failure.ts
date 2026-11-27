import type { RunnerFailure } from "../contract/events.ts";

export class RunnerFailedError extends Error {
	override name = "RunnerFailedError";
	readonly failure: RunnerFailure;

	constructor(failure: RunnerFailure) {
		super(failure.detail);
		this.failure = failure;
	}
}

export const runnerFailureOf = (error: unknown): RunnerFailure =>
	error instanceof RunnerFailedError
		? error.failure
		: {
				reason: "agent",
				detail: error instanceof Error ? error.message : String(error),
			};
