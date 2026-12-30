import type { RunStep } from "../../../../packages/contract/src/events.ts";

const stepsPerWrite = 128;

export interface StepWriter {
	emit(step: RunStep): void;
	/** Takes no more steps, waits for the rest, and returns the first error. */
	close(): Promise<unknown>;
}

/** Writes the steps of a run in order, many at a time when they come fast. */
export function createStepWriter(
	write: (steps: readonly RunStep[]) => Promise<void>,
	signal: AbortSignal,
): StepWriter {
	const pending: RunStep[] = [];
	let writing: Promise<void> | undefined;
	let failure: unknown;
	let isOpen = true;

	async function writePending(): Promise<void> {
		while (pending.length > 0) {
			try {
				await write(pending.splice(0, stepsPerWrite));
			} catch (error) {
				failure ??= error;
			}
		}
		writing = undefined;
	}

	return {
		emit: (step) => {
			if (!isOpen || signal.aborted) return;
			pending.push(step);
			writing ??= writePending();
		},
		close: async () => {
			isOpen = false;
			await writing;
			return failure;
		},
	};
}
