import type { RunFailure } from "../../../../packages/contract/src/events.ts";
import type { RunId } from "../../../../packages/contract/src/ids.ts";
import type { createRecoveryCards } from "../../recovery-cards.ts";
import type { MachineStateRecord } from "../../store.ts";
import { finishRun, type RunEnd } from "../rooms/index.ts";
import {
	didMachineRunSyncWorkspace,
	withRunSyncOutcome,
} from "../workspaces/index.ts";
import type { MachinePresence } from "./machine-presence.ts";
import type {
	DurableRunExpiryGuard,
	DurableRunRecord,
	RenewDurableRunLeaseInput,
} from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";

type FailedEnd = Extract<RunEnd, { kind: "failed" }>;

const unnamedMachine = "这台机器";

export const aborted = { kind: "aborted" } as const;

export function machineNameOf(
	run: Pick<DurableRunRecord, "machineName">,
	machine?: MachineStateRecord,
): string {
	return run.machineName ?? machine?.name ?? unnamedMachine;
}

export function failedWith(failure: RunFailure): FailedEnd {
	return { kind: "failed", failure };
}

export function agentFailed(detail: string): FailedEnd {
	return failedWith({ reason: "agent", detail });
}

export const missingParticipant = agentFailed(
	"The agent or the message that started this run is missing.",
);

export function machineRevoked(machineName: string): FailedEnd {
	return failedWith({ reason: "machine-revoked", machineName });
}

export function machineDisconnected(machineName: string): FailedEnd {
	return failedWith({ reason: "machine-disconnected", machineName });
}

/** How a run ends when its machine did not come back in time. */
export function machineLost(
	run: Pick<DurableRunRecord, "machineName" | "startedAt">,
): FailedEnd {
	const machineName = machineNameOf(run);
	return run.startedAt === null
		? failedWith({ reason: "machine-offline", machineName })
		: machineDisconnected(machineName);
}

function recoveryCauseOf(end: RunEnd): "revoked" | "timeout" | undefined {
	if (end.kind !== "failed") return undefined;
	switch (end.failure.reason) {
		case "machine-revoked":
			return "revoked";
		case "machine-disconnected":
		case "machine-offline":
			return "timeout";
		default:
			return undefined;
	}
}

export interface SettleOptions {
	/** Settles only while the run is on this lease. */
	epoch?: number;
	ifExpired?: DurableRunExpiryGuard;
	requireNotReranPending?: boolean;
	/** False when a card would only repeat what the run already says. */
	recoveryCard?: boolean;
	clearWorkspaceSyncError?: boolean;
}

export interface ParkOptions
	extends Pick<
		RenewDurableRunLeaseInput,
		| "expectedLeaseHolder"
		| "expectedStatus"
		| "ifLeaseExpiredAt"
		| "requireUndispatched"
		| "reranPending"
	> {
	since: string;
	deadline: string;
}

export interface RunTransitions {
	/**
	 * Ends a run in the database and in its room, together. When the run may not
	 * end this way because someone stopped it, it ends as stopped, and the answer
	 * is false.
	 */
	settle(
		run: Pick<DurableRunRecord, "deliveryId" | "id">,
		end: RunEnd,
		options?: SettleOptions,
	): Promise<boolean>;
	/** Ends a run that someone stopped. True when it was stopped. */
	settleIfCancelled(runId: RunId): Promise<boolean>;
	/** Lets a run wait for its machine, and tells the room. */
	park(
		run: DurableRunRecord,
		options: ParkOptions,
	): Promise<DurableRunRecord | undefined>;
	/**
	 * A queued run stays queued while its machine is online. Otherwise it waits
	 * for the machine, or ends when the machine will not come back.
	 */
	placeQueued(run: DurableRunRecord, atMs: number): Promise<void>;
	/** Tells the room that a run which waited goes on. */
	resume(
		run: Pick<DurableRunRecord, "deliveryId" | "id">,
		interruptedMs: number,
	): Promise<void>;
}

