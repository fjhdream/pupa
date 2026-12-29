import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerKind } from "../../../../packages/contract/src/events.ts";
import type {
	DeliveryId,
	MachineId,
	RunId,
	WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	MachineHeartbeatRequest,
	MachinePullRequest,
	MachinePullResponse,
	MachineResultRequest,
	MachineStepsRequest,
} from "../../../../packages/contract/src/machine-api.ts";
import { ownerCommandHoldMs as defaultOwnerCommandHoldMs } from "../../../../packages/contract/src/owner-commands.ts";
import type { Admission } from "../../../../packages/contract/src/programs.ts";
import type { Version } from "../../../../packages/contract/src/version.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { Runners } from "../../../runtime/runner.ts";
import { coalesce } from "../../coalesce.ts";
import type { EventStream } from "../../event-stream.ts";
import {
	createLeaderGate,
	resolveReconcileIntervalMs,
} from "../../maintenance.ts";
import {
	createOwnerCommands,
	type OwnerCommands,
} from "../../owner-command-runs.ts";
import { createRecoveryCards } from "../../recovery-cards.ts";
import { settledWithin } from "../../settled-within.ts";
import type { MachineStateRecord } from "../../store.ts";
import type { ObjectStore } from "../images/index.ts";
import { finishRun, type Rooms } from "../rooms/index.ts";
import { adoptRecoveredRuns } from "./boot-adoption.ts";
import { createHolds } from "./holds.ts";
import { createMachineDispatch } from "./machine-dispatch.ts";
import {
	createMachineHeartbeats,
	type HeartbeatReply,
} from "./machine-heartbeat.ts";
import { createMachineJobs } from "./machine-jobs.ts";
import { createMachinePresence, type MachineView } from "./machine-presence.ts";
import { createMachinePulls, type PullSignals } from "./machine-pull.ts";
import { createMachineReports } from "./machine-reports.ts";
import { createMachineSyncs } from "./machine-syncs.ts";
import { disconnectGraceMs } from "./machines.ts";
import { createOutboxDrain } from "./outbox-drain.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import { createStepRecorder } from "./run-steps.ts";
import { createRunSweep } from "./run-sweep.ts";
import {
	aborted,
	createRunTransitions,
	machineNameOf,
	machineRevoked,
} from "./run-transitions.ts";
import { createServerRuns } from "./server-run.ts";
import { createServerWorker } from "./server-worker.ts";
import type { RunsStore } from "./store.ts";

const placingWaitMs = 2_000;

/** A control server moves runs along, a worker runs agents of its own. */
export type CoordinatorRole = "all" | "control" | "worker";

export interface DurableRunCoordinator {
	readonly machineLeaseTtlMs: number;
	readonly graceWindowMs: number;
	readonly sandboxWakeMs: number;
	ready(): Promise<void>;
	kickOutbox(): void;
	drainOutboxOnce(): Promise<void>;
	/**
	 * Waits until the runs that were just queued are placed, but not for long:
	 * they are safe in the outbox, and whoever queued them wants an answer.
	 */
	waitForQueuedRuns(): Promise<void>;
	reconcileOnce(): Promise<void>;
	cancelRun(deliveryId: DeliveryId, runId: RunId): Promise<void>;
	machineView(machine: MachineStateRecord): MachineView;
	isMachineOnline(machineId: MachineId): Promise<boolean>;
	isMachineMentionable(machineId: MachineId): Promise<boolean>;
	machineContract(machineId: MachineId): Promise<Version | undefined>;
	machineAdmission(
		machineId: MachineId,
		machineName: string,
		runner: RunnerKind,
	): Promise<Admission>;
	heartbeatMachine(
		machineId: MachineId,
		body: MachineHeartbeatRequest,
	): Promise<HeartbeatReply | undefined>;
	pullMachineJobs(
		machineId: MachineId,
		machineName: string,
		body: MachinePullRequest,
		options?: PullSignals,
	): Promise<MachinePullResponse | undefined>;
	recordMachineSteps(
		machineId: MachineId,
		runId: RunId,
		body: MachineStepsRequest,
	): Promise<boolean>;
	finishMachineRun(
		machineId: MachineId,
		runId: RunId,
		body: MachineResultRequest,
	): Promise<boolean>;
	askOwner: OwnerCommands["ask"];
	revokeMachine(machineId: MachineId): Promise<void>;
	shutdown(): Promise<void>;
}

