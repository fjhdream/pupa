import type { RunStep } from "../../packages/contract/src/events.ts";
import type {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	RunId,
} from "../../packages/contract/src/ids.ts";
import type { Rooms } from "./modules/rooms/index.ts";
import type { Store } from "./store.ts";

type DurableRunRecord = NonNullable<Awaited<ReturnType<Store["durableRun"]>>>;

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

export type DispatchStore = Pick<
	Store,
	| "durableRun"
	| "machineState"
	| "markMachineRunsDispatched"
	| "releaseDroppedMachineRun"
	| "renewDurableRunLease"
>;

export type PreparedMachineJob<Job extends { runId: RunId; epoch?: number }> = {
	claimed: DurableRunRecord;
	job: Job;
	restarting: boolean;
};

export type ReleaseRestore = {
	undoRestart?: boolean;
	graceSince?: string | null;
	graceDeadline?: string | null;
};

export const releaseUndeliveredMachineJob = async ({
	store,
	connectionId,
	graceMs,
	inFlightClaims,
	settleAborted,
	runId,
	epoch,
	atMs,
	restore,
	wakePulls,
}: {
	store: DispatchStore;
	connectionId: MachineConnectionId;
	graceMs: number;
	inFlightClaims: Map<RunId, number>;
	settleAborted: (run: DurableRunRecord) => Promise<unknown>;
	/** Tells the pulls of this machine that it has a job to claim again. */
	wakePulls: () => Promise<unknown>;
	runId: RunId;
	epoch?: number;
	atMs: number;
	restore?: ReleaseRestore;
}) => {
	const atIso = new Date(atMs).toISOString();
	inFlightClaims.delete(runId);
	const latest = await store.durableRun(runId);
	if (latest === undefined || latest.status === "finished") return;
	if (latest.cancelRequested) {
		await settleAborted(latest);
	} else if (
		latest.leaseHolder === connectionId &&
		latest.leaseEpoch === epoch &&
		(latest.status === "leased" ||
			(latest.status === "waiting" &&
				!latest.reranPending &&
				(latest.dispatchedAt === null || restore?.undoRestart === true)))
	) {
		if (latest.status === "leased" && latest.startedAt === null) {
			await store.releaseDroppedMachineRun({
				runId: latest.id,
				epoch: latest.leaseEpoch,
				connectionId,
				updatedAt: atIso,
			});
		} else if (latest.startedAt !== null) {
			await store.renewDurableRunLease({
				runId: latest.id,
				epoch: latest.leaseEpoch,
				leaseExpiresAt: null,
				status: "waiting",
				reranPending: true,
				graceSince: latest.graceSince ?? restore?.graceSince ?? atIso,
				graceDeadline:
					latest.graceDeadline ??
					restore?.graceDeadline ??
					new Date(atMs + graceMs).toISOString(),
				dispatchedAt: null,
				...(restore?.undoRestart === true ? { fullRestarts: 0 } : {}),
				expectedLeaseHolder: connectionId,
				updatedAt: atIso,
			});
		}
		await wakePulls();
	}
};

export const dispatchMachineJobs = async <
	Job extends { runId: RunId; epoch?: number },
