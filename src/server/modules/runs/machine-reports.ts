import type {
	MachineId,
	RunId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	MachineResultRequest,
	MachineStepsRequest,
} from "../../../../packages/contract/src/machine-api.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import type { RecordSteps } from "./run-steps.ts";
import { failedWith, type RunTransitions } from "./run-transitions.ts";

export interface MachineReports {
	/** False when the machine should stop the run. */
	recordSteps(
		machineId: MachineId,
		runId: RunId,
		body: MachineStepsRequest,
	): Promise<boolean>;
	/** False when the result came too late. */
	finish(
		machineId: MachineId,
		runId: RunId,
		body: MachineResultRequest,
	): Promise<boolean>;
}

/** Takes the steps and the results that machines send. */
export function createMachineReports(
	{
		store,
		machineLeaseTtlMs,
		now,
	}: Pick<RunContext, "store" | "machineLeaseTtlMs" | "now">,
	{
		transitions,
		recordSteps,
		drainOutbox,
	}: {
		transitions: RunTransitions;
		recordSteps: RecordSteps;
		drainOutbox: () => Promise<void>;
	},
): MachineReports {
	async function openRun(
		machineId: MachineId,
		runId: RunId,
	): Promise<DurableRunRecord | undefined> {
		await drainOutbox();
		const run = await store.durableRun(runId);
		return run?.hostKind === "machine" &&
			run.machineId === machineId &&
			run.status !== "finished" &&
			!run.reranPending
			? run
			: undefined;
	}

	return {
		recordSteps: async (machineId, runId, { epoch, batch, steps }) => {
			if (epoch === undefined) return false;
			const run = await openRun(machineId, runId);
			if (run === undefined || run.cancelRequested) return false;
			const recorded = await recordSteps(run, { epoch, batch, steps });
			if (recorded === "fenced") return false;
			if (run.status === "leased") {
				const atMs = now();
				await store.renewDurableRunLease({
					runId,
					epoch: run.leaseEpoch,
					leaseExpiresAt: isoAt(atMs + machineLeaseTtlMs),
					// The run may have begun to wait since it was read above.
					expectedStatus: "leased",
					expectedLeaseHolder: run.leaseHolder ?? undefined,
					updatedAt: isoAt(atMs),
				});
			}
			return true;
		},
		finish: async (machineId, runId, body) => {
			if (body.epoch === undefined) return false;
			const run = await openRun(machineId, runId);
			if (run === undefined) return false;
			if (run.cancelRequested) {
				await transitions.settleIfCancelled(runId);
				return false;
			}
			return transitions.settle(
				run,
				body.kind === "replied"
					? {
							kind: "replied",
							reply: body.reply,
							syncError: body.syncError,
							unpushed: body.unpushed,
						}
					: failedWith(body.failure),
				{ epoch: body.epoch, requireNotReranPending: true },
			);
		},
	};
}
