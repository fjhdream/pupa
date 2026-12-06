import { z } from "zod";
import {
	ArtifactId,
	DeliveryId,
	MachineId,
	MemberId,
	RunId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import type { WorkspaceBacking } from "../../../../packages/contract/src/workspaces.ts";
import {
	ArtifactName,
	MountName,
	Sha256,
	SyncDirection,
	SyncMode,
	WorkspaceFileEntry,
} from "../../../../packages/contract/src/workspaces.ts";
import { parseJson } from "../../sql-values.ts";
import type { WorkspaceSyncRecord } from "../../store.ts";
export type WorkspaceRecord = {
	id: WorkspaceId;
	deliveryId: DeliveryId;
	memberId: MemberId;
	hostKind: "server" | "machine";
	machineId: MachineId | null;
	backing: WorkspaceBacking;
	syncMode: SyncMode;
	remoteRevision: number;
	manifest: readonly WorkspaceFileEntry[];
	lastSyncedAt: string | null;
	createdAt: string;
	updatedAt: string;
};

export type RoomArtifactRowRecord = {
	id: ArtifactId;
	deliveryId: DeliveryId;
	lineageKey: ArtifactName;
	name: ArtifactName;
	version: number;
	parentArtifactId: ArtifactId | null;
	mediaType: string;
	bytes: number;
	sha256: Sha256;
	objectKey: string;
	createdBy: MemberId;
	runId: RunId | null;
	workspaceId: WorkspaceId | null;
	summary?: string;
	createdAt: string;
};

export const WorkspaceManifestFiles = z.array(WorkspaceFileEntry);

export const WorkspaceSyncStatus = z.enum([
	"pending",
	"running",
	"completed",
	"failed",
]);

export const WorkspaceRow = z
	.object({
		id: WorkspaceId,
		delivery_id: DeliveryId,
		member_id: MemberId,
		host_kind: z.enum(["server", "machine"]),
		machine_id: z.string().nullable(),
		backing_kind: z.enum(["remote-desk", "host-mount"]),
		mount_name: z.string().nullable(),
		sync_mode: SyncMode,
		remote_revision: z.number().int().nonnegative(),
		manifest_json: z.string(),
		last_synced_at: z.string().nullable(),
		created_at: z.string(),
		updated_at: z.string(),
	})
	.transform((row): WorkspaceRecord => {
		const backing: WorkspaceBacking =
			row.backing_kind === "host-mount"
				? { kind: "host-mount", mountName: MountName.parse(row.mount_name) }
				: { kind: "remote-desk" };
		return {
			id: row.id,
			deliveryId: row.delivery_id,
			memberId: row.member_id,
			hostKind: row.host_kind,
			machineId:
				row.machine_id === null ? null : MachineId.parse(row.machine_id),
			backing,
			syncMode: row.sync_mode,
			remoteRevision: row.remote_revision,
			manifest: WorkspaceManifestFiles.parse(parseJson(row.manifest_json)),
			lastSyncedAt: row.last_synced_at,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	});

export const WorkspaceSyncRow = z
	.object({
		id: WorkspaceSyncId,
		workspace_id: WorkspaceId,
		delivery_id: DeliveryId,
		machine_id: z.string().nullable(),
		direction: SyncDirection,
		status: WorkspaceSyncStatus,
		claim_owner: z.string().nullable(),
		claim_epoch: z.number().int().nonnegative(),
		error_text: z.string().nullable(),
		requested_by: z.string().nullable(),
		created_at: z.string(),
		updated_at: z.string(),
	})
	.transform(
		(row): WorkspaceSyncRecord => ({
			id: row.id,
			workspaceId: row.workspace_id,
			deliveryId: row.delivery_id,
			machineId:
				row.machine_id === null ? null : MachineId.parse(row.machine_id),
			direction: row.direction,
			status: row.status,
			claimOwner: row.claim_owner,
			claimEpoch: row.claim_epoch,
			errorText: row.error_text,
			requestedBy:
				row.requested_by === null ? null : MemberId.parse(row.requested_by),
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		}),
	);

export const RoomArtifactRow = z
	.object({
		id: ArtifactId,
		delivery_id: DeliveryId,
		lineage_key: ArtifactName,
		name: ArtifactName,
		version: z.number().int().positive(),
		parent_artifact_id: z.string().nullable(),
		media_type: z.string(),
		bytes: z.number().int().nonnegative(),
		sha256: Sha256,
		object_key: z.string(),
		created_by: MemberId,
		run_id: z.string().nullable(),
		workspace_id: z.string().nullable(),
		summary: z.string().nullable(),
		created_at: z.string(),
	})
	.transform(
		(row): RoomArtifactRowRecord => ({
			id: row.id,
			deliveryId: row.delivery_id,
			lineageKey: row.lineage_key,
			name: row.name,
			version: row.version,
			parentArtifactId:
				row.parent_artifact_id === null
					? null
					: ArtifactId.parse(row.parent_artifact_id),
			mediaType: row.media_type,
			bytes: row.bytes,
			sha256: row.sha256,
			objectKey: row.object_key,
			createdBy: row.created_by,
			runId: row.run_id === null ? null : RunId.parse(row.run_id),
			workspaceId:
				row.workspace_id === null ? null : WorkspaceId.parse(row.workspace_id),
			...(row.summary === null ? {} : { summary: row.summary }),
			createdAt: row.created_at,
		}),
	);

export const workspaceColumns =
	"id, delivery_id, member_id, host_kind, machine_id, backing_kind, mount_name, sync_mode, remote_revision, manifest_json, last_synced_at, created_at, updated_at";

export const workspaceSyncColumns =
	"id, workspace_id, delivery_id, machine_id, direction, status, claim_owner, claim_epoch, error_text, requested_by, created_at, updated_at";

export const roomArtifactColumns =
	"id, delivery_id, lineage_key, name, version, parent_artifact_id, media_type, bytes, sha256, object_key, created_by, run_id, workspace_id, summary, created_at";
