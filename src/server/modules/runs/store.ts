import { z } from "zod";
import {
	type RunnerKind,
	runnerOrder,
} from "../../../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	MemberId,
	RunId,
} from "../../../../packages/contract/src/ids.ts";
import { serializeContext } from "../../room-snapshot.ts";
import type { Store, StoreSql } from "../../store.ts";
import type { WorkspacesStore } from "../workspaces/index.ts";
import type { DurableRunRecord } from "./rows.ts";
import {
	DurableRunRow,
	durableRunColumns,
	MachineRow,
	MachineStateRow,
	machineStateColumns,
} from "./rows.ts";

// The store methods the runs module calls, and the workspaces port, since
// runs hands its store to the workspaces module.
export type RunsStore = WorkspacesStore &
	Pick<
		Store,
		| "claimMachineRuns"
		| "claimOutbox"
		| "claimPendingServerWorkspaceSyncs"
		| "claimServerRun"
		| "clearMachineGrace"
		| "completeOutbox"
		| "connectMachineSession"
		| "disconnectMachineSession"
		| "durableRun"
		| "durableRunsOfMachine"
		| "expiredLeasedRuns"
		| "expiredWaitingRuns"
		| "heartbeatMachine"
		| "insertDurableRun"
		| "insertMachine"
		| "jobImageAccess"
		| "machine"
		| "machineByToken"
		| "machineState"
		| "machineStatesOf"
		| "markMachineRunsDispatched"
		| "markMachineStopped"
		| "noteMachineGrace"
		| "peekClaimableMachineRuns"
		| "recordDurableRunSteps"
		| "recordMachinePrograms"
		| "releaseDroppedMachineRun"
		| "renewDurableRunLease"
		| "requestDurableRunCancel"
		| "requestMachineReconnect"
		| "revokeMachine"
		| "settleDurableRun"
		| "takeMachineReconnect"
		| "tombstoneDurableRunCancel"
		| "touchMachine"
		| "unfinishedDurableRuns"
		| "updateDurableRunStart"
		// These read or write tables another module owns.
		| "claimPendingWorkspaceSyncs"
		| "completeServerWorkspaceSync"
		| "completeWorkspaceSync"
		| "deleteExpiredImageClaim"
		| "expiredImageClaims"
		| "imageClaim"
		| "latestRoomArtifacts"
		| "releaseServerWorkspaceSync"
		| "releaseWorkspaceSyncs"
		| "renewServerWorkspaceSync"
		| "requeueRunningWorkspaceSyncs"
		| "unpromotedCommittedImageClaims"
		| "updateImageClaimObjectKey"
		| "workspace"
		| "workspaceByMember"
	>;

export const runsStoreOver = ({
	query,
	one,
	many,
	changed,
	transaction,
	tx,
}: StoreSql): Pick<
	Store,
	| "insertDurableRun"
	| "tombstoneDurableRunCancel"
	| "durableRun"
	| "durableRunsOfMachine"
	| "unfinishedDurableRuns"
	| "claimServerRun"
	| "peekClaimableMachineRuns"
	| "claimMachineRuns"
	| "updateDurableRunStart"
	| "markMachineRunsDispatched"
	| "renewDurableRunLease"
	| "releaseDroppedMachineRun"
	| "requestDurableRunCancel"
	| "recordDurableRunSteps"
	| "settleDurableRun"
	| "expiredLeasedRuns"
	| "expiredWaitingRuns"
	| "insertMachine"
	| "touchMachine"
	| "machineLastSeen"
	| "machinesOf"
	| "machineStatesOf"
	| "machine"
	| "machineState"
	| "machineByToken"
	| "revokeMachine"
	| "connectMachineSession"
	| "disconnectMachineSession"
	| "recordMachinePrograms"
	| "heartbeatMachine"
	| "requestMachineReconnect"
	| "takeMachineReconnect"
	| "markMachineStopped"
	| "noteMachineGrace"
	| "clearMachineGrace"