export interface CoordinatorOptions {
	store: RunsStore;
	rooms: Rooms;
	eventStream: EventStream;
	objectStore: ObjectStore;
	runners: Runners;
	log: Logger;
	dataDir?: string;
	role?: CoordinatorRole;
	graceMs?: number;
	ownerCommandHoldMs?: number;
	sandboxWakeMs?: number;
	reconcileIntervalMs?: number;
	serverSyncLeaseTtlMs?: number;
	maxServerConcurrency?: number;
	now?: () => number;
}

/** Puts the parts together that take a run from its message to its end. */
export function createDurableRunCoordinator({
	store,
	rooms,
	eventStream,
	objectStore,
	runners,
	log,
	dataDir = join(tmpdir(), "pupa-workspaces"),
	role = "all",
	graceMs = disconnectGraceMs,
	ownerCommandHoldMs = defaultOwnerCommandHoldMs,
	sandboxWakeMs = 0,
	reconcileIntervalMs,
	serverSyncLeaseTtlMs = Math.max(30_000, graceMs),
	maxServerConcurrency = 8,
	now = () => Date.now(),
}: CoordinatorOptions): DurableRunCoordinator {
	const isControl = role !== "worker";
	const stop = new AbortController();
	const stopping = stop.signal;
	const context: RunContext = {
		store,
		rooms,
		eventStream,
		log,
		stopping,
		graceMs,
		sandboxWakeMs,
		machineLeaseTtlMs: Math.min(
			12_000,
			Math.max(80, Math.floor(graceMs * 0.45)),
		),
		now,
	};

	const { shareRecoveryCards, addToRecoveryCard } = createRecoveryCards({
		rooms,
		log,
	});
	const presence = createMachinePresence(context);
	const transitions = createRunTransitions(context, {
		presence,
		addToRecoveryCard,
	});
	const recordSteps = createStepRecorder(context);
	const { ask, queueOwed } = createOwnerCommands({
		store,
		rooms,
		log,
		holdMs: ownerCommandHoldMs,
		isMachineOnline: presence.isMachineOnline,
		now,
	});

	const drain = createOutboxDrain(context, transitions);
	const draining = coalesce(() => shareRecoveryCards(drain));
	async function drainOutbox(): Promise<void> {
		if (!stopping.aborted) await draining.run();
	}

	const workspacesInUse = createHolds<WorkspaceId>();
	const worker = createServerWorker(context, {
		isEnabled: role !== "control",
		objectStore,
		dataDir,
		workspacesInUse,
		runOnServer: createServerRuns(context, {
			objectStore,
			runners,
			dataDir,
			workspacesInUse,
			transitions,
			recordSteps,
		}),
		maxRuns: maxServerConcurrency,
		syncLeaseTtlMs: serverSyncLeaseTtlMs,
	});

	const pulls = createMachinePulls(context, {
		presence,
		transitions,
		syncs: createMachineSyncs(context, objectStore),
		pullJobs: createMachineDispatch(context, {
			presence,
			transitions,
			machineJobs: createMachineJobs(context, objectStore),
		}),
		drainOutbox,
	});
	const heartbeat = createMachineHeartbeats(context, {
		presence,
		transitions,
		queueOwed,
		drainOutbox,
	});
	const reports = createMachineReports(context, {
		transitions,
		recordSteps,
		drainOutbox,
	});

	const sweep = createRunSweep(context, {
		objectStore,
		presence,
		transitions,
		worker,
		queueOwed,
		drainOutbox,
	});
	let sweeping: Promise<void> | undefined;
	function reconcile(isCleanupForced: boolean): Promise<void> {
		if (!isControl || stopping.aborted) return Promise.resolve();
		sweeping ??= shareRecoveryCards(() => sweep(isCleanupForced)).finally(
			() => {
				sweeping = undefined;
			},
		);
		return sweeping;
	}

	async function drainAndPump(): Promise<void> {
		await drainOutbox();
		worker.pump();
	}

	// The next sweep reads the outbox again.
	function drainInBackground(): void {
		drainAndPump().catch((error: unknown) => {
			log.error("coordinator.outbox_failed", { error });
		});
	}

	const stopListening = eventStream.onControl((signal) => {
		switch (signal.kind) {
			case "outbox.wakeup":
				drainInBackground();
				return;
			case "run.wakeup":
				if (signal.hostKind === "server") worker.pump();
				return;
			case "run.cancel":
				worker.stopRun(signal.runId);
				return;
			case "machine.replaced":
			case "machine.revoked":
			case "machine.wakeup":
			case "sessions.revoked":
				return;
			default: {
				const _exhaustive: never = signal;
				return _exhaustive;
			}
		}
	});

	const sweepMs = resolveReconcileIntervalMs(graceMs, reconcileIntervalMs);
	const leaderGate = createLeaderGate({
		store,
		holderId: eventStream.nodeId,
		sweepMs,
		graceMs,
	});
	async function tick(): Promise<void> {
		if (await leaderGate.shouldRunTick(now())) await reconcile(false);
	}
	const sweepTimer = setInterval(() => {
		if (!isControl) {
			drainInBackground();
			return;
		}
		tick().catch((error: unknown) => {
			log.error("coordinator.reconcile_failed", { error });
		});
		worker.pump();
	}, sweepMs);
	sweepTimer.unref();

	drainInBackground();
	const booted = (
		isControl ? adoptRecoveredRuns(context) : Promise.resolve()
	).then(drainAndPump);

	/** Cancels a run that did not reach the queue yet, so it never starts. */
	async function cancelUnqueued(
		deliveryId: DeliveryId,
		runId: RunId,
	): Promise<{ machineId: MachineId | null } | undefined> {
		return rooms.withRoom(deliveryId, (room) =>
			room.transaction(async () => {
				const state = room.state();
				const run = state.runs.get(runId);
				if (run === undefined || run.status.kind === "finished") {
					return undefined;
				}
				const member = state.members.find(({ id }) => id === run.agentId);
				const agent = member?.kind === "agent" ? member.agent : undefined;
				const machine = agent?.host.kind === "machine" ? agent.host : undefined;
				await store.tombstoneDurableRunCancel(
					{
						id: run.id,
						deliveryId,
						agentId: run.agentId,
						triggerMessageId: run.triggerMessageId,
						hostKind: machine === undefined ? "server" : "machine",
						machineId: machine?.machineId ?? null,
						machineName: machine?.machineName ?? null,
						runner: agent?.runner ?? "claude-code",
						thinking: run.thinking,
						nextBatch: run.nextBatch,
						stepCount: run.steps.length,
						createdAt: run.queuedAt,
					},
					isoAt(now()),
				);
				const cancelled = await store.durableRun(runId);
				if (cancelled?.cancelRequested !== true) return undefined;
				if (cancelled.status === "finished") {
					await room.append(finishRun(state, run, aborted));
				}
				return { machineId: machine?.machineId ?? null };
			}),
		);
	}

	return {
		machineLeaseTtlMs: context.machineLeaseTtlMs,
		graceWindowMs: graceMs,
		sandboxWakeMs,
		ready: () => booted,
		kickOutbox: () => {
			drainInBackground();
			void eventStream.publishControl({ kind: "outbox.wakeup" });
		},
		drainOutboxOnce: drainOutbox,
		waitForQueuedRuns: async () => {
			await settledWithin(drainOutbox(), placingWaitMs);
		},
		reconcileOnce: () => reconcile(true),
		cancelRun: async (deliveryId, runId) => {
			let cancelled: { machineId: MachineId | null } | undefined;
			const run = await store.requestDurableRunCancel(runId, isoAt(now()));
			if (run !== undefined) {
				// A leased run ends where it runs, once its agent has stopped.
				if (run.status !== "leased") await transitions.settle(run, aborted);
				cancelled = run;
			} else if ((await store.durableRun(runId))?.status !== "finished") {
				cancelled = await cancelUnqueued(deliveryId, runId);
			}
			if (cancelled === undefined) return;
			worker.stopRun(runId);
			await eventStream.publishControl({
				kind: "run.cancel",
				runId,
				machineId: cancelled.machineId,
			});
		},
		machineView: presence.view,
		isMachineOnline: presence.isMachineOnline,
		isMachineMentionable: presence.isMentionable,
		machineContract: presence.contractOf,
		machineAdmission: presence.admission,
		heartbeatMachine: (machineId, body) =>
			shareRecoveryCards(() => heartbeat(machineId, body)),
		pullMachineJobs: pulls.pull,
		recordMachineSteps: reports.recordSteps,
		finishMachineRun: reports.finish,
		askOwner: ask,
		revokeMachine: (machineId) =>
			shareRecoveryCards(async () => {
				await drainOutbox();
				await store.clearMachineGrace(machineId);
				for (const run of await store.durableRunsOfMachine(machineId)) {
					await transitions.settle(run, machineRevoked(machineNameOf(run)));
				}
				await eventStream.publishControl({
					kind: "machine.revoked",
					machineId,
				});
			}),
		shutdown: async () => {
			if (stopping.aborted) return;
			stop.abort();
			clearInterval(sweepTimer);
			stopListening();
			await worker.close();
			await pulls.close();
			await draining.settled();
			await sweeping?.catch(() => undefined);
			await leaderGate.release();
		},
	};
}
