import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import type {
	MachinePullRequest,
	MachinePullResponse,
} from "../../../../packages/contract/src/machine-api.ts";
import type { ControlSignal } from "../../event-stream.ts";
import type { createMachineDispatch } from "./machine-dispatch.ts";
import type { MachinePresence } from "./machine-presence.ts";
import type { MachineSyncs } from "./machine-syncs.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import type { RunTransitions } from "./run-transitions.ts";

export interface PullSignals {
	/** Aborted when the machine goes away. */
	signal?: AbortSignal;
	/** Aborted when this server starts to close. */
	serverClosing?: AbortSignal;
}

export interface MachinePulls {
	/** Undefined when the machine was revoked. */
	pull(
		machineId: MachineId,
		machineName: string,
		body: MachinePullRequest,
		signals?: PullSignals,
	): Promise<MachinePullResponse | undefined>;
	/** Waits until no pull touches the database any more. */
	close(): Promise<void>;
}

function nothing(): MachinePullResponse {
	return { replaced: false, jobs: [], abortRunIds: [], syncTasks: [] };
}

function isEmpty(answer: MachinePullResponse): boolean {
	return (
		answer.jobs.length === 0 &&
		answer.abortRunIds.length === 0 &&
		(answer.syncTasks ?? []).length === 0
	);
}

function isAnyOf(...signals: Array<AbortSignal | undefined>): boolean {
	return signals.some((signal) => signal?.aborted === true);
}

/** Answers the long polls of machines. */
export function createMachinePulls(
	{ store, eventStream, stopping, graceMs, now }: RunContext,
	{
		presence,
		transitions,
		syncs,
		pullJobs,
		drainOutbox,
	}: {
		presence: MachinePresence;
		transitions: RunTransitions;
		syncs: MachineSyncs;
		pullJobs: ReturnType<typeof createMachineDispatch>;
		drainOutbox: () => Promise<void>;
	},
): MachinePulls {
	const working = new Set<Promise<unknown>>();

	function track<T>(work: Promise<T>): Promise<T> {
		working.add(work);
		return work.finally(() => working.delete(work));
	}

	/** The machine went away without a word: its runs wait for it. */
	async function disconnect(
		machineId: MachineId,
		{ connectionId }: MachinePullRequest,
	): Promise<void> {
		const at = isoAt(now());
		const session = await store.disconnectMachineSession({
			id: machineId,
			connectionId,
			at,
			graceMs,
			anchorAtDisconnect: true,
		});
		if (session === undefined) return;
		for (const run of await store.durableRunsOfMachine(machineId)) {
			if (run.leaseHolder === connectionId) {
				await suspend(run, at, session.graceUntil);
			}
		}
	}

	async function suspend(
		run: DurableRunRecord,
		at: string,
		graceUntil: string,
	): Promise<void> {
		const leaseHolder = run.leaseHolder ?? undefined;
		if (run.status === "leased") {
			await transitions.park(run, {
				since: run.graceSince ?? at,
				deadline: run.graceDeadline ?? graceUntil,
				expectedLeaseHolder: leaseHolder,
			});
		} else if (run.status === "settling" && run.graceDeadline === null) {
			await store.renewDurableRunLease({
				runId: run.id,
				epoch: run.leaseEpoch,
				leaseExpiresAt: null,
				status: "settling",
				graceSince: run.graceSince ?? at,
				graceDeadline: graceUntil,
				expectedLeaseHolder: leaseHolder,
				updatedAt: at,
			});
		}
	}

	async function pull(
		machineId: MachineId,
		machineName: string,
		body: MachinePullRequest,
		{ signal, serverClosing }: PullSignals = {},
	): Promise<MachinePullResponse | undefined> {
		const { connectionId, freeSlots, waitMs } = body;
		if (isAnyOf(stopping, serverClosing)) return nothing();

		function concernsMachine(control: ControlSignal): boolean {
			switch (control.kind) {
				case "outbox.wakeup":
					return true;
				case "run.wakeup":
				case "run.cancel":
				case "machine.replaced":
				case "machine.revoked":
					return control.machineId === machineId;
				default:
					return false;
			}
		}

		async function scan(): Promise<MachinePullResponse | undefined> {
			await drainOutbox();
			const pulled = await pullJobs({
				machineId,
				machineName,
				connectionId,
				freeSlots,
				signal,
			});
			if ("loss" in pulled) {
				if (pulled.loss === "revoked") return undefined;
				return { ...nothing(), replaced: pulled.loss === "replaced" };
			}
			const answer = { ...nothing(), ...pulled };
			if (signal?.aborted || pulled.jobs.length > 0) return answer;
			return { ...answer, syncTasks: await syncs.claim(machineId) };
		}

		/**
		 * Most pulls find nothing. One statement settles that. Only a pull that
		 * will wait may use it: it already listens for wakeups, and so hears of
		 * whatever commits after the statement's snapshot.
		 */
		async function isIdle(): Promise<boolean> {
			if (waitMs <= 0 || freeSlots <= 0) return false;
			const atMs = now();
			return store.touchIdleMachine({
				id: machineId,
				connectionId,
				at: isoAt(atMs),
				staleSyncBefore: isoAt(atMs - syncs.staleMs),
			});
		}

		async function firstLook(): Promise<MachinePullResponse | undefined> {
			return (await isIdle()) ? nothing() : scan();
		}

		async function leave(): Promise<MachinePullResponse> {
			if (
				!isAnyOf(stopping, serverClosing) &&
				!presence.hasOpenPull(connectionId)
			) {
				await track(disconnect(machineId, body));
			}
			return nothing();
		}

		/**
		 * A sync task can be given back, a job that is marked as sent cannot: it
		 * has to reach the machine even while this server closes.
		 */
		async function answerWith(
			found: MachinePullResponse | undefined,
		): Promise<MachinePullResponse | undefined> {
			if (found === undefined || found.replaced) return found;
			if (!isAnyOf(signal, stopping, serverClosing)) return found;
			await track(syncs.release(machineId, found.syncTasks ?? []));
			return signal?.aborted ? leave() : { ...found, syncTasks: [] };
		}

		const endPull = signal?.aborted
			? undefined
			: presence.holdPull(connectionId);
		if (endPull !== undefined) {
			signal?.addEventListener("abort", endPull, { once: true });
		}
		let isWoken = false;
		const stopListening = eventStream.onControl((control) => {
			if (concernsMachine(control)) isWoken = true;
		});
		try {
			const first = await answerWith(await track(firstLook()));
			if (
				first === undefined ||
				first.replaced ||
				!isEmpty(first) ||
				waitMs <= 0 ||
				isAnyOf(signal, stopping, serverClosing)
			) {
				return first;
			}
			if (!isWoken) {
				isWoken = await eventStream.waitForSignal(
					concernsMachine,
					waitMs,
					signal !== undefined && serverClosing !== undefined
						? AbortSignal.any([signal, serverClosing])
						: (signal ?? serverClosing),
				);
			}
			if (signal?.aborted) return await leave();
			// Without a wakeup a second scan would repeat the first. The machine
			// pulls again at once, and that scan finds what a lost wakeup missed.
			if (!isWoken || isAnyOf(stopping, serverClosing)) return nothing();
			return await answerWith(await track(scan()));
		} finally {
			stopListening();
			if (endPull !== undefined) {
				signal?.removeEventListener("abort", endPull);
				endPull();
			}
		}
	}

	return {
		pull,
		close: async () => {
			await Promise.allSettled(working);
		},
	};
}