>({
	prepared,
	store,
	rooms,
	machineId,
	machineName,
	connectionId,
	ttlMs,
	graceMs,
	inFlightClaims,
	signal,
	legacyDelivery,
	settleAborted,
	settleFailureOrAbort,
	wakePulls,
	now,
}: {
	prepared: readonly PreparedMachineJob<Job>[];
	store: DispatchStore;
	rooms: Rooms;
	machineId: MachineId;
	machineName: string;
	connectionId: MachineConnectionId;
	ttlMs: number;
	graceMs: number;
	inFlightClaims: Map<RunId, number>;
	signal?: AbortSignal;
	legacyDelivery?: {
		isCancelled: (runId: RunId) => boolean;
		deliverJob: (job: Job) => void;
	};
	settleAborted: (run: DurableRunRecord) => Promise<unknown>;
	settleFailureOrAbort: (
		run: DurableRunRecord,
		end: ReturnType<typeof disconnectedRun>,
		epoch: number | undefined,
		ifExpired: undefined,
		recoveryCard: false,
	) => Promise<unknown>;
	wakePulls: () => Promise<unknown>;
	now: () => number;
}): Promise<Job[]> => {
	const release = (
		item: PreparedMachineJob<Job>,
		atMs: number,
		restore?: ReleaseRestore,
	) =>
		releaseUndeliveredMachineJob({
			store,
			connectionId,
			graceMs,
			inFlightClaims,
			settleAborted,
			runId: item.claimed.id,
			epoch: item.claimed.leaseEpoch,
			atMs,
			restore,
			wakePulls,
		});

	const noteDispatchedRestart = async (item: PreparedMachineJob<Job>) =>
		(await rooms.withRoom(item.claimed.deliveryId as DeliveryId, (room) =>
			room.transaction(async () => {
				if (signal?.aborted) return "aborted" as const;
				if (legacyDelivery?.isCancelled(item.claimed.id)) {
					return "cancelled" as const;
				}
				const existing = room.state().runs.get(item.claimed.id);
				if (existing === undefined || existing.status.kind === "finished") {
					return "finished" as const;
				}
				const latest = await store.durableRun(item.claimed.id);
				if (latest === undefined || latest.status === "finished") {
					return "finished" as const;
				}
				if (latest.cancelRequested) return "cancelled" as const;
				if (
					latest.status !== "leased" ||
					latest.leaseEpoch !== item.claimed.leaseEpoch ||
					latest.leaseHolder !== connectionId
				) {
					return "fenced" as const;
				}
				const currentMachine = await store.machineState(machineId);
				if (
					currentMachine === undefined ||
					currentMachine.connectionId !== connectionId
				) {
					return "fenced" as const;
				}
				const noteMs = now();
				const noteIso = new Date(noteMs).toISOString();
				const stamped = await store.renewDurableRunLease({
					runId: item.claimed.id,
					epoch: item.claimed.leaseEpoch,
					leaseExpiresAt: new Date(noteMs + ttlMs).toISOString(),
					expectedStatus: "leased",
					expectedLeaseHolder: connectionId,
					requireConnectionId: connectionId,
					dispatchedAt: noteIso,
					updatedAt: noteIso,
				});
				if (stamped === undefined) return "fenced" as const;
				const sinceMs =
					item.claimed.graceSince === null
						? noteMs
						: Date.parse(item.claimed.graceSince);
				await room.append(
					restartNotes(item.claimed.id, Math.max(0, noteMs - sinceMs)),
				);
				return "noted" as const;
			}),
		)) ?? "finished";

	if (prepared.length === 0) return [];
	if (signal?.aborted) {
		for (const item of prepared) await release(item, now());
		return [];
	}
	const toDispatch: PreparedMachineJob<Job>[] = [];
	for (const item of prepared) {
		if (legacyDelivery?.isCancelled(item.claimed.id)) {
			await release(item, now());
		} else {
			toDispatch.push(item);
		}
	}
	if (toDispatch.length === 0) return [];
	const dispatchMs = now();
	const dispatchedIds = await store.markMachineRunsDispatched({
		runs: toDispatch.map((item) => ({
			runId: item.claimed.id,
			epoch: item.claimed.leaseEpoch,
			restarting: item.restarting,
		})),
		connectionId,
		dispatchedAt: new Date(dispatchMs).toISOString(),
		leaseExpiresAt: new Date(dispatchMs + ttlMs).toISOString(),
	});
	const accepted: PreparedMachineJob<Job>[] = [];
	for (const item of toDispatch) {
		if (dispatchedIds.has(item.claimed.id)) {
			accepted.push(item);
			continue;
		}
		const latest = await store.durableRun(item.claimed.id);
		if (
			item.restarting &&
			latest !== undefined &&
			latest.status === "leased" &&
			latest.leaseHolder === connectionId &&
			latest.leaseEpoch === item.claimed.leaseEpoch &&
			latest.fullRestarts > 0 &&
			!latest.cancelRequested
		) {
			inFlightClaims.delete(item.claimed.id);
			await stopRepeatedRestart(
				settleFailureOrAbort,
				item.claimed,
				machineName,
			);
		} else {
			await release(item, dispatchMs);
		}
	}
	if (accepted.length === 0) return [];
	if (signal?.aborted) {
		for (const item of accepted) {
			await release(item, now(), {
				undoRestart: item.restarting,
				graceSince: item.claimed.graceSince,
				graceDeadline: item.claimed.graceDeadline,
			});
		}
		return [];
	}
	const jobs: Job[] = [];
	for (const item of accepted) {
		if (!item.restarting) {
			if (signal?.aborted || legacyDelivery?.isCancelled(item.claimed.id)) {
				await release(item, now());
				continue;
			}
			legacyDelivery?.deliverJob(item.job);
			jobs.push(item.job);
			continue;
		}
		const outcome = await noteDispatchedRestart(item);
		if (outcome === "noted") {
			if (signal?.aborted || legacyDelivery?.isCancelled(item.claimed.id)) {
				await release(item, now());
				continue;
			}
			legacyDelivery?.deliverJob(item.job);
			jobs.push(item.job);
		} else if (
			outcome === "aborted" ||
			outcome === "cancelled" ||
			outcome === "fenced"
		) {
			await release(item, now(), {
				undoRestart: true,
				graceSince: item.claimed.graceSince,
				graceDeadline: item.claimed.graceDeadline,
			});
		}
	}
	return jobs;
};
