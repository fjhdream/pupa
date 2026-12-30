import { createHash } from "node:crypto";
import type { Hono } from "hono";
import {
	ArtifactId,
	WorkspaceSyncId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	CommitWorkspaceManifestRequest,
	CompleteWorkspaceSyncRequest,
	type JobArtifactList,
	machineApi,
	type PublishedWorkspaceArtifact,
	type UploadedWorkspaceBlob,
} from "../../../../../packages/contract/src/machine-api.ts";
import {
	artifactLimits,
	Sha256,
	type WorkspaceManifest,
} from "../../../../../packages/contract/src/workspaces.ts";
import { fail, mount, notFound, parseBody } from "../../../http.ts";
import { createMachineAuthenticator } from "../../../machine-auth.ts";
import type { ObjectStore } from "../../images/index.ts";
import type { Rooms } from "../../rooms/index.ts";
import { deliveryTransaction, publishRoomArtifact } from "../room-artifacts.ts";
import {
	type FileRoomArtifactRowRecord,
	isFileRoomArtifactRow,
} from "../rows.ts";
import type { WorkspacesStore } from "../store.ts";
import {
	formatSyncError,
	type WorkspaceSyncErrorResponder,
	workspaceUpdatedEvent,
} from "../sync-errors.ts";
import { readSentArtifact, sendArtifact, sendObject } from "./artifact-http.ts";
import {
	presignManifestBlobUrls,
	resolveJobArtifactsWithUrls,
} from "./direct-transfer.ts";
import {
	type OwnedWorkspaceGate,
	readIdempotencyKey,
	readRunFence,
	runGuard,
} from "./machine-gate.ts";

export interface MachineWorkspaceDeps {
	readonly store: WorkspacesStore;
	readonly rooms: Rooms;
	readonly objectStore: ObjectStore;
	readonly ownedWorkspace: OwnedWorkspaceGate;
	readonly syncErrors: WorkspaceSyncErrorResponder;
}

