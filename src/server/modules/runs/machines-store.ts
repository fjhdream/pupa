import { z } from "zod";
import { MachineId } from "../../../../packages/contract/src/ids.ts";
import type { Store, StoreSql } from "../../store.ts";
import {
	MachineRow,
	MachineStateRow,
	machineColumns,
	machineStateColumns,
} from "./rows.ts";

export function machinesStoreOver({
	query,
	one,
	many,
	changed,
	transaction,
}: StoreSql): Pick<
	Store,
	| "insertMachine"
	| "touchMachine"
	| "touchIdleMachine"
	| "machineLastSeen"
	| "machinesOf"
	| "machineStatesOf"
	| "machine"
	| "machineState"
	| "machineByToken"
	| "revokeMachine"
	| "setMachineAutoApprove"
	| "machineAutoApprove"
	| "disconnectMachineSession"
	| "heartbeatMachine"
	| "requestMachineReconnect"
	| "takeMachineReconnect"
	| "noteMachineGrace"
	| "clearMachineGrace"
> {
	return {
		insertMachine: async (machine, tokenHash) => {
			await query(
				"INSERT INTO machines (id, owner_id, name, token_hash, created_at) VALUES ($1, $2, $3, $4, $5)",
				[
					machine.id,
					machine.ownerId,
					machine.name,
					tokenHash,
					machine.createdAt,
				],
			);
		},
		touchMachine: async (id, at) => {
			await query(
				"UPDATE machines SET last_seen_at = $1 WHERE id = $2 AND revoked_at IS NULL",
				[at, id],
			);
		},
		// True only when a full pull would find nothing to do. The conditions mirror
		// claimOutbox, durableRunsOfMachine and claimPendingWorkspaceSyncs, and the
		// write matches touchMachine plus clearMachineGrace.
		touchIdleMachine: ({ id, connectionId, at, staleSyncBefore }) =>
			changed(
				`UPDATE machines
			SET last_seen_at = $3, grace_until = NULL
			WHERE id = $1
			  AND connection_id = $2
			  AND revoked_at IS NULL
			  AND programs_json IS NOT NULL
			  AND NOT EXISTS (
				SELECT 1 FROM outbox
				WHERE processed_at IS NULL
				  AND (claimed_until IS NULL OR claimed_until <= $3)
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM durable_runs
				WHERE host_kind = 'machine'
				  AND machine_id = $1
				  AND status != 'finished'
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM workspace_syncs
				WHERE machine_id = $1
				  AND (status = 'pending' OR (status = 'running' AND updated_at <= $4))
			  )`,
				[id, connectionId, at, staleSyncBefore],
			),
		machineLastSeen: async () => {
			const rows = await many(
				"SELECT id, last_seen_at FROM machines WHERE revoked_at IS NULL AND last_seen_at IS NOT NULL",
				[],
				(row) =>
					z.object({ id: MachineId, last_seen_at: z.string() }).parse(row),
			);
			return new Map(rows.map((row) => [row.id, row.last_seen_at]));
		},
		machinesOf: (ownerId) =>
			many(
				`SELECT ${machineColumns} FROM machines WHERE owner_id = $1 AND revoked_at IS NULL AND NOT sandbox ORDER BY created_at, row_id`,
				[ownerId],
				(row) => MachineRow.parse(row),
			),
		machineStatesOf: (ownerId) =>
			many(
				`SELECT ${machineStateColumns} FROM machines WHERE owner_id = $1 AND revoked_at IS NULL AND NOT sandbox ORDER BY created_at, row_id`,
				[ownerId],
				(row) => MachineStateRow.parse(row),
			),
		machine: (id) =>
			one(
				`SELECT ${machineColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL`,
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
				`SELECT ${machineColumns} FROM machines WHERE token_hash = $1 AND revoked_at IS NULL`,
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
		setMachineAutoApprove: (id, ownerId, enabled) =>
			changed(
				`UPDATE machines SET auto_approve = $3
			WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL AND NOT sandbox`,
				[id, ownerId, enabled],
			),
		// FOR SHARE: a switch-off waits for this transaction, and once it is saved
		// no later request reads the old value.
		machineAutoApprove: async (id) =>
			(await one(
				`SELECT auto_approve FROM machines
			WHERE id = $1 AND revoked_at IS NULL AND NOT sandbox
			FOR SHARE`,
				[id],
				(row) =>
					z.object({ auto_approve: z.boolean() }).parse(row).auto_approve,
			)) === true,
		disconnectMachineSession: ({
			id,
			connectionId,
			at,
			graceMs,
			anchorAtDisconnect,
		}) =>
			transaction("machines", async () => {
				const current = await one(
					`SELECT ${machineStateColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL FOR UPDATE`,
					[id],
					(row) => MachineStateRow.parse(row),
				);
				if (current === undefined || current.connectionId !== connectionId) {
					return undefined;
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
				WHERE id = $1`,
					[id, graceUntil],
				);
				return { graceUntil };
			}),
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
				const current = await one(
					`SELECT ${machineStateColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL FOR UPDATE`,
					[id],
					(row) => MachineStateRow.parse(row),
				);
				if (current === undefined) return null;
				if (!register && current.connectionId !== connectionId) {
					if (current.connectionId === null) {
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
				const previousConnectionId =
					current.connectionId !== null && current.connectionId !== connectionId
						? current.connectionId
						: null;
				await query(
					`UPDATE machines
				SET connection_id = $2,
					contract_version = COALESCE($3, contract_version),
					programs_json = CASE
						WHEN $4::boolean THEN NULL
						ELSE COALESCE($5, programs_json)
					END,
					mounts_json = COALESCE($7, mounts_json),
					last_seen_at = $6
				WHERE id = $1`,
					[
						id,
						connectionId,
						contractVersion ?? null,
						register && programs === undefined,
						programs === undefined ? null : JSON.stringify(programs),
						at,
						mounts === undefined ? null : JSON.stringify(mounts),
					],
				);
				return {
					replaced: false,
					previousConnectionId,
					hurry: current.hurry,
				};
			}),
		requestMachineReconnect: async (id) => {
			await query(
				"UPDATE machines SET hurry = TRUE WHERE id = $1 AND revoked_at IS NULL",
				[id],
			);
		},
		takeMachineReconnect: async (id) =>
			changed(
				"UPDATE machines SET hurry = FALSE WHERE id = $1 AND hurry AND revoked_at IS NULL",
				[id],
			),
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
	};
}
