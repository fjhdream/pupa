import type {
	RunId,
	WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import { coalesce } from "../../coalesce.ts";
import type { WorkspaceSyncRecord } from "../../store.ts";
import type { ObjectStore } from "../images/index.ts";
import {
	runClaimedServerSync,
	ServerWorkspaceNotFoundError,
} from "../workspaces/index.ts";
import type { Holds } from "./holds.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import { renewServerLease, serverLeaseTtlMs } from "./server-lease.ts";

export interface ServerWorker {
	/** Takes the runs and workspace syncs that wait for a server. */
	pump(): void;
	stopRun(runId: RunId): void;
	/** Renews a run this server still works on. False when it is not one. */
	keepRun(run: DurableRunRecord): Promise<boolean>;
	/** Stops all work and waits for it. */
	close(): Promise<void>;
}

export function createServerWorker(
	context: RunContext,
	{
		isEnabled,
		objectStore,
		dataDir,
		workspacesInUse,
		runOnServer,
		maxRuns,
		syncLeaseTtlMs,
	}: {
		isEnabled: boolean;
		objectStore: ObjectStore;
		dataDir: string;
		workspacesInUse: Holds<WorkspaceId>;
		runOnServer: (
			run: DurableRunRecord,
			controller: AbortController,
		) => Promise<void>;
		maxRuns: number;
		syncLeaseTtlMs: number;
	},
): ServerWorker {
	const { store, eventStream, log, stopping, now } = context;
	const syncHost = {
		...context,
		objectStore,
		dataDir,
		renewEveryMs: Math.max(50, Math.min(5_000, Math.floor(syncLeaseTtlMs / 3))),
	};
	const runs = new Map<RunId, AbortController>();
	const syncs = new Set<AbortController>();
	const working = new Set<Promise<void>>();
	const claiming = coalesce(claimWork);

	function pump(): void {
		if (!isEnabled || stopping.aborted) return;
		void claiming.run();
	}

	function track(work: Promise<void>): void {
		const tracked = work.finally(() => {
			working.delete(tracked);
			pump();
		});
		working.add(tracked);
	}

	async function workOnRun(run: DurableRunRecord): Promise<void> {
		const controller = new AbortController();
		runs.set(run.id, controller);
		try {
			await runOnServer(run, controller);
		} catch (error) {
			log.error("run.lifecycle_failed", {
				deliveryId: run.deliveryId,
				runId: run.id,
				error,
			});
		} finally {
			runs.delete(run.id);
		}
	}

	async function releaseSync(sync: WorkspaceSyncRecord): Promise<void> {
		await store
			.releaseServerWorkspaceSync({
				syncId: sync.id,
				claimOwner: eventStream.nodeId,
				claimEpoch: sync.claimEpoch,
				updatedAt: isoAt(now()),
			})
			// Another server takes it once the claim is stale.
			.catch(() => undefined);
	}

	async function workOnSync(sync: WorkspaceSyncRecord): Promise<void> {
		const controller = new AbortController();
		syncs.add(controller);
		const release = workspacesInUse.hold(sync.workspaceId);
		try {
			const outcome = await runClaimedServerSync(syncHost, sync, controller);
			if (outcome.kind === "lost") {
				if (stopping.aborted) await releaseSync(sync);
				return;
			}
			if (
				outcome.kind === "failed" &&
				// A workspace that is gone leaves nothing to sync.
				!(outcome.error instanceof ServerWorkspaceNotFoundError)
			) {
				log.error("workspace.server_sync_failed", {
					syncId: sync.id,
					workspaceId: sync.workspaceId,
					error: outcome.error,
				});
			}
			// A run or another sync may have waited for this workspace.
			if (!stopping.aborted) {
				await eventStream.publishControl({
					kind: "run.wakeup",
					hostKind: "server",
					machineId: null,
				});
			}
		} catch (error) {
			log.error("workspace.server_sync_failed", {
				syncId: sync.id,
				workspaceId: sync.workspaceId,
				error,
			});
		} finally {
			release();
			syncs.delete(controller);
		}
	}

	async function claimWork(): Promise<void> {
		try {
			if (stopping.aborted) return;
			const atMs = now();
			const claimedSyncs = await store.claimPendingServerWorkspaceSyncs(
				eventStream.nodeId,
				isoAt(atMs),
				isoAt(atMs - syncLeaseTtlMs),
				workspacesInUse.keys(),
			);
			for (const sync of claimedSyncs) {
				if (stopping.aborted) {
					await releaseSync(sync);
				} else {
					track(workOnSync(sync));
				}
			}
			while (!stopping.aborted && runs.size < maxRuns) {
				const claimMs = now();
				const run = await store.claimServerRun(
					eventStream.nodeId,
					isoAt(claimMs),
					isoAt(claimMs + serverLeaseTtlMs),
				);
				if (run === undefined) return;
				track(workOnRun(run));
			}
		} catch (error) {
			log.error("coordinator.worker_failed", { error });
		}
	}

	return {
		pump,
		stopRun: (runId) => runs.get(runId)?.abort(),
		keepRun: async (run) => {
			if (run.leaseHolder !== eventStream.nodeId || !runs.has(run.id)) {
				return false;
			}
			await renewServerLease(context, run);
			return true;
		},
		close: async () => {
			await claiming.settled();
			for (const controller of [...runs.values(), ...syncs]) {
				controller.abort();
			}
			await Promise.allSettled(working);
		},
	};
}
