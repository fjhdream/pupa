import type { RunStep } from "../../packages/contract/src/events.ts";
import type { DeliveryId, RunId } from "../../packages/contract/src/ids.ts";

export const repeatedFullRestart = (steps: readonly RunStep[] | undefined) =>
	steps?.some(
		(step) => step.kind === "note" && step.text.includes("已从头重新运行"),
	) === true;

export const disconnectedRun = (machineName: string) =>
	({
		kind: "failed",
		failure: { reason: "machine-disconnected", machineName },
	}) as const;

export const stopRepeatedRestart = <Run extends { leaseEpoch: number }>(
	settle: (
		run: Run,
		end: ReturnType<typeof disconnectedRun>,
		epoch: number | undefined,
		ifExpired: undefined,
		recoveryCard: false,
	) => Promise<unknown>,
	run: Run,
	machineName: string,
) =>
	settle(run, disconnectedRun(machineName), run.leaseEpoch, undefined, false);

export const restartNotes = (runId: RunId, interruptedMs: number) => [
	{ kind: "run.recovering" as const, runId },
	{
		kind: "run.resumed" as const,
		runId,
		interruptedMs,
		reran: true as const,
	},
];

export const noteDispatchedRestarts = async (
	jobs: readonly { runId: RunId }[],
	restarting: ReadonlySet<RunId>,
	load: (
		runId: RunId,
	) => Promise<
		{ deliveryId: DeliveryId; graceSince: string | null } | undefined
	>,
	append: (
		deliveryId: DeliveryId,
		events: ReturnType<typeof restartNotes>,
	) => Promise<unknown>,
	now: () => number,
) => {
	for (const job of jobs) {
		if (!restarting.has(job.runId)) continue;
		const run = await load(job.runId);
		if (run === undefined) continue;
		const sinceMs =
			run.graceSince === null ? now() : Date.parse(run.graceSince);
		await append(
			run.deliveryId,
			restartNotes(job.runId, Math.max(0, now() - sinceMs)),
		);
	}
};
