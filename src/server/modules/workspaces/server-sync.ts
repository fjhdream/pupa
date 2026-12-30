import { executionWorkspace } from "../../../runtime/workspace.ts";
import type { WorkspaceSyncRecord } from "../../store.ts";
import type { ObjectStore } from "../images/index.ts";
import type { Rooms } from "../rooms/index.ts";
import { pullServerWorkspace } from "./pull-workspace.ts";
import { publishOutboxAndPushServerWorkspace } from "./push-workspace.ts";
import { deliveryTransaction } from "./room-artifacts.ts";
import type { WorkspaceRecord } from "./rows.ts";
import { serverWorkspaceRoot } from "./server-workspace.ts";
import { withServerWorkspaceLock } from "./server-workspace-lock.ts";
import type { WorkspacesStore } from "./store.ts";
import { formatSyncError, workspaceUpdatedEvent } from "./sync-errors.ts";
import { assertSyncNotAborted } from "./sync-guard.ts";
import {
	ServerWorkspaceNotFoundError,
	WorkspaceSyncAbortedError,
} from "./workspace-errors.ts";

export interface ServerSyncHost {
	readonly store: WorkspacesStore;
	readonly rooms: Pick<Rooms, "withRoom">;
	readonly objectStore: ObjectStore;
	readonly dataDir: string;
	readonly renewEveryMs: number;
	now(): number;
}

export type ServerSyncOutcome =
	| { kind: "done"; workspace: WorkspaceRecord }
	| { kind: "failed"; error: unknown }
	| { kind: "lost" };

// Runs a server sync that this server has claimed, and settles it. The outcome is
// `lost` when another server took the claim over or `controller` was aborted.
// Then the sync is not settled, and the caller may release the claim.
export async function runClaimedServerSync(
	host: ServerSyncHost,
	sync: WorkspaceSyncRecord,
	controller: AbortController,
): Promise<ServerSyncOutcome> {
	const { store, objectStore } = host;
	const { signal } = controller;
	const { claimOwner } = sync;
	if (claimOwner === null) return { kind: "lost" };
	const claim = { syncId: sync.id, claimOwner, claimEpoch: sync.claimEpoch };
	const inTransaction = deliveryTransaction(host.rooms, sync.deliveryId);

	function nowIso() {
		return new Date(host.now()).toISOString();
	}

	async function renew() {
		const renewed = await store.renewServerWorkspaceSync({
			...claim,
			updatedAt: nowIso(),
		});
		if (renewed === undefined) controller.abort();
	}

	async function assertActive() {
		assertSyncNotAborted(signal);
		await renew();
		assertSyncNotAborted(signal);
	}

	async function complete(result: { ok: true } | { ok: false; error: string }) {
		const settled = await store.completeServerWorkspaceSync({
			...claim,
			...result,
			updatedAt: nowIso(),
		});
		return settled !== undefined;
	}

	async function currentWorkspace() {
		const workspace = await store.workspace(sync.workspaceId);
		return workspace?.hostKind === "server" &&
			workspace.deliveryId === sync.deliveryId
			? workspace
			: undefined;
	}

	async function moveFiles(): Promise<ServerSyncOutcome> {
		await assertActive();
		const workspace = await currentWorkspace();
		if (workspace === undefined) throw new ServerWorkspaceNotFoundError();
		const shared = {
			store,
			objectStore,
			signal,
			assertActive,
			workspace,
			executionWs: executionWorkspace({
				id: workspace.id,
				rootPath: serverWorkspaceRoot(host.dataDir, workspace.id),
			}),
		};
		if (sync.direction !== "push") {
			await pullServerWorkspace({
				...shared,
				keepUnsent: sync.direction === "both",
			});
		}
		const syncedAt = nowIso();
		if (sync.direction !== "pull") {
			const pushed = await publishOutboxAndPushServerWorkspace({
				...shared,
				append: (events) => inTransaction((append) => append(events)),
				inTransaction,
				syncId: sync.id,
				agentId: workspace.memberId,
				runId: null,
				publishOutbox: true,
				pushDesk: true,
				forceCommit: true,
				nowIso: syncedAt,
			});
			// The push told the room when it committed the files.
			if (pushed.workspace !== workspace) {
				return (await complete({ ok: true }))
					? { kind: "done", workspace: pushed.workspace }
					: { kind: "lost" };
			}
		}
		return finish(syncedAt);
	}

	// Moving files takes long, and a member may change the policy meanwhile. So
	// the room hears of the row as it is now, not as it was before.
	async function finish(syncedAt: string): Promise<ServerSyncOutcome> {
		const outcome = await inTransaction(
			async (append): Promise<ServerSyncOutcome> => {
				const workspace = await currentWorkspace();
				if (workspace === undefined) throw new ServerWorkspaceNotFoundError();
				await assertActive();
				await append([
					workspaceUpdatedEvent(workspace, {
						lastSyncedAt: syncedAt,
						lastSyncError: null,
					}),
				]);
				return (await complete({ ok: true }))
					? { kind: "done", workspace }
					: { kind: "lost" };
			},
		);
		if (outcome === undefined) throw new ServerWorkspaceNotFoundError();
		return outcome;
	}

	async function recordFailure(error: unknown): Promise<ServerSyncOutcome> {
		const message = formatSyncError(error);
		const isOurs = await inTransaction(async (append) => {
			if (!(await complete({ ok: false, error: message }))) return false;
			const workspace = await currentWorkspace();
			if (workspace !== undefined) {
				await append([
					workspaceUpdatedEvent(workspace, { lastSyncError: message }),
				]);
			}
			return true;
		});
		return isOurs === false ? { kind: "lost" } : { kind: "failed", error };
	}

	const renewTimer = setInterval(() => {
		void renew().catch(() => undefined);
	}, host.renewEveryMs);
	renewTimer.unref();
	try {
		return await withServerWorkspaceLock(
			serverWorkspaceRoot(host.dataDir, sync.workspaceId),
			moveFiles,
		);
	} catch (error) {
		if (signal.aborted || error instanceof WorkspaceSyncAbortedError) {
			return { kind: "lost" };
		}
		// A failure that cannot be recorded leaves the claim to expire, and
		// another server tries again.
		return await recordFailure(error).catch(
			(): ServerSyncOutcome => ({ kind: "failed", error }),
		);
	} finally {
		clearInterval(renewTimer);
	}
}
