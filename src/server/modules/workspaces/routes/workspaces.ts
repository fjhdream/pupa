import type { Context, Hono } from "hono";
import {
	newId,
	WorkspaceId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	RequestWorkspaceSyncRequest,
	UpdateWorkspacePolicyRequest,
	type WorkspacePolicyResponse,
	type WorkspaceSyncResponse,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { SyncDirection } from "../../../../../packages/contract/src/workspaces.ts";
import type { Logger } from "../../../../runtime/log.ts";
import type { EventStream } from "../../../event-stream.ts";
import { mount, notFound, refuse, withBody } from "../../../http.ts";
import type { Sessions } from "../../accounts/index.ts";
import type { ObjectStore } from "../../images/index.ts";
import {
	type Rooms,
	readSeatedIn,
	type Seat,
	seatedIn,
	updateWorkspacePolicy,
} from "../../rooms/index.ts";
import type { WorkspaceRecord } from "../rows.ts";
import { runClaimedServerSync } from "../server-sync.ts";
import { serverWorkspaceRoot } from "../server-workspace.ts";
import { tryWithServerWorkspaceLock } from "../server-workspace-lock.ts";
import type { WorkspacesStore } from "../store.ts";
import {
	createWorkspaceSyncErrorResponder,
	type WorkspaceSyncFailureRecord,
	workspaceUpdatedEvent,
} from "../sync-errors.ts";
import {
	ServerWorkspaceNotFoundError,
	WorkspaceSyncAbortedError,
} from "../workspace-errors.ts";
import { mountDirectTransferRoutes } from "./direct-transfer.ts";
import { mountEditionRoutes } from "./editions.ts";
import { ownedWorkspaceIn } from "./machine-gate.ts";
import { mountMachineWorkspaceRoutes } from "./machine-workspaces.ts";
import { mountWebArtifactRoutes } from "./web-artifacts.ts";

const inlineSyncRenewMs = 5_000;

export interface WorkspaceRouteDeps {
	readonly store: WorkspacesStore;
	readonly rooms: Rooms;
	readonly sessions: Sessions;
	readonly eventStream: EventStream;
	readonly objectStore: ObjectStore;
	readonly dataDir: string;
	readonly log?: Logger;
	readonly onSyncFailure?: (record: WorkspaceSyncFailureRecord) => void;
	readonly runsServerWorkspaces?: boolean;
}

export function workspaceRoutes(
	app: Hono,
	{
		store,
		rooms,
		sessions,
		eventStream,
		objectStore,
		dataDir,
		log,
		onSyncFailure,
		runsServerWorkspaces = true,
	}: WorkspaceRouteDeps,
): void {
	const syncErrors = createWorkspaceSyncErrorResponder({ log, onSyncFailure });
	const readSeated = readSeatedIn({ store, sessions });
	const seated = seatedIn({ rooms, sessions });
	const ownedWorkspace = ownedWorkspaceIn(store);

	mountWebArtifactRoutes(app, {
		store,
		objectStore,
		dataDir,
		seated,
		readSeated,
	});
	mountEditionRoutes(app, seated);

	mount(
		app,
		webApi.updateWorkspacePolicy,
		withBody(
			seated,
			UpdateWorkspacePolicyRequest,
			async (c, body, { room }) => {
				const workspaceId = WorkspaceId.safeParse(c.req.param("workspaceId"));
				if (!workspaceId.success) return notFound(c);
				const outcome = await room.transaction(async () => {
					const existing = await store.workspace(workspaceId.data);
					if (
						existing === undefined ||
						existing.deliveryId !== room.delivery.id
					) {
						return {
							ok: false as const,
							rejection: { kind: "workspace_not_found" as const },
						};
					}
					const updated = await store.updateWorkspacePolicy({
						id: existing.id,
						syncMode: body.syncMode,
						updatedAt: new Date().toISOString(),
					});
					if (updated === undefined) {
						return {
							ok: false as const,
							rejection: { kind: "workspace_not_found" as const },
						};
					}
					if (room.state().workspaces.has(existing.id)) {
						const decision = updateWorkspacePolicy(
							room.state(),
							existing.id,
							body.syncMode,
						);
						if (!decision.ok) return decision;
						await room.append(decision.events);
					} else {
						await room.append([
							workspaceUpdatedEvent(updated, {
								lastSyncedAt: updated.lastSyncedAt,
							}),
						]);
					}
					return {
						ok: true as const,
						workspaceId: updated.id,
						syncMode: updated.syncMode,
					};
				});
				if (!outcome.ok) return refuse(c, outcome.rejection);
				return c.json(
					{
						workspaceId: outcome.workspaceId,
						syncMode: outcome.syncMode,
					} satisfies WorkspacePolicyResponse,
					200,
				);
			},
		),
	);

	mount(
		app,
		webApi.syncWorkspace,
		withBody(seated, RequestWorkspaceSyncRequest, async (c, body, seat) => {
			const workspaceId = WorkspaceId.safeParse(c.req.param("workspaceId"));
			if (!workspaceId.success) return notFound(c);
			const workspace = await store.workspace(workspaceId.data);
			if (
				workspace === undefined ||
				workspace.deliveryId !== seat.room.delivery.id
			) {
				return notFound(c);
			}
			return workspace.hostKind === "server"
				? syncOnServer(c, seat, workspace, body.direction)
				: syncOnMachine(c, seat, workspace, body.direction);
		}),
	);

	function answerQueued(c: Context, syncId: WorkspaceSyncResponse["syncId"]) {
		return c.json(
			{ syncId, status: "queued" } satisfies WorkspaceSyncResponse,
			202,
		);
	}

	async function syncOnMachine(
		c: Context,
		{ room, member }: Seat,
		workspace: WorkspaceRecord,
		direction: SyncDirection,
	): Promise<Response> {
		if (workspace.machineId === null) return notFound(c);
		const syncId = newId.workspaceSync();
		await store.enqueueWorkspaceSync({
			id: syncId,
			workspaceId: workspace.id,
			deliveryId: room.delivery.id,
			machineId: workspace.machineId,
			direction,
			requestedBy: member.id,
			createdAt: new Date().toISOString(),
		});
		await eventStream.publishControl({
			kind: "run.wakeup",
			hostKind: "machine",
			machineId: workspace.machineId,
		});
		return answerQueued(c, syncId);
	}

	async function syncOnServer(
		c: Context,
		{ room, member }: Seat,
		workspace: WorkspaceRecord,
		direction: SyncDirection,
	): Promise<Response> {
		const syncId = newId.workspaceSync();

		async function wakeWorkers() {
			await eventStream
				.publishControl({
					kind: "run.wakeup",
					hostKind: "server",
					machineId: null,
				})
				.catch(() => undefined);
		}

		async function admit(claimImmediately: boolean): Promise<Response> {
			const admission = await store.enqueueOrClaimServerWorkspaceSync({
				id: syncId,
				workspaceId: workspace.id,
				deliveryId: room.delivery.id,
				direction,
				requestedBy: member.id,
				claimOwner: eventStream.nodeId,
				createdAt: new Date().toISOString(),
				claimImmediately,
			});
			if (admission.kind === "not_found") return notFound(c);
			if (admission.kind === "queued") {
				await wakeWorkers();
				return answerQueued(c, syncId);
			}
			const outcome = await runClaimedServerSync(
				{
					store,
					rooms,
					objectStore,
					dataDir,
					renewEveryMs: inlineSyncRenewMs,
					now: Date.now,
				},
				admission.sync,
				new AbortController(),
			);
			if (outcome.kind !== "lost") await wakeWorkers();
			if (outcome.kind === "done") {
				return c.json(
					{
						syncId,
						status: "completed",
						remoteRevision: outcome.workspace.remoteRevision,
					} satisfies WorkspaceSyncResponse,
					200,
				);
			}
			const error =
				outcome.kind === "failed"
					? outcome.error
					: new WorkspaceSyncAbortedError();
			if (error instanceof ServerWorkspaceNotFoundError) return notFound(c);
			return syncErrors.handleInline(c, error, workspace.id, syncId);
		}

		if (!runsServerWorkspaces) return admit(false);
		// A run or a sync that holds the directory may take minutes, so the request
		// does not wait for it.
		const locked = await tryWithServerWorkspaceLock(
			serverWorkspaceRoot(dataDir, workspace.id),
			() => admit(true),
		);
		return locked.acquired ? locked.value : admit(false);
	}

	mountMachineWorkspaceRoutes(app, {
		store,
		rooms,
		objectStore,
		ownedWorkspace,
		syncErrors,
	});
	mountDirectTransferRoutes(app, {
		store,
		rooms,
		objectStore,
		seated,
		ownedWorkspace,
		syncErrors,
	});
}
