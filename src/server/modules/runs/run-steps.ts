import type {
	EventBody,
	RunStep,
} from "../../../../packages/contract/src/events.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";

const maxStepsPerRun = 2000;

const stepsCut: RunStep = {
	kind: "note",
	text: `This run took more than ${maxStepsPerRun} steps. Further steps are not shown.`,
};

export type RecordSteps = (
	run: Pick<DurableRunRecord, "deliveryId" | "id">,
	report: { epoch: number; batch?: number; steps: readonly RunStep[] },
) => Promise<"ok" | "duplicate_batch" | "fenced">;

/** Counts the steps of a run and shows them in its room, together. */
export function createStepRecorder({
	store,
	rooms,
	now,
}: Pick<RunContext, "store" | "rooms" | "now">): RecordSteps {
	return async function recordSteps(run, { epoch, batch, steps }) {
		const updatedAt = isoAt(now());
		const recorded = await rooms.withRoom(run.deliveryId, (room) =>
			room.transaction(async () => {
				const counted = await store.recordDurableRunSteps({
					runId: run.id,
					epoch,
					batch,
					count: steps.length,
					maxSteps: maxStepsPerRun,
					updatedAt,
				});
				if (counted.kind !== "ok") return counted.kind;
				const shown = steps.slice(0, counted.acceptCount);
				if (counted.addCutNote) shown.push(stepsCut);
				if (shown.length > 0) {
					await room.append(
						shown.map(
							(step): EventBody => ({
								kind: "run.progress",
								runId: run.id,
								step,
								...(batch === undefined ? {} : { batch }),
							}),
						),
					);
				}
				return counted.kind;
			}),
		);
		return recorded ?? "fenced";
	};
}
