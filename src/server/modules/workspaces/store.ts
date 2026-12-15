import { z } from "zod";
import {
	ArtifactId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import { IdRow } from "../../sql-values.ts";
import type { Store, StoreSql, WorkspaceSyncRecord } from "../../store.ts";
import type { RoomsStore } from "../rooms/index.ts";
import {
	RoomArtifactRow,
	roomArtifactColumns,
	WorkspaceRow,
	WorkspaceSyncRow,
	workspaceColumns,
	workspaceSyncColumns,
} from "./rows.ts";

// For delivery lists (d): keep file metadata private and use the indexed acceptance view.
// A later acceptance can select an older version, so compare by event sequence.
export const artifactReviewSql = `
	CASE
		WHEN NOT EXISTS (SELECT 1 FROM room_artifacts WHERE delivery_id = d.id) THEN 'working'
		WHEN EXISTS (
			SELECT 1 FROM room_artifacts a
			WHERE a.delivery_id = d.id
			GROUP BY a.delivery_id, a.lineage_key
			HAVING MAX(a.version) IS DISTINCT FROM (
				SELECT accepted.version
				FROM artifact_acceptances e
				LEFT JOIN room_artifacts accepted ON accepted.id = e.artifact_id
					AND accepted.delivery_id = e.delivery_id AND accepted.lineage_key = e.lineage_key
				WHERE e.delivery_id = a.delivery_id AND e.lineage_key = a.lineage_key
				ORDER BY e.seq DESC LIMIT 1
			)
		) THEN 'review'
		ELSE 'final'
	END`;

export type WorkspacesStore = RoomsStore &
	Pick<
		Store,
		| "commitWorkspaceManifest"
		| "completeServerWorkspaceSync"
		| "completeWorkspaceSync"
		| "enqueueOrClaimServerWorkspaceSync"
		| "enqueueWorkspaceSync"
		| "insertRoomArtifact"
		| "insertWorkspace"
		| "latestRoomArtifacts"
		| "renewServerWorkspaceSync"
		| "roomArtifact"
		| "transaction"
		| "updateWorkspacePolicy"
		| "workspace"
		| "workspaceByMember"
		| "durableRun"
		| "machineByToken"
		| "bindMachineTailscaleNodeIfUnbound"
	>;

export const workspacesStoreOver = ({
	query,
	one,
	many,
	transaction,
	inTransaction,
}: StoreSql): Pick<
	Store,
	| "insertWorkspace"
	| "workspace"
	| "workspaceByMember"
	| "workspacesOfDelivery"
	| "updateWorkspacePolicy"
	| "commitWorkspaceManifest"
	| "enqueueWorkspaceSync"
	| "claimPendingWorkspaceSyncs"
	| "releaseWorkspaceSyncs"
	| "requeueRunningWorkspaceSyncs"
	| "workspaceSync"
	| "enqueueOrClaimServerWorkspaceSync"
	| "claimPendingServerWorkspaceSyncs"
	| "renewServerWorkspaceSync"
	| "releaseServerWorkspaceSync"
	| "completeServerWorkspaceSync"
	| "completeWorkspaceSync"
	| "insertRoomArtifact"
	| "roomArtifact"
	| "latestRoomArtifacts"
> => ({
	insertWorkspace: async (record) => {
		const inserted = await one(
			`INSERT INTO workspaces (
				id, delivery_id, member_id, host_kind, machine_id, backing_kind, mount_name,
				sync_mode, remote_revision, manifest_json, last_synced_at, created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
			RETURNING ${workspaceColumns}`,
			[
				record.id,
				record.deliveryId,
				record.memberId,
				record.hostKind,
				record.machineId,
				record.backing.kind,
				record.backing.kind === "host-mount" ? record.backing.mountName : null,
				record.syncMode,
				record.remoteRevision ?? 0,
				JSON.stringify(record.manifest ?? []),
				record.lastSyncedAt ?? null,
				record.createdAt,
				record.updatedAt,
			],
			(row) => WorkspaceRow.parse(row),
		);
		if (inserted === undefined) {
			throw new Error(`Failed to insert workspace ${record.id}.`);
		}
		return inserted;
	},
	workspace: (id) =>
		one(
			`SELECT ${workspaceColumns} FROM workspaces WHERE id = $1`,
			[id],
			(row) => WorkspaceRow.parse(row),
		),
	workspaceByMember: (deliveryId, memberId) =>
		one(
			`SELECT ${workspaceColumns} FROM workspaces WHERE delivery_id = $1 AND member_id = $2`,
			[deliveryId, memberId],
			(row) => WorkspaceRow.parse(row),
		),
	workspacesOfDelivery: (deliveryId) =>
		many(
			`SELECT ${workspaceColumns} FROM workspaces WHERE delivery_id = $1 ORDER BY created_at ASC, id ASC`,
			[deliveryId],
			(row) => WorkspaceRow.parse(row),
		),
	updateWorkspacePolicy: ({ id, syncMode, updatedAt }) =>
		one(
			`UPDATE workspaces
			SET sync_mode = $2, updated_at = $3
			WHERE id = $1
			RETURNING ${workspaceColumns}`,
			[id, syncMode, updatedAt],
			(row) => WorkspaceRow.parse(row),
		),
	commitWorkspaceManifest: async ({
		id,
		expectedRevision,
		files,
		syncedAt,
	}) => {
		const updated = await one(
			`UPDATE workspaces
			SET remote_revision = remote_revision + 1,
				manifest_json = $3,
				last_synced_at = $4,
				updated_at = $4
			WHERE id = $1 AND remote_revision = $2
			RETURNING ${workspaceColumns}`,
			[id, expectedRevision, JSON.stringify(files), syncedAt],
			(row) => WorkspaceRow.parse(row),
		);
		if (updated !== undefined) {
			return { ok: true as const, workspace: updated };
		}
		const current = await one(
			"SELECT remote_revision FROM workspaces WHERE id = $1",
			[id],
			(row) =>
				z.object({ remote_revision: z.number().int().nonnegative() }).parse(row)
					.remote_revision,
		);
		if (current === undefined) {
			return { ok: false as const, kind: "not-found" as const };
		}
		return {
			ok: false as const,
			kind: "conflict" as const,
			currentRevision: current,
		};
	},
	enqueueWorkspaceSync: async ({
		id,
		workspaceId,
		deliveryId,
		machineId,
		direction,
		requestedBy,
		createdAt,
	}) => {
		const inserted = await one(
			`INSERT INTO workspace_syncs (
				id, workspace_id, delivery_id, machine_id, direction, status, claim_owner, claim_epoch, error_text, requested_by, created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, 'pending', NULL, 0, NULL, $6, $7, $7)
			RETURNING ${workspaceSyncColumns}`,
			[
				id,
				workspaceId,
				deliveryId,
				machineId,
				direction,
				requestedBy,
				createdAt,
			],
			(row) => WorkspaceSyncRow.parse(row),
		);
		if (inserted === undefined) {
			throw new Error(`Failed to enqueue workspace sync ${id}.`);
		}
		return inserted;
	},
	claimPendingWorkspaceSyncs: (machineId, updatedAt, staleBeforeIso) => {
		const claim = async () => {
			const candidateIds =
				staleBeforeIso === undefined
					? await many(
							`SELECT id FROM workspace_syncs
							WHERE machine_id = $1 AND status = 'pending'
							ORDER BY created_at ASC, id ASC`,
							[machineId],
							(row) => z.object({ id: WorkspaceSyncId }).parse(row).id,
						)
					: await many(
							`SELECT id FROM workspace_syncs
							WHERE machine_id = $1
								AND (status = 'pending' OR (status = 'running' AND updated_at <= $2))
							ORDER BY created_at ASC, id ASC`,
							[machineId, staleBeforeIso],
							(row) => z.object({ id: WorkspaceSyncId }).parse(row).id,
						);
			const claimed: WorkspaceSyncRecord[] = [];
			for (const id of candidateIds) {
				const row =
					staleBeforeIso === undefined
						? await one(
								`UPDATE workspace_syncs
								SET status = 'running', updated_at = $2
								WHERE id = $1 AND machine_id = $3 AND status = 'pending'
								RETURNING ${workspaceSyncColumns}`,
								[id, updatedAt, machineId],
								(item) => WorkspaceSyncRow.parse(item),
							)
						: await one(
								`UPDATE workspace_syncs
								SET status = 'running', updated_at = $2
								WHERE id = $1 AND machine_id = $3
									AND (status = 'pending' OR (status = 'running' AND updated_at <= $4))
								RETURNING ${workspaceSyncColumns}`,
								[id, updatedAt, machineId, staleBeforeIso],
								(item) => WorkspaceSyncRow.parse(item),
							);
				if (row !== undefined) claimed.push(row);
			}
			return claimed;
		};
		return inTransaction() ? claim() : transaction("machines", claim);
	},
	releaseWorkspaceSyncs: (machineId, syncIds, updatedAt) => {
		if (syncIds.length === 0) return Promise.resolve(0);
		const release = async () => {
			let released = 0;
			for (const syncId of syncIds) {
				const row = await one(
					`UPDATE workspace_syncs
					SET status = 'pending', updated_at = $3
					WHERE id = $1 AND machine_id = $2 AND status = 'running'
					RETURNING id`,
					[syncId, machineId, updatedAt],
					(item) => z.object({ id: WorkspaceSyncId }).parse(item),
				);
				if (row !== undefined) released += 1;
			}
			return released;
		};
		return inTransaction() ? release() : transaction("machines", release);
	},
	requeueRunningWorkspaceSyncs: async (machineId, updatedAt) => {
		const rows = await many(
			`UPDATE workspace_syncs
			SET status = 'pending', updated_at = $2
			WHERE machine_id = $1 AND status = 'running'
			RETURNING id`,
			[machineId, updatedAt],
			(item) => z.object({ id: WorkspaceSyncId }).parse(item),
		);
		return rows.length;
	},
	workspaceSync: (syncId) =>
		one(
			`SELECT ${workspaceSyncColumns}
			FROM workspace_syncs
			WHERE id = $1`,
			[syncId],
			(row) => WorkspaceSyncRow.parse(row),
		),
	enqueueOrClaimServerWorkspaceSync: async ({
		id,
		workspaceId,
		deliveryId,
		direction,
		requestedBy,
		claimOwner,
		createdAt,
		claimImmediately,
	}) => {
		const run = async () => {
			// Lock the workspace row first (global lock order:
			// workspaces -> workspace_syncs -> durable_runs) so inline HTTP
			// server syncs serialize atomically with worker run & sync claims.
			const locked = await one(
				`UPDATE workspaces
				SET updated_at = updated_at
				WHERE id = $1 AND delivery_id = $2 AND host_kind = 'server'
				RETURNING id`,
				[workspaceId, deliveryId],
				(row) => z.object({ id: WorkspaceId }).parse(row).id,
			);
			if (locked === undefined) {
				return { kind: "not_found" as const };
			}
			if (claimImmediately) {
				const busySync = await one(
					`SELECT id FROM workspace_syncs
					WHERE workspace_id = $1
						AND machine_id IS NULL
						AND status IN ('pending', 'running')
					LIMIT 1`,
					[workspaceId],
					(row) => IdRow.parse(row).id,
				);
				const busyRun =
					busySync !== undefined
						? undefined
						: await one(
								`SELECT r.id FROM workspaces w
								JOIN durable_runs r
									ON r.delivery_id = w.delivery_id
									AND r.agent_id = w.member_id
								WHERE w.id = $1
									AND w.host_kind = 'server'
									AND r.host_kind = 'server'
									AND r.status IN ('leased', 'settling')
								LIMIT 1`,
								[workspaceId],
								(row) => IdRow.parse(row).id,
							);
				if (busySync === undefined && busyRun === undefined) {
					const claimed = await one(
						`INSERT INTO workspace_syncs (
							id, workspace_id, delivery_id, machine_id, direction, status,
							claim_owner, claim_epoch, error_text, requested_by, created_at, updated_at
						) VALUES ($1, $2, $3, NULL, $4, 'running', $5, 1, NULL, $6, $7, $7)
						RETURNING ${workspaceSyncColumns}`,
						[
							id,
							workspaceId,
							deliveryId,
							direction,
							claimOwner,
							requestedBy,
							createdAt,
						],
						(row) => WorkspaceSyncRow.parse(row),
					);
					if (claimed === undefined) {
						throw new Error(`Failed to claim workspace sync ${id}.`);
					}
					return { kind: "claimed" as const, sync: claimed };
				}
			}
			const queued = await one(
				`INSERT INTO workspace_syncs (
					id, workspace_id, delivery_id, machine_id, direction, status,
					claim_owner, claim_epoch, error_text, requested_by, created_at, updated_at
				) VALUES ($1, $2, $3, NULL, $4, 'pending', NULL, 0, NULL, $5, $6, $6)
				RETURNING ${workspaceSyncColumns}`,
				[id, workspaceId, deliveryId, direction, requestedBy, createdAt],
				(row) => WorkspaceSyncRow.parse(row),
			);
			if (queued === undefined) {
				throw new Error(`Failed to enqueue workspace sync ${id}.`);
			}
			return { kind: "queued" as const, sync: queued };
		};
		return inTransaction() ? run() : transaction("runs", run);
	},
	claimPendingServerWorkspaceSyncs: async (
		owner,
		updatedAt,
		staleBeforeIso,
		excludeWorkspaceIds,
	) => {
		const excluded = new Set(excludeWorkspaceIds ?? []);
		const candidates =
			staleBeforeIso === undefined
				? await many(
						`SELECT id, workspace_id FROM workspace_syncs
						WHERE machine_id IS NULL AND status = 'pending'
						ORDER BY created_at ASC, id ASC`,
						[],
						(row) =>
							z
								.object({
									id: WorkspaceSyncId,
									workspace_id: WorkspaceId,
								})
								.parse(row),
					)
				: await many(
						`SELECT id, workspace_id FROM workspace_syncs
						WHERE machine_id IS NULL
							AND (status = 'pending' OR (status = 'running' AND updated_at <= $1))
						ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END ASC, created_at ASC, id ASC`,
						[staleBeforeIso],
						(row) =>
							z
								.object({
									id: WorkspaceSyncId,
									workspace_id: WorkspaceId,
								})
								.parse(row),
					);
		const claimed: WorkspaceSyncRecord[] = [];
		for (const { id, workspace_id: workspaceId } of candidates) {
			if (excluded.has(workspaceId)) continue;
			excluded.add(workspaceId);
			const tryClaim = async () => {
				// Lock the workspace row first (global lock order:
				// workspaces -> workspace_syncs -> durable_runs) so concurrent
				// server sync claims and server run claims serialize atomically
				// across workers in both PostgreSQL READ COMMITTED and SQLite.
				await query(
					`UPDATE workspaces
					SET updated_at = updated_at
					WHERE id = $1`,
					[workspaceId],
				);
				if (staleBeforeIso !== undefined) {
					// Fence and demote other stale running server syncs (or this stale
					// row if a fresher running sync already exists) under the workspace
					// row lock so pre-existing duplicate claims cannot deadlock recovery.
					await query(
						`UPDATE workspace_syncs
						SET status = 'pending',
							claim_owner = NULL,
							claim_epoch = claim_epoch + 1,
							updated_at = $4
						WHERE workspace_id = $1
							AND machine_id IS NULL
							AND status = 'running'
							AND updated_at <= $3
							AND (
								id != $2
								OR EXISTS (
									SELECT 1 FROM workspace_syncs fresh
									WHERE fresh.workspace_id = $1
										AND fresh.machine_id IS NULL
										AND fresh.status = 'running'
										AND fresh.id != workspace_syncs.id
										AND fresh.updated_at > $3
								)
							)`,
						[workspaceId, id, staleBeforeIso, updatedAt],
					);
				}
				return staleBeforeIso === undefined
					? await one(
							`UPDATE workspace_syncs
							SET status = 'running',
								claim_owner = $2,
								claim_epoch = claim_epoch + 1,
								updated_at = $3
							WHERE id = $1
								AND machine_id IS NULL
								AND status = 'pending'
								AND NOT EXISTS (
									SELECT 1 FROM workspace_syncs active
									WHERE active.workspace_id = workspace_syncs.workspace_id
										AND active.machine_id IS NULL
										AND active.status = 'running'
								)
								AND NOT EXISTS (
									SELECT 1 FROM workspaces w
									JOIN durable_runs r
										ON r.delivery_id = w.delivery_id
										AND r.agent_id = w.member_id
									WHERE w.id = workspace_syncs.workspace_id
										AND w.host_kind = 'server'
										AND r.host_kind = 'server'
										AND r.status IN ('leased', 'settling')
								)
							RETURNING ${workspaceSyncColumns}`,
							[id, owner, updatedAt],
							(item) => WorkspaceSyncRow.parse(item),
						)
					: await one(
							`UPDATE workspace_syncs
							SET status = 'running',
								claim_owner = $2,
								claim_epoch = claim_epoch + 1,
								updated_at = $3
							WHERE id = $1
								AND machine_id IS NULL
								AND (status = 'pending' OR (status = 'running' AND updated_at <= $4))
								AND NOT EXISTS (
									SELECT 1 FROM workspace_syncs active
									WHERE active.workspace_id = workspace_syncs.workspace_id
										AND active.machine_id IS NULL
										AND active.status = 'running'
										AND active.id != workspace_syncs.id
								)
								AND NOT EXISTS (
									SELECT 1 FROM workspaces w
									JOIN durable_runs r
										ON r.delivery_id = w.delivery_id
										AND r.agent_id = w.member_id
									WHERE w.id = workspace_syncs.workspace_id
										AND w.host_kind = 'server'
										AND r.host_kind = 'server'
										AND r.status IN ('leased', 'settling')
								)
							RETURNING ${workspaceSyncColumns}`,
							[id, owner, updatedAt, staleBeforeIso],
							(item) => WorkspaceSyncRow.parse(item),
						);
			};
			const row = inTransaction()
				? await tryClaim()
				: await transaction("runs", tryClaim);
			if (row !== undefined) claimed.push(row);
		}
		return claimed;
	},
	renewServerWorkspaceSync: ({ syncId, claimOwner, claimEpoch, updatedAt }) =>
		one(
			`UPDATE workspace_syncs
			SET updated_at = CASE WHEN updated_at < $4 THEN $4 ELSE updated_at END
			WHERE id = $1
				AND machine_id IS NULL
				AND status = 'running'
				AND claim_owner = $2
				AND claim_epoch = $3
			RETURNING ${workspaceSyncColumns}`,
			[syncId, claimOwner, claimEpoch, updatedAt],
			(row) => WorkspaceSyncRow.parse(row),
		),
	releaseServerWorkspaceSync: ({ syncId, claimOwner, claimEpoch, updatedAt }) =>
		one(
			`UPDATE workspace_syncs
			SET status = 'pending',
				claim_owner = NULL,
				updated_at = $4
			WHERE id = $1
				AND machine_id IS NULL
				AND status = 'running'
				AND claim_owner = $2
				AND claim_epoch = $3
			RETURNING ${workspaceSyncColumns}`,
			[syncId, claimOwner, claimEpoch, updatedAt],
			(row) => WorkspaceSyncRow.parse(row),
		),
	completeServerWorkspaceSync: ({
		syncId,
		claimOwner,
		claimEpoch,
		ok,
		error,
		updatedAt,
	}) =>
		one(
			`UPDATE workspace_syncs
			SET status = $4,
				error_text = $5,
				updated_at = $6
			WHERE id = $1
				AND machine_id IS NULL
				AND status = 'running'
				AND claim_owner = $2
				AND claim_epoch = $3
			RETURNING ${workspaceSyncColumns}`,
			[
				syncId,
				claimOwner,
				claimEpoch,
				ok ? "completed" : "failed",
				ok ? null : (error ?? null),
				updatedAt,
			],
			(row) => WorkspaceSyncRow.parse(row),
		),
	completeWorkspaceSync: ({ syncId, machineId, ok, error, updatedAt }) =>
		one(
			`UPDATE workspace_syncs
			SET status = $3,
				error_text = $4,
				updated_at = $5
			WHERE id = $1 AND machine_id = $2 AND status IN ('pending', 'running')
			RETURNING ${workspaceSyncColumns}`,
			[
				syncId,
				machineId,
				ok ? "completed" : "failed",
				ok ? null : (error ?? null),
				updatedAt,
			],
			(row) => WorkspaceSyncRow.parse(row),
		),
	insertRoomArtifact: async (input) => {
		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				return await transaction(input.deliveryId, async () => {
					const previous = await one(
						`SELECT id, version
						FROM room_artifacts
						WHERE delivery_id = $1 AND lineage_key = $2
						ORDER BY version DESC
						LIMIT 1`,
						[input.deliveryId, input.lineageKey],
						(row) =>
							z
								.object({
									id: ArtifactId,
									version: z.number().int().positive(),
								})
								.parse(row),
					);
					const version = (previous?.version ?? 0) + 1;
					const parentArtifactId = previous?.id ?? null;
					const inserted = await one(
						`INSERT INTO room_artifacts (
							id, delivery_id, lineage_key, name, version, parent_artifact_id,
							media_type, bytes, sha256, object_key, created_by, run_id, workspace_id, summary, created_at
						) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
						RETURNING ${roomArtifactColumns}`,
						[
							input.id,
							input.deliveryId,
							input.lineageKey,
							input.name,
							version,
							parentArtifactId,
							input.mediaType,
							input.bytes,
							input.sha256,
							input.objectKey,
							input.createdBy,
							input.runId,
							input.workspaceId,
							input.summary ?? null,
							input.createdAt,
						],
						(row) => RoomArtifactRow.parse(row),
					);
					if (inserted === undefined) {
						throw new Error(`Failed to insert room artifact ${input.id}.`);
					}
					return inserted;
				});
			} catch (error) {
				const pgConflict =
					error instanceof Error &&
					"code" in error &&
					error.code === "23505" &&
					(!("constraint" in error) ||
						error.constraint !== "room_artifacts_pkey");
				if (!pgConflict || attempt === 4) throw error;
			}
		}
		throw new Error(`Failed to insert room artifact ${input.id}.`);
	},
	roomArtifact: (deliveryId, artifactId) =>
		one(
			`SELECT ${roomArtifactColumns}
			FROM room_artifacts
			WHERE delivery_id = $1 AND id = $2`,
			[deliveryId, artifactId],
			(row) => RoomArtifactRow.parse(row),
		),
	latestRoomArtifacts: (deliveryId) =>
		many(
			`SELECT a.id, a.delivery_id, a.lineage_key, a.name, a.version, a.parent_artifact_id,
				a.media_type, a.bytes, a.sha256, a.object_key, a.created_by, a.run_id, a.workspace_id, a.summary, a.created_at
			FROM room_artifacts a
			WHERE a.delivery_id = $1
			  AND a.version = (
				SELECT MAX(latest.version)
				FROM room_artifacts latest
				WHERE latest.delivery_id = a.delivery_id AND latest.lineage_key = a.lineage_key
			  )
			ORDER BY a.created_at ASC, a.id ASC`,
			[deliveryId],
			(row) => RoomArtifactRow.parse(row),
		),
});
