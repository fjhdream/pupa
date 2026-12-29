import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";

export const serverLeaseTtlMs = 1_500;

/** Keeps a run that this server works on. Undefined when the run is over. */
export function renewServerLease(
	{ store, now }: Pick<RunContext, "store" | "now">,
	run: Pick<DurableRunRecord, "id" | "leaseEpoch">,
): Promise<DurableRunRecord | undefined> {
	const atMs = now();
	return store.renewDurableRunLease({
		runId: run.id,
		epoch: run.leaseEpoch,
		leaseExpiresAt: isoAt(atMs + serverLeaseTtlMs),
		updatedAt: isoAt(atMs),
	});
}
