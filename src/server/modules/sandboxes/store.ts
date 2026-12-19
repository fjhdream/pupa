import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import type { MachineRecord, StoreSql } from "../../store.ts";
import {
	type SandboxRecord,
	type SandboxRef,
	SandboxRow,
	type SandboxState,
	sandboxColumns,
} from "./rows.ts";

interface Lease {
	machineId: MachineId;
	holder: string;
}

export interface SandboxStore {
	insertSandboxMachine(
		machine: MachineRecord,
		placeholderTokenHash: string,
	): Promise<void>;
	claimDueSandboxes(query: {
		holder: string;
		now: string;
		leaseUntil: string;
		syncsAskedSince: string;
		limit: number;
	}): Promise<SandboxRecord[]>;
	renewSandboxLease(lease: Lease & { leaseUntil: string }): Promise<boolean>;
	bindSandbox(
		lease: Lease & { sandboxId: SandboxRef; tokenHash: string },
	): Promise<boolean>;
	settleSandbox(lease: Lease & { state: SandboxState }): Promise<boolean>;
}

const preparingAttempts = 5;

export function sandboxesStoreOver({
	query,
	many,
	changed,
}: StoreSql): SandboxStore {
	return {
		insertSandboxMachine: async (machine, placeholderTokenHash) => {
			await query(
				`WITH machine AS (
					INSERT INTO machines (id, owner_id, name, token_hash, created_at, sandbox)
					VALUES ($1, $2, $3, $4, $5, TRUE)
					RETURNING id
				)
				INSERT INTO machine_sandboxes (machine_id, retry_at, created_at)
				SELECT id, $5, $5 FROM machine`,
				[
					machine.id,
					machine.ownerId,
					machine.name,
					placeholderTokenHash,
					machine.createdAt,
				],
			);
		},
		claimDueSandboxes: ({ holder, now, leaseUntil, syncsAskedSince, limit }) =>
			many(
				`UPDATE machine_sandboxes s
				SET lease_holder = $1, lease_until = $3
				FROM machines m
				WHERE m.id = s.machine_id AND s.machine_id IN (
					SELECT d.machine_id FROM machine_sandboxes d
					JOIN machines dm ON dm.id = d.machine_id
					WHERE d.retry_at <= $2
					  AND (d.lease_until IS NULL OR d.lease_until <= $2)
					  AND CASE WHEN dm.revoked_at IS NOT NULL THEN d.sandbox_id IS NOT NULL
						ELSE (d.started_at IS NULL AND d.attempts < $5) OR EXISTS (
							SELECT 1 FROM durable_runs r
							WHERE r.machine_id = d.machine_id
							  AND r.host_kind = 'machine' AND r.status != 'finished')
						OR EXISTS (
							SELECT 1 FROM workspace_syncs w
							WHERE w.machine_id = d.machine_id
							  AND w.status IN ('pending', 'running')
							  AND w.created_at >= $6)
						END
					ORDER BY d.retry_at, d.machine_id
					LIMIT $4
					FOR UPDATE OF d SKIP LOCKED
				)
				RETURNING ${sandboxColumns}`,
				[holder, now, leaseUntil, limit, preparingAttempts, syncsAskedSince],
				(row) => SandboxRow.parse(row),
			),
		renewSandboxLease: ({ machineId, holder, leaseUntil }) =>
			changed(
				"UPDATE machine_sandboxes SET lease_until = $3 WHERE machine_id = $1 AND lease_holder = $2",
				[machineId, holder, leaseUntil],
			),
		bindSandbox: ({ machineId, holder, sandboxId, tokenHash }) =>
			changed(
				`WITH bound AS (
					UPDATE machine_sandboxes SET sandbox_id = $3
					WHERE machine_id = $1 AND lease_holder = $2
					RETURNING machine_id
				)
				UPDATE machines SET token_hash = $4
				FROM bound WHERE machines.id = bound.machine_id`,
				[machineId, holder, sandboxId, tokenHash],
			),
		settleSandbox: ({ machineId, holder, state }) =>
			changed(
				`UPDATE machine_sandboxes
				SET sandbox_id = $3, started_at = $4, attempts = $5, retry_at = $6,
					last_error = $7, last_error_step = $8,
					lease_holder = NULL, lease_until = NULL
				WHERE machine_id = $1 AND lease_holder = $2`,
				[
					machineId,
					holder,
					state.sandboxId,
					state.startedAt,
					state.attempts,
					state.retryAt,
					state.lastError?.code ?? null,
					state.lastError?.step ?? null,
				],
			),
	};
}
