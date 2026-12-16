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
import type {
	ArtifactSource,
	WorkspaceBacking,
} from "../../../../packages/contract/src/workspaces.ts";
import {
	ArtifactName,
	MountName,
	NonFileArtifactSource,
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

type RoomArtifactRowBase = {
	id: ArtifactId;
	deliveryId: DeliveryId;
	lineageKey: ArtifactName;
	name: ArtifactName;
	version: number;
	parentArtifactId: ArtifactId | null;
	createdBy: MemberId;
	runId: RunId | null;
	workspaceId: WorkspaceId | null;
	summary?: string;
	createdAt: string;
};

export type FileRoomArtifactRowRecord = RoomArtifactRowBase & {
	source: Extract<ArtifactSource, { kind: "file" }>;
	mediaType: string;
	bytes: number;
	sha256: Sha256;
	objectKey: string;
};

export type NonFileRoomArtifactRowRecord = RoomArtifactRowBase & {
	source: NonFileArtifactSource;
	objectKey: null;
};

export type RoomArtifactRowRecord =
	| FileRoomArtifactRowRecord
	| NonFileRoomArtifactRowRecord;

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
		source_kind: z.enum(["file", "code-ref", "check", "link", "decision"]),
		source_json: z.string().nullable(),
		media_type: z.string().nullable(),
		bytes: z.number().int().nonnegative().nullable(),
		sha256: z.string().nullable(),
		object_key: z.string().nullable(),
		created_by: MemberId,
		run_id: z.string().nullable(),
		workspace_id: z.string().nullable(),
		summary: z.string().nullable(),
		created_at: z.string(),
	})
	.transform((row): RoomArtifactRowRecord => {
		const base: RoomArtifactRowBase = {
			id: row.id,
			deliveryId: row.delivery_id,
			lineageKey: row.lineage_key,
			name: row.name,
			version: row.version,
			parentArtifactId:
				row.parent_artifact_id === null
					? null
					: ArtifactId.parse(row.parent_artifact_id),
			createdBy: row.created_by,
			runId: row.run_id === null ? null : RunId.parse(row.run_id),
			workspaceId:
				row.workspace_id === null ? null : WorkspaceId.parse(row.workspace_id),
			...(row.summary === null ? {} : { summary: row.summary }),
			createdAt: row.created_at,
		};
		if (row.source_kind === "file") {
			const mediaType = z.string().trim().min(1).max(160).parse(row.media_type);
			const bytes = z.number().int().nonnegative().parse(row.bytes);
			const sha256 = Sha256.parse(row.sha256);
			const objectKey = z.string().min(1).parse(row.object_key);
			return {
				...base,
				source: { kind: "file", mediaType, bytes, sha256 },
				mediaType,
				bytes,
				sha256,
				objectKey,
			};
		}
		const source = NonFileArtifactSource.parse(
			parseJson(row.source_json ?? "null"),
		);
		if (source.kind !== row.source_kind) {
			throw new Error(
				`Artifact ${row.id} source_kind "${row.source_kind}" does not match source_json kind "${source.kind}".`,
			);
		}
		return {
			...base,
			source,
			objectKey: null,
		};
	});

export function isFileRoomArtifactRow(
	row: RoomArtifactRowRecord,
): row is FileRoomArtifactRowRecord {
	return row.source.kind === "file";
}

export function parseFileRoomArtifactRow(
	raw: unknown,
): FileRoomArtifactRowRecord {
	const parsed = RoomArtifactRow.parse(raw);
	if (!isFileRoomArtifactRow(parsed)) {
		throw new Error(`Expected file artifact row for ${parsed.id}.`);
	}
	return parsed;
}

export const workspaceColumns =
	"id, delivery_id, member_id, host_kind, machine_id, backing_kind, mount_name, sync_mode, remote_revision, manifest_json, last_synced_at, created_at, updated_at";

export const workspaceSyncColumns =
	"id, workspace_id, delivery_id, machine_id, direction, status, claim_owner, claim_epoch, error_text, requested_by, created_at, updated_at";

export const roomArtifactColumns =
	"id, delivery_id, lineage_key, name, version, parent_artifact_id, source_kind, source_json, media_type, bytes, sha256, object_key, created_by, run_id, workspace_id, summary, created_at";