export function createRunTransitions(
	{ store, rooms, eventStream, log, now }: RunContext,
	{
		presence,
		addToRecoveryCard,
	}: {
		presence: MachinePresence;
		addToRecoveryCard: ReturnType<
			typeof createRecoveryCards
		>["addToRecoveryCard"];
	},
): RunTransitions {
	async function commitEnd(
		run: Pick<DurableRunRecord, "deliveryId" | "id">,
		end: RunEnd,
		{ clearWorkspaceSyncError = false, ...options }: SettleOptions,
	): Promise<DurableRunRecord | "fenced"> {
		const input = {
			runId: run.id,
			epoch: options.epoch,
			ifExpired: options.ifExpired,
			requireUncancelled: end.kind !== "aborted",
			requireNotReranPending: options.requireNotReranPending,
			updatedAt: isoAt(now()),
		};
		const inRoom = await rooms.withRoom(run.deliveryId, (room) =>
			room.transaction(async () => {
				const settled = await store.settleDurableRun(input);
				if (settled === "fenced") return settled;
				await room.append((state) => {
					if (state.runs.get(settled.id)?.status.kind === "finished") return [];
					const events = finishRun(state, settled, end, settled.seenContext);
					if (end.kind !== "replied") return events;
					return withRunSyncOutcome(state, settled.agentId, events, {
						syncError: end.syncError,
						synced:
							clearWorkspaceSyncError ||
							(settled.hostKind === "machine" &&
								didMachineRunSyncWorkspace(settled.job, end.reply)),
					});
				});
				return settled;
			}),
		);
		// Without a room, only the row is left to end.
		return inRoom ?? store.settleDurableRun(input);
	}

	async function settle(
		run: Pick<DurableRunRecord, "deliveryId" | "id">,
		end: RunEnd,
		options: SettleOptions = {},
	): Promise<boolean> {
		const settled = await commitEnd(run, end, options);
		if (settled === "fenced") {
			if (end.kind !== "aborted") await settleIfCancelled(run.id);
			return false;
		}
		const cause = recoveryCauseOf(end);
		if (
			cause !== undefined &&
			options.recoveryCard !== false &&
			settled.hostKind === "machine" &&
			settled.machineId !== null
		) {
			addToRecoveryCard(settled.id, {
				deliveryId: settled.deliveryId,
				machineId: settled.machineId,
				machineName: machineNameOf(settled),
				cause,
			});
		}
		log.info("run.finished", {
			deliveryId: settled.deliveryId,
			runId: settled.id,
			end: end.kind,
		});
		await eventStream.publishControl({
			kind: "run.wakeup",
			hostKind: settled.hostKind,
			machineId: settled.machineId,
		});
		return true;
	}

	async function settleIfCancelled(runId: RunId): Promise<boolean> {
		const latest = await store.durableRun(runId);
		if (
			latest === undefined ||
			latest.status === "finished" ||
			!latest.cancelRequested
		) {
			return false;
		}
		await settle(latest, aborted);
		return true;
	}

	async function park(
		run: DurableRunRecord,
		{ since, deadline, ...guards }: ParkOptions,
	): Promise<DurableRunRecord | undefined> {
		const parked = await store.renewDurableRunLease({
			...guards,
			runId: run.id,
			epoch: run.leaseEpoch,
			leaseExpiresAt: null,
			status: "waiting",
			graceSince: since,
			graceDeadline: deadline,
			updatedAt: isoAt(now()),
		});
		if (parked === undefined) return undefined;
		await rooms.withRoom(run.deliveryId, (room) =>
			room.append((state) => {
				const status = state.runs.get(run.id)?.status.kind;
				return status === undefined ||
					status === "waiting" ||
					status === "finished"
					? []
					: [{ kind: "run.waiting", runId: run.id, since, deadline }];
			}),
		);
		return parked;
	}

	async function placeQueued(
		run: DurableRunRecord,
		atMs: number,
	): Promise<void> {
		if (run.machineId === null) return;
		const machine = await store.machineState(run.machineId);
		const machineName = machineNameOf(run, machine);
		if (machine === undefined) {
			await settle(run, machineRevoked(machineName), { epoch: run.leaseEpoch });
			return;
		}
		if (presence.isOnline(machine, atMs)) return;
		const deadlineMs = presence.graceDeadlineMs(machine);
		if (deadlineMs <= atMs) {
			await settle(
				run,
				failedWith({ reason: "machine-offline", machineName }),
				{ epoch: run.leaseEpoch },
			);
			return;
		}
		await park(run, {
			since: isoAt(atMs),
			deadline: isoAt(deadlineMs),
			expectedStatus: "queued",
		});
	}

	async function resume(
		run: Pick<DurableRunRecord, "deliveryId" | "id">,
		interruptedMs: number,
	): Promise<void> {
		await rooms.withRoom(run.deliveryId, (room) =>
			room.append((state) => {
				const status = state.runs.get(run.id)?.status.kind;
				return status === undefined || status === "finished"
					? []
					: [
							{ kind: "run.recovering", runId: run.id },
							{
								kind: "run.resumed",
								runId: run.id,
								interruptedMs,
								reran: false,
							},
						];
			}),
		);
	}

	return { settle, settleIfCancelled, park, placeQueued, resume };
}
