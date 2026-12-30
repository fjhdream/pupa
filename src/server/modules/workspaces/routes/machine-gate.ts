import type { Context } from "hono";
import {
	RunId,
	WorkspaceId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	machineIdempotencyKeyHeader,
	machineRunEpochHeader,
} from "../../../../../packages/contract/src/machine-api.ts";
import { artifactRunHeader } from "../../../../../packages/contract/src/workspaces.ts";
import { fail, type Gate, notFound, type Prepared } from "../../../http.ts";
import { createMachineAuthenticator } from "../../../machine-auth.ts";
import type { MachineRecord } from "../../../store.ts";
import type { WorkspaceRecord } from "../rows.ts";
import type { WorkspacesStore } from "../store.ts";
import type { SyncGuard } from "../sync-guard.ts";
import { WorkspaceSyncAbortedError } from "../workspace-errors.ts";

export type OwnedWorkspaceGate = Gate<[MachineRecord, WorkspaceRecord]>;

export function ownedWorkspaceIn(store: WorkspacesStore): OwnedWorkspaceGate {
	const authenticated = createMachineAuthenticator(store);
	return (handler) =>
		authenticated(async (c, machine) => {
			const workspaceId = WorkspaceId.safeParse(c.req.param("workspaceId"));
			if (!workspaceId.success) return notFound(c);
			const workspace = await store.workspace(workspaceId.data);
			if (
				workspace === undefined ||
				workspace.hostKind !== "machine" ||
				workspace.machineId !== machine.id
			) {
				return notFound(c);
			}
			return handler(c, machine, workspace);
		});
}

// The run that a machine writes for, and the epoch of the lease it had then.
export interface RunFence {
	readonly runId: RunId | null;
	readonly runEpoch?: number;
}

export function readRunFence(c: Context): Prepared<RunFence> {
	const rawRun = c.req.header(artifactRunHeader)?.trim() ?? "";
	if (rawRun === "") return { ok: true, value: { runId: null } };
	const runId = RunId.safeParse(rawRun);
	if (!runId.success) {
		return {
			ok: false,
			response: fail(c, 400, "invalid_request", "Invalid run id header."),
		};
	}
	const rawEpoch = c.req.header(machineRunEpochHeader)?.trim() ?? "";
	if (rawEpoch === "") return { ok: true, value: { runId: runId.data } };
	if (!/^[1-9]\d*$/.test(rawEpoch)) {
		return {
			ok: false,
			response: fail(c, 400, "invalid_request", "Invalid run epoch header."),
		};
	}
	return {
		ok: true,
		value: { runId: runId.data, runEpoch: Number(rawEpoch) },
	};
}

// A machine may write for a run only while it still holds that run.
export function runGuard(
	store: WorkspacesStore,
	machine: MachineRecord,
	workspace: WorkspaceRecord,
	{ runId, runEpoch }: RunFence,
): SyncGuard["assertActive"] {
	if (runId === null) return undefined;
	return async () => {
		const live = await store.durableRun(runId);
		if (
			live === undefined ||
			live.deliveryId !== workspace.deliveryId ||
			live.agentId !== workspace.memberId ||
			live.machineId !== machine.id ||
			live.status === "finished" ||
			live.cancelRequested ||
			(runEpoch !== undefined && live.leaseEpoch !== runEpoch)
		) {
			throw new WorkspaceSyncAbortedError();
		}
	};
}

export function readIdempotencyKey(
	c: Context,
): Prepared<{ idempotencyKey?: string }> {
	const idempotencyKey =
		c.req.header(machineIdempotencyKeyHeader)?.trim() ?? "";
	if (idempotencyKey === "") return { ok: true, value: {} };
	if (idempotencyKey.length > 200) {
		return {
			ok: false,
			response: fail(
				c,
				400,
				"invalid_request",
				"Idempotency key header exceeds 200 characters.",
			),
		};
	}
	return { ok: true, value: { idempotencyKey } };
}