> => ({
	insertDurableRun: async (run) => {
		const resolvedSeq =
			run.queuedSeq ??
			(await one(
				"SELECT event_seq FROM outbox WHERE run_id = $1 AND event_seq IS NOT NULL",
				[run.id],
				(row) => z.object({ event_seq: z.number() }).parse(row).event_seq,
			)) ??
			0;
		return changed(
			`INSERT INTO durable_runs (
				id, delivery_id, agent_id, trigger_message_id, queued_seq, host_kind, machine_id, machine_name,
				runner, thinking_json, status, lease_holder, lease_epoch, lease_expires_at,
				grace_since, grace_deadline, cancel_requested, started_at, dispatched_at, reran_pending,
				seen_context_json, job_json, next_batch, step_count, created_at, updated_at
			) VALUES (
				$1, $2, $3, $4, $15, $5, $6, $7,
				$8, $9, 'queued', NULL, 0, NULL,
				NULL, NULL, $10, NULL, NULL, $11,
				NULL, NULL, $12, $13, $14, $14
			)
			ON CONFLICT (id) DO NOTHING`,
			[
				run.id,
				run.deliveryId,
				run.agentId,
				run.triggerMessageId,
				run.hostKind,
				run.machineId,
				run.machineName,
				run.runner,
				run.thinking === undefined ? null : JSON.stringify(run.thinking),
				false,
				false,
				run.nextBatch ?? 0,
				run.stepCount ?? 0,
				run.createdAt,
				resolvedSeq,
			],
		);
	},
	tombstoneDurableRunCancel: async (run, updatedAt) => {
		const resolvedSeq =
			run.queuedSeq ??
			(await one(
				"SELECT event_seq FROM outbox WHERE run_id = $1 AND event_seq IS NOT NULL",
				[run.id],
				(row) => z.object({ event_seq: z.number() }).parse(row).event_seq,
			)) ??
			0;
		await query(
			`INSERT INTO durable_runs (
				id, delivery_id, agent_id, trigger_message_id, queued_seq, host_kind, machine_id, machine_name,
				runner, thinking_json, status, lease_holder, lease_epoch, lease_expires_at,
				grace_since, grace_deadline, cancel_requested, started_at, dispatched_at, reran_pending,
				seen_context_json, job_json, next_batch, step_count, created_at, updated_at
			) VALUES (
				$1, $2, $3, $4, $16, $5, $6, $7,
				$8, $9, 'finished', NULL, 0, NULL,
				NULL, NULL, $10, NULL, NULL, $11,
				NULL, NULL, $12, $13, $14, $15
			)
			ON CONFLICT (id) DO UPDATE SET
				cancel_requested = $10,
				status = CASE
					WHEN durable_runs.status IN ('queued', 'waiting', 'settling') THEN 'finished'
					ELSE durable_runs.status
				END,
				lease_expires_at = CASE
					WHEN durable_runs.status IN ('queued', 'waiting', 'settling') THEN NULL
					ELSE durable_runs.lease_expires_at
				END,
				updated_at = $15`,
			[
				run.id,
				run.deliveryId,
				run.agentId,
				run.triggerMessageId,
				run.hostKind,
				run.machineId,
				run.machineName,
				run.runner,
				run.thinking === undefined ? null : JSON.stringify(run.thinking),
				true,
				false,
				run.nextBatch ?? 0,
				run.stepCount ?? 0,
				run.createdAt,
				updatedAt,
				resolvedSeq,
			],
		);
	},
	durableRun: (runId) =>
		one(
			`SELECT ${durableRunColumns} FROM durable_runs WHERE id = $1`,
			[runId],
			(row) => DurableRunRow.parse(row),
		),
	durableRunsOfMachine: (machineId) =>
		many(
			`SELECT ${durableRunColumns} FROM durable_runs
			WHERE host_kind = 'machine' AND machine_id = $1 AND status != 'finished'
			ORDER BY queued_seq ASC, row_id ASC`,
			[machineId],
			(row) => DurableRunRow.parse(row),
		),
	unfinishedDurableRuns: () =>
		many(
			`SELECT ${durableRunColumns} FROM durable_runs
			WHERE status != 'finished'
			ORDER BY queued_seq ASC, row_id ASC`,
			[],
			(row) => DurableRunRow.parse(row),
		),
	claimServerRun: async (workerId, nowIso, leaseExpiresAtIso) => {
		const candidates = await many(
			`SELECT id, delivery_id, agent_id FROM durable_runs
			WHERE host_kind = 'server'
			  AND status = 'queued'
			  AND cancel_requested = $1
			  AND NOT EXISTS (
				SELECT 1 FROM durable_runs earlier
				WHERE earlier.agent_id = durable_runs.agent_id
				  AND earlier.status != 'finished'
				  AND (
					earlier.queued_seq < durable_runs.queued_seq
					OR (earlier.queued_seq = durable_runs.queued_seq AND earlier.row_id < durable_runs.row_id)
				  )
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM outbox pending
				WHERE pending.agent_id = durable_runs.agent_id
				  AND pending.topic = 'run.queued'
				  AND pending.processed_at IS NULL
				  AND pending.event_seq IS NOT NULL
				  AND pending.event_seq < durable_runs.queued_seq
				  AND (
					pending.run_id IS NULL
					OR NOT EXISTS (
						SELECT 1 FROM durable_runs materialized
						WHERE materialized.id = pending.run_id
					)
				  )
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM workspaces w
				JOIN workspace_syncs ws ON ws.workspace_id = w.id
				WHERE w.delivery_id = durable_runs.delivery_id
				  AND w.member_id = durable_runs.agent_id
				  AND ws.machine_id IS NULL
				  AND ws.status = 'running'
			  )
			ORDER BY queued_seq ASC, row_id ASC
			LIMIT 8`,
			[false],
			(row) =>
				z
					.object({
						id: RunId,
						delivery_id: DeliveryId,
						agent_id: MemberId,
					})
					.parse(row),
		);
		for (const {
			id,
			delivery_id: deliveryId,
			agent_id: agentId,
		} of candidates) {
			const tryClaim = async () => {
				// Lock the agent's workspace row first (global lock order:
				// workspaces -> workspace_syncs -> durable_runs) so concurrent
				// server run and workspace sync claims serialize atomically across
				// workers in both PostgreSQL READ COMMITTED and SQLite.
				await query(
					`UPDATE workspaces
					SET updated_at = updated_at
					WHERE delivery_id = $1 AND member_id = $2`,
					[deliveryId, agentId],
				);
				return await one(
					`UPDATE durable_runs
					SET status = 'leased',
						lease_holder = $2,
						lease_epoch = lease_epoch + 1,
						lease_expires_at = $3,
						dispatched_at = NULL,
						updated_at = $4
					WHERE id = $1
					  AND host_kind = 'server'
					  AND status = 'queued'
					  AND cancel_requested = $5
					  AND NOT EXISTS (
						SELECT 1 FROM durable_runs earlier
						WHERE earlier.agent_id = durable_runs.agent_id
						  AND earlier.status != 'finished'
						  AND (
							earlier.queued_seq < durable_runs.queued_seq
							OR (earlier.queued_seq = durable_runs.queued_seq AND earlier.row_id < durable_runs.row_id)
						  )
					  )
					  AND NOT EXISTS (
						SELECT 1 FROM outbox pending
						WHERE pending.agent_id = durable_runs.agent_id
						  AND pending.topic = 'run.queued'
						  AND pending.processed_at IS NULL
						  AND pending.event_seq IS NOT NULL
						  AND pending.event_seq < durable_runs.queued_seq
						  AND (
							pending.run_id IS NULL
							OR NOT EXISTS (
								SELECT 1 FROM durable_runs materialized
								WHERE materialized.id = pending.run_id
							)
						  )
					  )
					  AND NOT EXISTS (
						SELECT 1 FROM workspaces w
						JOIN workspace_syncs ws ON ws.workspace_id = w.id
						WHERE w.delivery_id = durable_runs.delivery_id
						  AND w.member_id = durable_runs.agent_id
						  AND ws.machine_id IS NULL
						  AND ws.status = 'running'
					  )
					RETURNING ${durableRunColumns}`,
					[id, workerId, leaseExpiresAtIso, nowIso, false],
					(row) => DurableRunRow.parse(row),
				);
			};
			const claimed =
				tx.getStore() !== undefined
					? await tryClaim()
					: await transaction("runs", tryClaim);
			if (claimed !== undefined) return claimed;
		}
		return undefined;
	},
	peekClaimableMachineRuns: async ({
		machineId,
		readyRunners,
		limit,
		nowIso,
	}) => {
		if (limit <= 0 || readyRunners.length === 0) return [];
		const allowed = new Set<RunnerKind>(readyRunners);
		const rows = await many(
			`SELECT ${durableRunColumns} FROM durable_runs
			WHERE host_kind = 'machine'
			  AND machine_id = $1
			  AND cancel_requested = $2
			  AND (status = 'queued' OR (status = 'waiting' AND (reran_pending = $3 OR started_at IS NULL)))
			  AND (grace_deadline IS NULL OR grace_deadline > $5)
			  AND NOT EXISTS (
				SELECT 1 FROM durable_runs earlier
				WHERE earlier.agent_id = durable_runs.agent_id
				  AND earlier.status != 'finished'
				  AND (
					earlier.queued_seq < durable_runs.queued_seq
					OR (earlier.queued_seq = durable_runs.queued_seq AND earlier.row_id < durable_runs.row_id)
				  )
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM outbox pending
				WHERE pending.agent_id = durable_runs.agent_id
				  AND pending.topic = 'run.queued'
				  AND pending.processed_at IS NULL
				  AND pending.event_seq IS NOT NULL
				  AND pending.event_seq < durable_runs.queued_seq
				  AND (
					pending.run_id IS NULL
					OR NOT EXISTS (
						SELECT 1 FROM durable_runs materialized
						WHERE materialized.id = pending.run_id
					)
				  )
			  )
			ORDER BY queued_seq ASC, row_id ASC
			LIMIT $4`,
			[machineId, false, true, Math.max(limit * 2, 8), nowIso],
			(row) => DurableRunRow.parse(row),
		);
		return rows.filter((row) => allowed.has(row.runner)).slice(0, limit);
	},
	claimMachineRuns: async ({
		machineId,
		connectionId,
		readyRunners,
		limit,
		onlyRunId,
		nowIso,
		leaseExpiresAtIso,
	}) => {
		if (limit <= 0 || readyRunners.length === 0) return [];
		const allowed = new Set<RunnerKind>(readyRunners);
		const candidates =
			onlyRunId !== undefined
				? await many(
						`SELECT id, runner FROM durable_runs WHERE id = $1 AND host_kind = 'machine' AND machine_id = $2`,
						[onlyRunId, machineId],
						(row) =>
							z.object({ id: RunId, runner: z.enum(runnerOrder) }).parse(row),
					)
				: await many(
						`SELECT id, runner FROM durable_runs
			WHERE host_kind = 'machine'
			  AND machine_id = $1
			  AND cancel_requested = $2
			  AND (status = 'queued' OR (status = 'waiting' AND (reran_pending = $3 OR started_at IS NULL)))
			  AND (grace_deadline IS NULL OR grace_deadline > $5)
			  AND NOT EXISTS (
				SELECT 1 FROM durable_runs earlier
				WHERE earlier.agent_id = durable_runs.agent_id
				  AND earlier.status != 'finished'
				  AND (
					earlier.queued_seq < durable_runs.queued_seq
					OR (earlier.queued_seq = durable_runs.queued_seq AND earlier.row_id < durable_runs.row_id)
				  )
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM outbox pending
				WHERE pending.agent_id = durable_runs.agent_id
				  AND pending.topic = 'run.queued'
				  AND pending.processed_at IS NULL
				  AND pending.event_seq IS NOT NULL
				  AND pending.event_seq < durable_runs.queued_seq
				  AND (
					pending.run_id IS NULL
					OR NOT EXISTS (
						SELECT 1 FROM durable_runs materialized
						WHERE materialized.id = pending.run_id
					)
				  )
			  )
			ORDER BY queued_seq ASC, row_id ASC
			LIMIT $4`,
						[machineId, false, true, Math.max(limit * 2, 8), nowIso],
						(row) =>
							z.object({ id: RunId, runner: z.enum(runnerOrder) }).parse(row),
					);
		const claimed: DurableRunRecord[] = [];
		for (const candidate of candidates) {
			if (claimed.length >= limit) break;
			if (!allowed.has(candidate.runner)) continue;
			const row = await one(
				`UPDATE durable_runs
				SET status = 'leased',
					lease_holder = $2,
					lease_epoch = lease_epoch + 1,
					lease_expires_at = $3,
					dispatched_at = NULL,
					updated_at = $4
				WHERE id = $1
				  AND host_kind = 'machine'
				  AND machine_id = $5
				  AND cancel_requested = $6
				  AND (status = 'queued' OR (status = 'waiting' AND (reran_pending = $7 OR started_at IS NULL)))
				  AND (grace_deadline IS NULL OR grace_deadline > $4)
				  AND EXISTS (
					SELECT 1 FROM machines current_machine
					WHERE current_machine.id = $5
					  AND current_machine.revoked_at IS NULL
					  AND current_machine.intentional_stop = $6
					  AND current_machine.connection_id = $2
				  )
				  AND NOT EXISTS (
					SELECT 1 FROM durable_runs earlier
					WHERE earlier.agent_id = durable_runs.agent_id
					  AND earlier.status != 'finished'
					  AND (
						earlier.queued_seq < durable_runs.queued_seq
						OR (earlier.queued_seq = durable_runs.queued_seq AND earlier.row_id < durable_runs.row_id)
					  )
				  )
				  AND NOT EXISTS (
					SELECT 1 FROM outbox pending
					WHERE pending.agent_id = durable_runs.agent_id
					  AND pending.topic = 'run.queued'
					  AND pending.processed_at IS NULL
					  AND pending.event_seq IS NOT NULL
					  AND pending.event_seq < durable_runs.queued_seq
					  AND (
						pending.run_id IS NULL
						OR NOT EXISTS (
							SELECT 1 FROM durable_runs materialized
							WHERE materialized.id = pending.run_id
						)
					  )
				  )
				RETURNING ${durableRunColumns}`,
				[
					candidate.id,
					connectionId,
					leaseExpiresAtIso,
					nowIso,
					machineId,
					false,
					true,
				],
				(item) => DurableRunRow.parse(item),
			);
			if (row !== undefined) claimed.push(row);
		}
		return claimed;
	},
	updateDurableRunStart: ({
		runId,
		epoch,
		connectionId,
		startedAt,
		seenContext,
		overwriteSeenContext,
		preserveGrace,
		job,
		updatedAt,
	}) =>
		changed(
			preserveGrace === true
				? `UPDATE durable_runs
					SET started_at = COALESCE(started_at, $3),
						seen_context_json = CASE
							WHEN $9 = $10 OR reran_pending = $7 THEN $4
							ELSE COALESCE(seen_context_json, $4)
						END,
						job_json = COALESCE($5, job_json),
						reran_pending = $6,
						next_batch = CASE WHEN reran_pending = $7 THEN 0 ELSE next_batch END,
						updated_at = $8
					WHERE id = $1 AND lease_epoch = $2 AND status != 'finished'`
				: connectionId === undefined
					? `UPDATE durable_runs
						SET started_at = COALESCE(started_at, $3),
							seen_context_json = CASE
								WHEN $9 = $10 OR reran_pending = $7 THEN $4
								ELSE COALESCE(seen_context_json, $4)
							END,
							job_json = COALESCE($5, job_json),
							reran_pending = $6,
							grace_since = NULL,
							grace_deadline = NULL,
							next_batch = CASE WHEN reran_pending = $7 THEN 0 ELSE next_batch END,
							updated_at = $8
						WHERE id = $1
						  AND lease_epoch = $2
						  AND status = 'leased'
						  AND cancel_requested = $6`
					: `UPDATE durable_runs
						SET started_at = COALESCE(started_at, $3),
							seen_context_json = CASE
								WHEN $9 = $10 OR reran_pending = $7 THEN $4
								ELSE COALESCE(seen_context_json, $4)
							END,
							job_json = COALESCE($5, job_json),
							reran_pending = $6,
							grace_since = NULL,
							grace_deadline = NULL,
							next_batch = CASE WHEN reran_pending = $7 THEN 0 ELSE next_batch END,
							updated_at = $8
						WHERE id = $1
						  AND lease_epoch = $2
						  AND status = 'leased'
						  AND cancel_requested = $6
						  AND lease_holder = $11
						  AND EXISTS (
							SELECT 1 FROM machines current_machine
							WHERE current_machine.id = durable_runs.machine_id
							  AND current_machine.revoked_at IS NULL
							  AND current_machine.intentional_stop = $6
							  AND current_machine.connection_id = $11
						  )`,
			connectionId === undefined || preserveGrace === true
				? [
						runId,
						epoch,
						startedAt,
						serializeContext(seenContext),
						job === undefined ? null : JSON.stringify(job),
						false,
						true,
						updatedAt,
						overwriteSeenContext === true ? 1 : 0,
						1,
					]
				: [
						runId,
						epoch,
						startedAt,
						serializeContext(seenContext),
						job === undefined ? null : JSON.stringify(job),
						false,
						true,
						updatedAt,
						overwriteSeenContext === true ? 1 : 0,
						1,
						connectionId,
					],
		),
	markMachineRunsDispatched: async ({
		runs,
		connectionId,
		dispatchedAt,
		leaseExpiresAt,
	}) => {
		const dispatched = new Set<RunId>();
		for (const item of runs) {
			const ok = await changed(
				`UPDATE durable_runs
				SET dispatched_at = $3,
					lease_expires_at = $4,
					updated_at = $3
				WHERE id = $1
				  AND lease_epoch = $2
				  AND lease_holder = $5
				  AND status = 'leased'
				  AND cancel_requested = $6
				  AND EXISTS (
					SELECT 1 FROM machines current_machine
					WHERE current_machine.id = durable_runs.machine_id
					  AND current_machine.revoked_at IS NULL
					  AND current_machine.intentional_stop = $6
					  AND current_machine.connection_id = $5
				  )`,
				[
					item.runId,
					item.epoch,
					dispatchedAt,
					leaseExpiresAt,
					connectionId,
					false,
				],
			);
			if (ok) dispatched.add(item.runId);
		}
		return dispatched;
	},
	renewDurableRunLease: ({
		runId,
		epoch,
		leaseHolder,
		leaseExpiresAt,
		status,
		reranPending,
		graceSince,
		graceDeadline,
		ifLeaseExpiredAt,
		requireConnectionId,
		expectedLeaseHolder,
		requireUndispatched,
		updatedAt,
	}) => {
		const params: unknown[] = [
			runId,
			epoch,
			leaseHolder ?? null,
			leaseExpiresAt,
			status ?? null,
			reranPending ?? null,
			graceSince !== undefined ? 1 : 0,
			1,
			graceSince ?? null,
			graceDeadline !== undefined ? 1 : 0,
			1,
			graceDeadline ?? null,
			updatedAt,
		];
		const conditions = ["id = $1", "lease_epoch = $2"];
		if (ifLeaseExpiredAt !== undefined) {
			params.push(ifLeaseExpiredAt);
			conditions.push(
				`status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $${params.length}`,
			);
		} else {
			conditions.push("status != 'finished'");
		}
		if (expectedLeaseHolder !== undefined) {
			params.push(expectedLeaseHolder);
			conditions.push(`lease_holder = $${params.length}`);
		}
		if (requireUndispatched === true) {
			conditions.push("dispatched_at IS NULL");
		}
		if (requireConnectionId !== undefined) {
			params.push(requireConnectionId, false);
			const connIdx = params.length - 1;
			const falseIdx = params.length;
			conditions.push(
				`EXISTS (
					SELECT 1 FROM machines current_machine
					WHERE current_machine.id = durable_runs.machine_id
					  AND current_machine.revoked_at IS NULL
					  AND current_machine.intentional_stop = $${falseIdx}
					  AND current_machine.connection_id = $${connIdx}
				)`,
			);
		}
		return one(
			`UPDATE durable_runs
			SET lease_holder = COALESCE($3, lease_holder),
				lease_expires_at = $4,
				status = COALESCE($5, status),
				reran_pending = COALESCE($6, reran_pending),
				grace_since = CASE WHEN $7 = $8 THEN $9 ELSE grace_since END,
				grace_deadline = CASE WHEN $10 = $11 THEN $12 ELSE grace_deadline END,
				updated_at = $13
			WHERE ${conditions.join(" AND ")}
			RETURNING ${durableRunColumns}`,
			params,
			(row) => DurableRunRow.parse(row),
		);
	},
	releaseDroppedMachineRun: ({ runId, epoch, connectionId, updatedAt }) =>
		changed(
			`UPDATE durable_runs
			SET status = 'queued',
				lease_holder = NULL,
				lease_expires_at = NULL,
				started_at = NULL,
				dispatched_at = NULL,
				job_json = NULL,
				updated_at = $4
			WHERE id = $1 AND lease_epoch = $2 AND lease_holder = $3 AND status = 'leased'`,
			[runId, epoch, connectionId, updatedAt],
		),
	requestDurableRunCancel: (runId, updatedAt) =>
		one(
			`UPDATE durable_runs
			SET cancel_requested = $2, updated_at = $3
			WHERE id = $1 AND status != 'finished'
			RETURNING ${durableRunColumns}`,
			[runId, true, updatedAt],
			(row) => DurableRunRow.parse(row),
		),
	recordDurableRunSteps: async ({
		runId,
		epoch,
		batch,
		count,
		maxSteps,
		updatedAt,
	}) => {
		const write = async () => {
			const current = await one(
				`SELECT ${durableRunColumns} FROM durable_runs WHERE id = $1`,
				[runId],
				(row) => DurableRunRow.parse(row),
			);
			if (
				current === undefined ||
				current.status === "finished" ||
				current.cancelRequested ||
				current.reranPending ||
				(epoch !== undefined &&
					current.leaseEpoch > 0 &&
					current.leaseEpoch !== epoch)
			) {
				return { kind: "fenced" as const };
			}
			if (batch !== undefined && batch < current.nextBatch) {
				return { kind: "duplicate_batch" as const };
			}
			const remaining = Math.max(0, maxSteps - current.stepCount);
			const acceptCount = Math.min(count, remaining);
			const overflowedBefore = current.stepCount > maxSteps;
			const nextStepCount = Math.min(maxSteps + 1, current.stepCount + count);
			const addCutNote = !overflowedBefore && nextStepCount > maxSteps;
			const nextBatch =
				batch === undefined
					? current.nextBatch
					: Math.max(current.nextBatch, batch + 1);
			const updated = await changed(
				`UPDATE durable_runs
				SET step_count = $2, next_batch = $3, updated_at = $4
				WHERE id = $1
				  AND lease_epoch = $5
				  AND next_batch = $6
				  AND status != 'finished'
				  AND cancel_requested = $7
				  AND reran_pending = $8`,
				[
					runId,
					nextStepCount,
					nextBatch,
					updatedAt,
					current.leaseEpoch,
					current.nextBatch,
					false,
					false,
				],
			);
			if (!updated) {
				const latest = await one(
					`SELECT ${durableRunColumns} FROM durable_runs WHERE id = $1`,
					[runId],
					(row) => DurableRunRow.parse(row),
				);
				if (
					latest !== undefined &&
					latest.status !== "finished" &&
					!latest.cancelRequested &&
					!latest.reranPending &&
					batch !== undefined &&
					batch < latest.nextBatch &&
					(epoch === undefined ||
						latest.leaseEpoch === 0 ||
						latest.leaseEpoch === epoch)
				) {
					return { kind: "duplicate_batch" as const };
				}
				return { kind: "fenced" as const };
			}
			return { kind: "ok" as const, acceptCount, addCutNote };
		};
		return tx.getStore() !== undefined ? write() : transaction("runs", write);
	},
	settleDurableRun: async ({
		runId,
		epoch,
		ifExpired,
		requireUncancelled,
		requireNotReranPending,
		updatedAt,
	}) => {
		const params: unknown[] = [runId, updatedAt];
		const conditions = ["id = $1", "status != 'finished'"];
		if (requireUncancelled === true) {
			params.push(false);
			conditions.push(`cancel_requested = $${params.length}`);
		}
		if (requireNotReranPending === true) {
			params.push(false);
			conditions.push(`reran_pending = $${params.length}`);
		}
		if (epoch !== undefined) {
			params.push(epoch);
			conditions.push(`(lease_epoch = $${params.length} OR lease_epoch = 0)`);
		}
		if (ifExpired !== undefined) {
			params.push(ifExpired.at);
			const idx = params.length;
			if (ifExpired.kind === "lease") {
				conditions.push(
					`status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $${idx}`,
				);
			} else if (ifExpired.kind === "grace") {
				conditions.push(
					`status IN ('waiting', 'queued') AND grace_deadline IS NOT NULL AND grace_deadline <= $${idx}`,
				);
			} else {
				conditions.push(
					`status = 'settling' AND ((grace_deadline IS NOT NULL AND grace_deadline <= $${idx}) OR (grace_deadline IS NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= $${idx}))`,
				);
			}
		}
		const settled = await one(
			`UPDATE durable_runs
			SET status = 'finished', lease_expires_at = NULL, updated_at = $2
			WHERE ${conditions.join(" AND ")}
			RETURNING ${durableRunColumns}`,
			params,
			(row) => DurableRunRow.parse(row),
		);
		return settled ?? "fenced";
	},
	expiredLeasedRuns: (nowIso, limit) =>
		many(
			`SELECT ${durableRunColumns} FROM durable_runs
			WHERE status = 'leased'
			  AND lease_expires_at IS NOT NULL
			  AND lease_expires_at <= $1
			ORDER BY lease_expires_at ASC
			LIMIT $2`,
			[nowIso, limit],
			(row) => DurableRunRow.parse(row),
		),
	expiredWaitingRuns: (nowIso, limit) =>
		many(
			`SELECT ${durableRunColumns} FROM durable_runs
			WHERE status IN ('waiting', 'queued')
			  AND grace_deadline IS NOT NULL
			  AND grace_deadline <= $1
			ORDER BY grace_deadline ASC
			LIMIT $2`,
			[nowIso, limit],
			(row) => DurableRunRow.parse(row),
		),
	insertMachine: async (machine, tokenHash) => {
		await query(
			"INSERT INTO machines (id, owner_id, name, token_hash, created_at) VALUES ($1, $2, $3, $4, $5)",
			[machine.id, machine.ownerId, machine.name, tokenHash, machine.createdAt],
		);
	},
	touchMachine: async (id, at) => {
		await query(
			"UPDATE machines SET last_seen_at = $1 WHERE id = $2 AND revoked_at IS NULL",
			[at, id],
		);
	},
	machineLastSeen: async () => {
		const rows = await many(
			"SELECT id, last_seen_at FROM machines WHERE revoked_at IS NULL AND last_seen_at IS NOT NULL",
			[],
			(row) => z.object({ id: MachineId, last_seen_at: z.string() }).parse(row),
		);
		return new Map(rows.map((row) => [row.id, row.last_seen_at]));
	},
	machinesOf: (ownerId) =>
		many(
			"SELECT id, owner_id, name, created_at FROM machines WHERE owner_id = $1 AND revoked_at IS NULL ORDER BY created_at, row_id",
			[ownerId],
			(row) => MachineRow.parse(row),
		),
	machineStatesOf: (ownerId) =>
		many(
			`SELECT ${machineStateColumns} FROM machines WHERE owner_id = $1 AND revoked_at IS NULL ORDER BY created_at, row_id`,
			[ownerId],
			(row) => MachineStateRow.parse(row),
		),
	machine: (id) =>
		one(
			"SELECT id, owner_id, name, created_at FROM machines WHERE id = $1 AND revoked_at IS NULL",
			[id],
			(row) => MachineRow.parse(row),
		),
	machineState: (id) =>
		one(
			`SELECT ${machineStateColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL`,
			[id],
			(row) => MachineStateRow.parse(row),
		),
	machineByToken: (tokenHash) =>
		one(
			"SELECT id, owner_id, name, created_at FROM machines WHERE token_hash = $1 AND revoked_at IS NULL",
			[tokenHash],
			(row) => MachineRow.parse(row),
		),
	revokeMachine: (id, ownerId, at) =>
		changed(
			`UPDATE machines
			SET revoked_at = $1, connection_id = NULL, grace_until = NULL, programs_json = NULL
			WHERE id = $2 AND owner_id = $3 AND revoked_at IS NULL`,
			[at, id, ownerId],
		),
	connectMachineSession: async ({ id, connectionId, contractVersion, at }) =>
		transaction("machines", async () => {
			for (;;) {
				const existing = await one(
					"SELECT connection_id FROM machines WHERE id = $1 AND revoked_at IS NULL",
					[id],
					(row) =>
						z.object({ connection_id: z.string().nullable() }).parse(row),
				);
				if (existing === undefined) {
					return { previousConnectionId: null };
				}
				const previous = existing.connection_id;
				const updated = await changed(
					previous === null
						? `UPDATE machines
							SET connection_id = $2,
								contract_version = $3,
								programs_json = NULL,
								last_seen_at = $4,
								intentional_stop = $5
							WHERE id = $1 AND revoked_at IS NULL AND connection_id IS NULL`
						: `UPDATE machines
							SET connection_id = $2,
								contract_version = $3,
								programs_json = NULL,
								last_seen_at = $4,
								intentional_stop = $5
							WHERE id = $1 AND revoked_at IS NULL AND connection_id = $6`,
					previous === null
						? [id, connectionId, contractVersion, at, false]
						: [id, connectionId, contractVersion, at, false, previous],
				);
				if (!updated) continue;
				return {
					previousConnectionId:
						previous === null || previous === connectionId
							? null
							: (MachineConnectionId.safeParse(previous).data ?? null),
				};
			}
		}),
	disconnectMachineSession: ({
		id,
		connectionId,
		at,
		graceMs,
		anchorAtDisconnect,
	}) =>
		transaction("machines", async () => {
			const current = await one(
				`SELECT ${machineStateColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL`,
				[id],
				(row) => MachineStateRow.parse(row),
			);
			if (current === undefined || current.connectionId !== connectionId) {
				return undefined;
			}
			if (current.intentionalStop) {
				await query(
					`UPDATE machines
					SET connection_id = NULL, programs_json = NULL, grace_until = NULL, intentional_stop = $2
					WHERE id = $1 AND connection_id = $3`,
					[id, false, connectionId],
				);
				return { intentional: true, graceUntil: null };
			}
			const baseMs =
				anchorAtDisconnect === true || current.lastSeenAt === null
					? Date.parse(at)
					: Date.parse(current.lastSeenAt);
			const graceUntil =
				current.graceUntil !== null &&
				Date.parse(current.graceUntil) > Date.parse(at)
					? current.graceUntil
					: new Date(baseMs + graceMs).toISOString();
			await query(
				`UPDATE machines
				SET connection_id = NULL, programs_json = NULL, grace_until = $2
				WHERE id = $1 AND connection_id = $3`,
				[id, graceUntil, connectionId],
			);
			return { intentional: false, graceUntil };
		}),
	recordMachinePrograms: ({ id, connectionId, programs, at }) =>
		changed(
			`UPDATE machines
			SET programs_json = $3, last_seen_at = $4
			WHERE id = $1 AND connection_id = $2 AND revoked_at IS NULL`,
			[id, connectionId, JSON.stringify(programs), at],
		),
	heartbeatMachine: ({
		id,
		connectionId,
		register = false,
		contractVersion,
		programs,
		mounts,
		at,
	}) =>
		transaction("machines", async () => {
			for (;;) {
				const current = await one(
					`SELECT ${machineStateColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL`,
					[id],
					(row) => MachineStateRow.parse(row),
				);
				if (current === undefined) return null;
				if (!register && current.connectionId !== connectionId) {
					if (current.connectionId === null && !current.intentionalStop) {
						return {
							replaced: false,
							expired: true,
							previousConnectionId: null,
							hurry: false,
						};
					}
					return {
						replaced: true,
						previousConnectionId: null,
						hurry: false,
					};
				}
				if (!register && current.intentionalStop) {
					return {
						replaced: true,
						previousConnectionId: null,
						hurry: false,
					};
				}
				const previousConnectionId =
					current.connectionId !== null && current.connectionId !== connectionId
						? current.connectionId
						: null;
				const baseParams = [
					id,
					connectionId,
					contractVersion ?? null,
					register && programs === undefined ? 1 : 0,
					1,
					programs === undefined ? null : JSON.stringify(programs),
					at,
					false,
					mounts === undefined ? null : JSON.stringify(mounts),
				];
				const whereClause =
					current.connectionId === null
						? "WHERE id = $1 AND revoked_at IS NULL AND connection_id IS NULL"
						: register
							? "WHERE id = $1 AND revoked_at IS NULL AND connection_id = $10"
							: "WHERE id = $1 AND revoked_at IS NULL AND connection_id = $10 AND intentional_stop = $8";
				const updated = await changed(
					`UPDATE machines
					SET connection_id = $2,
						contract_version = COALESCE($3, contract_version),
						programs_json = CASE
							WHEN $4 = $5 THEN NULL
							ELSE COALESCE($6, programs_json)
						END,
						mounts_json = COALESCE($9, mounts_json),
						last_seen_at = $7,
						intentional_stop = $8
					${whereClause}`,
					current.connectionId === null
						? baseParams
						: [...baseParams, current.connectionId],
				);
				if (!updated) continue;
				return {
					replaced: false,
					previousConnectionId,
					hurry: current.hurry,
				};
			}
		}),
	requestMachineReconnect: async (id) => {
		await query(
			"UPDATE machines SET hurry = $2 WHERE id = $1 AND revoked_at IS NULL",
			[id, true],
		);
	},
	takeMachineReconnect: async (id) =>
		changed(
			"UPDATE machines SET hurry = $2 WHERE id = $1 AND hurry = $3 AND revoked_at IS NULL",
			[id, false, true],
		),
	markMachineStopped: async (id) =>
		transaction("machines", async () => {
			for (;;) {
				const current = await one(
					`SELECT ${machineStateColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL`,
					[id],
					(row) => MachineStateRow.parse(row),
				);
				if (current === undefined) return null;
				const updated = await changed(
					current.connectionId === null
						? `UPDATE machines
							SET grace_until = NULL,
								programs_json = NULL,
								connection_id = NULL,
								intentional_stop = $2
							WHERE id = $1 AND revoked_at IS NULL AND connection_id IS NULL`
						: `UPDATE machines
							SET grace_until = NULL,
								programs_json = NULL,
								connection_id = NULL,
								intentional_stop = $2
							WHERE id = $1 AND revoked_at IS NULL AND connection_id = $3`,
					current.connectionId === null
						? [id, false]
						: [id, true, current.connectionId],
				);
				if (!updated) continue;
				return current.connectionId;
			}
		}),
	noteMachineGrace: async (id, graceUntil, nowIso) => {
		if (nowIso >= graceUntil) return;
		await query(
			`UPDATE machines
			SET grace_until = $2
			WHERE id = $1 AND revoked_at IS NULL AND connection_id IS NULL`,
			[id, graceUntil],
		);
	},
	clearMachineGrace: async (id, connectionId) => {
		await query(
			connectionId === undefined
				? "UPDATE machines SET grace_until = NULL WHERE id = $1"
				: "UPDATE machines SET grace_until = NULL WHERE id = $1 AND connection_id = $2",
			connectionId === undefined ? [id] : [id, connectionId],
		);
	},
});
