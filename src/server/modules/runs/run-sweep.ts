import { runMaintenanceCleanup } from "../../maintenance.ts";
import type { OwnerCommands } from "../../owner-command-runs.ts";
import type { ObjectStore } from "../images/index.ts";
import type { MachinePresence } from "./machine-presence.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext, wakeMachine } from "./run-context.ts";
import {
	aborted,
	failedWith,
	machineDisconnected,
	machineLost,
	machineNameOf,
	machineRevoked,
	type RunTransitions,
} from "./run-transitions.ts";
import type { ServerWorker } from "./server-worker.ts";

const runsPerSweep = 32;

/** Moves on every run whose time is up. One server does this at a time. */
export function createRunSweep(
	{
		store,
		eventStream,
		log,
		stopping,
		graceMs,
		machineLeaseTtlMs,
		now,
	}: RunContext,
	{
		objectStore,
		presence,
		transitions,
		worker,
		queueOwed,
		drainOutbox,
	}: {
		objectStore: ObjectStore;
		presence: MachinePresence;
		transitions: RunTransitions;
		worker: Pick<ServerWorker, "keepRun">;
		queueOwed: OwnerCommands["queueOwed"];
		drainOutbox: () => Promise<void>;
	},
): (isCleanupForced: boolean) => Promise<void> {
	const { settle } = transitions;
	const cleanupEveryMs = graceMs >= 10_000 ? 60_000 : 0;
	let lastCleanupMs = 0;

	/** One run that cannot be moved must not hold up the others. */
	async function forEach(
		runs: readonly DurableRunRecord[],
		move: (run: DurableRunRecord) => Promise<void>,
	): Promise<void> {
		for (const run of runs) {
			if (stopping.aborted) return;
			try {
				if (run.cancelRequested) {
					await settle(run, aborted);
				} else {
					await move(run);
				}
			} catch (error) {
				log.error("coordinator.sweep_run_failed", {
					deliveryId: run.deliveryId,
					runId: run.id,
					error,
				});
			}
		}
	}

	async function endLease(run: DurableRunRecord, atMs: number): Promise<void> {
		const at = isoAt(atMs);
		const guard = {
			epoch: run.leaseEpoch,
			ifExpired: { kind: "lease", at },
		} as const;
		if (run.hostKind === "server") {
			if (await worker.keepRun(run)) return;
			await settle(run, failedWith({ reason: "server-restarted" }), guard);
			return;
		}
		if (run.machineId === null) return;
		const machine = await store.machineState(run.machineId);
		const machineName = machineNameOf(run, machine);
		if (machine === undefined) {
			await settle(run, machineRevoked(machineName), guard);
			return;
		}
		const { connectionId, lastSeenAt } = machine;
		const leaseHolder = run.leaseHolder ?? undefined;
		if (
			connectionId !== null &&
			connectionId === run.leaseHolder &&
			presence.hasOpenPull(connectionId)
		) {
			await store.renewDurableRunLease({
				runId: run.id,
				epoch: run.leaseEpoch,
				leaseExpiresAt: isoAt(atMs + machineLeaseTtlMs),
				expectedLeaseHolder: leaseHolder,
				ifLeaseExpiredAt: at,
				updatedAt: at,
			});
			return;
		}
		const seenMs = lastSeenAt === null ? atMs : Date.parse(lastSeenAt);
		if (connectionId !== null && atMs - seenMs >= machineLeaseTtlMs) {
			await store.disconnectMachineSession({
				id: run.machineId,
				connectionId,
				at,
				graceMs,
			});
		}
		const deadline = isoAt(seenMs + graceMs);
		if (atMs >= seenMs + graceMs) {
			await settle(run, machineDisconnected(machineName), guard);
			return;
		}
		// A pull claimed it but never got to send it, so it may start again.
		const isUnsent = run.leaseEpoch > 0 && run.dispatchedAt === null;
		const parked = await transitions.park(run, {
			since: run.graceSince ?? isoAt(Math.min(atMs, seenMs)),
			deadline: run.graceDeadline ?? deadline,
			...(isUnsent ? { reranPending: true, requireUndispatched: true } : {}),
			expectedLeaseHolder: leaseHolder,
			ifLeaseExpiredAt: at,
		});
		if (parked === undefined) return;
		await store.noteMachineGrace(run.machineId, deadline, at);
		if (isUnsent) await wakeMachine(eventStream, run.machineId);
	}

	async function endGrace(run: DurableRunRecord, atMs: number): Promise<void> {
		await settle(run, machineLost(run), {
			epoch: run.leaseEpoch,
			ifExpired: { kind: "grace", at: isoAt(atMs) },
		});
		if (run.machineId === null) return;
		const graceUntil = (await store.machineState(run.machineId))?.graceUntil;
		if (typeof graceUntil === "string" && Date.parse(graceUntil) <= atMs) {
			await store.clearMachineGrace(run.machineId);
		}
	}

	/** The agent is done, but its result does not arrive. */
	async function endSettling(
		run: DurableRunRecord,
		atMs: number,
	): Promise<void> {
		const until = run.graceDeadline ?? run.leaseExpiresAt;
		if (until === null || Date.parse(until) > atMs) return;
		if (run.graceDeadline === null && run.machineId !== null) {
			const machine = await store.machineState(run.machineId);
			const deadlineMs = presence.graceDeadlineMs(machine);
			if (deadlineMs > atMs) {
				await store.renewDurableRunLease({
					runId: run.id,
					epoch: run.leaseEpoch,
					leaseExpiresAt: null,
					status: "settling",
					expectedStatus: "settling",
					graceDeadline: isoAt(deadlineMs),
					updatedAt: isoAt(atMs),
				});
				return;
			}
		}
		await settle(run, machineDisconnected(machineNameOf(run)), {
			epoch: run.leaseEpoch,
			ifExpired: { kind: "settling", at: isoAt(atMs) },
		});
	}

	async function moveUnfinished(
		run: DurableRunRecord,
		atMs: number,
	): Promise<void> {
		if (run.status === "settling") {
			await endSettling(run, atMs);
		} else if (
			run.status === "queued" &&
			run.hostKind === "machine" &&
			run.graceDeadline === null
		) {
			await transitions.placeQueued(run, atMs);
		}
	}

	async function sweepRuns(): Promise<void> {
		const atMs = now();
		await forEach(
			await store.expiredLeasedRuns(isoAt(atMs), runsPerSweep),
			(run) => endLease(run, atMs),
		);
		await forEach(
			await store.expiredWaitingRuns(isoAt(atMs), runsPerSweep),
			(run) => endGrace(run, atMs),
		);
		await forEach(await store.unfinishedDurableRuns(), (run) =>
			moveUnfinished(run, atMs),
		);
	}

	async function cleanUp(isForced: boolean): Promise<void> {
		const nowMs = now();
		if (!isForced && nowMs - lastCleanupMs < cleanupEveryMs) return;
		lastCleanupMs = nowMs;
		await runMaintenanceCleanup({
			store,
			objectStore,
			nowMs,
			isStopping: () => stopping.aborted,
		});
	}

	return async function sweep(isCleanupForced) {
		const failures: unknown[] = [];
		const steps = [
			queueOwed,
			drainOutbox,
			sweepRuns,
			() => cleanUp(isCleanupForced),
		];
		// What one step cannot do now must not keep the others from their work.
		for (const step of steps) {
			try {
				await step();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length > 0) throw failures[0];
	};
}