export function mountMachineWorkspaceRoutes(
	app: Hono,
	{
		store,
		rooms,
		objectStore,
		ownedWorkspace,
		syncErrors,
	}: MachineWorkspaceDeps,
): void {
	mount(
		app,
		machineApi.workspaceManifest,
		ownedWorkspace(async (c, _machine, workspace) => {
			const blobDownloadUrls = await presignManifestBlobUrls(
				objectStore,
				workspace,
			);
			return c.json({
				workspaceId: workspace.id,
				revision: workspace.remoteRevision,
				files: [...workspace.manifest],
				updatedAt: workspace.updatedAt,
				...(blobDownloadUrls === undefined ? {} : { blobDownloadUrls }),
			} satisfies WorkspaceManifest);
		}),
	);

	mount(
		app,
		machineApi.commitWorkspaceManifest,
		ownedWorkspace(async (c, machine, workspace) => {
			const fence = readRunFence(c);
			if (!fence.ok) return fence.response;
			const body = await parseBody(c, CommitWorkspaceManifestRequest);
			if (!body.ok) return body.response;
			const { expectedRevision, files } = body.value;
			const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
			if (totalBytes > artifactLimits.maxWorkspaceTotalBytes) {
				return syncErrors.fail(
					c,
					workspace.id,
					"scan_limit",
					413,
					"invalid_request",
					"Workspace total size exceeds limit.",
				);
			}
			const assertActive = runGuard(store, machine, workspace, fence.value);
			try {
				const outcome = await deliveryTransaction(
					rooms,
					workspace.deliveryId,
				)(async (append) => {
					await assertActive?.();
					const committed = await store.commitWorkspaceManifest({
						id: workspace.id,
						expectedRevision,
						files,
						syncedAt: new Date().toISOString(),
					});
					if (committed.ok) {
						await append([
							workspaceUpdatedEvent(committed.workspace, {
								lastSyncedAt: committed.workspace.lastSyncedAt,
								lastSyncError: null,
							}),
						]);
					}
					return committed;
				});
				if (outcome === undefined) return notFound(c);
				if (!outcome.ok) {
					if (outcome.kind === "not-found") return notFound(c);
					return syncErrors.fail(
						c,
						workspace.id,
						"manifest_conflict",
						409,
						"invalid_request",
						`Workspace manifest conflict: expected revision ${expectedRevision}, current revision is ${outcome.currentRevision ?? 0}.`,
					);
				}
				const updated = outcome.workspace;
				return c.json({
					workspaceId: updated.id,
					revision: updated.remoteRevision,
					files: [...updated.manifest],
					updatedAt: updated.updatedAt,
				} satisfies WorkspaceManifest);
			} catch (error) {
				return syncErrors.handleConflict(c, error, workspace.id);
			}
		}),
	);

	mount(
		app,
		machineApi.downloadWorkspaceBlob,
		ownedWorkspace(async (c, _machine, workspace) => {
			const sha256 = Sha256.safeParse(c.req.param("sha256"));
			if (!sha256.success) return notFound(c);
			return sendObject(
				c,
				objectStore,
				objectStore.workspaceBlobKey(workspace.id, sha256.data),
				{ "content-type": "application/octet-stream" },
			);
		}),
	);

	mount(
		app,
		machineApi.uploadWorkspaceBlob,
		ownedWorkspace(async (c, _machine, workspace) => {
			const sha256 = Sha256.safeParse(c.req.param("sha256"));
			if (!sha256.success) return notFound(c);
			const bytes = new Uint8Array(await c.req.arrayBuffer());
			if (bytes.byteLength > artifactLimits.maxBytes) {
				return fail(
					c,
					413,
					"invalid_request",
					"Workspace blob exceeds the 100 MB size limit.",
				);
			}
			const actual = createHash("sha256").update(bytes).digest("hex");
			if (actual !== sha256.data) {
				return fail(
					c,
					400,
					"invalid_request",
					"Uploaded blob SHA-256 does not match the path parameter.",
				);
			}
			await objectStore.putObject(
				objectStore.workspaceBlobKey(workspace.id, sha256.data),
				bytes,
				"application/octet-stream",
			);
			return c.json(
				{
					sha256: sha256.data,
					bytes: bytes.byteLength,
				} satisfies UploadedWorkspaceBlob,
				200,
			);
		}),
	);

	mount(
		app,
		machineApi.workspaceArtifacts,
		ownedWorkspace(async (c, _machine, workspace) => {
			const idsParam = c.req.query("ids");
			let rows: FileRoomArtifactRowRecord[];
			if (idsParam === undefined) {
				rows = await store.latestRoomArtifacts(workspace.deliveryId);
			} else {
				const rawIds = idsParam
					.split(",")
					.map((item) => item.trim())
					.filter((item) => item !== "");
				if (rawIds.length > 100) {
					return fail(
						c,
						400,
						"invalid_request",
						"At most 100 artifact ids may be requested.",
					);
				}
				rows = [];
				for (const rawId of new Set(rawIds)) {
					const parsed = ArtifactId.safeParse(rawId);
					if (!parsed.success) {
						return fail(
							c,
							400,
							"invalid_request",
							"Invalid artifact id in ids query.",
						);
					}
					const row = await store.roomArtifact(
						workspace.deliveryId,
						parsed.data,
					);
					if (row !== undefined && isFileRoomArtifactRow(row)) rows.push(row);
				}
			}
			return c.json({
				artifacts: await resolveJobArtifactsWithUrls(objectStore, rows),
			} satisfies JobArtifactList);
		}),
	);

	mount(
		app,
		machineApi.downloadWorkspaceArtifact,
		ownedWorkspace((c, _machine, workspace) =>
			sendArtifact(c, { store, objectStore }, workspace.deliveryId, {
				mayRedirect: false,
			}),
		),
	);

	mount(
		app,
		machineApi.publishWorkspaceArtifact,
		ownedWorkspace(async (c, machine, workspace) => {
			const fence = readRunFence(c);
			if (!fence.ok) return fence.response;
			const key = readIdempotencyKey(c);
			if (!key.ok) return key.response;
			const sent = await readSentArtifact(c);
			if (!sent.ok) return sent.response;
			try {
				const artifact = await publishRoomArtifact({
					...sent.value,
					...key.value,
					store,
					objectStore,
					append: (events) =>
						rooms.withRoom(workspace.deliveryId, (room) => room.append(events)),
					inTransaction: deliveryTransaction(rooms, workspace.deliveryId),
					assertActive: runGuard(store, machine, workspace, fence.value),
					deliveryId: workspace.deliveryId,
					createdBy: workspace.memberId,
					runId: fence.value.runId,
					workspaceId: workspace.id,
					nowIso: new Date().toISOString(),
				});
				return c.json({ artifact } satisfies PublishedWorkspaceArtifact, 201);
			} catch (error) {
				return syncErrors.handleConflict(c, error, workspace.id);
			}
		}),
	);

	mount(
		app,
		machineApi.completeWorkspaceSync,
		createMachineAuthenticator(store)(async (c, machine) => {
			const syncId = WorkspaceSyncId.safeParse(c.req.param("syncId"));
			if (!syncId.success) return notFound(c);
			const body = await parseBody(c, CompleteWorkspaceSyncRequest);
			if (!body.ok) return body.response;
			const result = body.value;
			const sync = await store.workspaceSync(syncId.data);
			if (sync === undefined) return notFound(c);
			const nowIso = new Date().toISOString();
			// One transaction, so that a machine whose result could not be told to the
			// room can send it again.
			const isCompleted = await deliveryTransaction(
				rooms,
				sync.deliveryId,
			)(async (append) => {
				const completed = await store.completeWorkspaceSync({
					syncId: sync.id,
					machineId: machine.id,
					ok: result.ok,
					error: result.ok ? undefined : result.error,
					updatedAt: nowIso,
				});
				if (completed === undefined) return false;
				const workspace = await store.workspace(completed.workspaceId);
				if (workspace !== undefined) {
					await append([
						workspaceUpdatedEvent(
							workspace,
							result.ok
								? { lastSyncedAt: nowIso, lastSyncError: null }
								: { lastSyncError: formatSyncError(result.error) },
						),
					]);
				}
				return true;
			});
			return isCompleted ? c.body(null, 204) : notFound(c);
		}),
	);
}
