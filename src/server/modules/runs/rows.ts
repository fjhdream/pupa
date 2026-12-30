import { z } from "zod";
import type { SharedContext } from "../../../../packages/contract/src/context.ts";
import type { RunnerKind } from "../../../../packages/contract/src/events.ts";
import { runnerOrder } from "../../../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
} from "../../../../packages/contract/src/ids.ts";
import {
	MachineJob,
	MachineProgramsReport,
} from "../../../../packages/contract/src/machine-api.ts";
import { Thinking } from "../../../../packages/contract/src/thinking.ts";
import { MachineMount } from "../../../../packages/contract/src/workspaces.ts";
import { deserializeContext } from "../../room-snapshot.ts";
import { parseJson, safeParseJson } from "../../sql-values.ts";

export interface MachineRecord {
	id: MachineId;
	ownerId: UserId;
	name: string;
	createdAt: string;
	sandbox?: true;
	// The server allows every command its agents ask the owner to run.
	autoApprove?: true;
}

export type MachineStateRecord = MachineRecord & {
	lastSeenAt: string | null;
	connectionId: MachineConnectionId | null;
	contractVersion: string | null;
	programs: MachineProgramsReport["programs"] | null;
	mounts: readonly MachineMount[];
	graceUntil: string | null;
	hurry: boolean;
};

export type DurableRunStatus =
	| "queued"
	| "leased"
	| "waiting"
	| "settling"
	| "finished";

export type DurableRunExpiryGuard =
	| { kind: "omitted"; connectionId: MachineConnectionId }
	| { kind: "lease"; at: string }
	| { kind: "grace"; at: string }
	| { kind: "settling"; at: string };

export type RenewDurableRunLeaseInput = {
	runId: RunId;
	epoch: number;
	leaseHolder?: string;
	leaseExpiresAt: string | null;
	status?: DurableRunStatus;
	reranPending?: boolean;
	graceSince?: string | null;
	graceDeadline?: string | null;
	ifLeaseExpiredAt?: string;
	requireConnectionId?: string;
	expectedLeaseHolder?: string;
	expectedStatus?: DurableRunStatus;
	requireUndispatched?: boolean;
	dispatchedAt?: string | null;
	fullRestarts?: number;
	updatedAt: string;
};

export type DurableRunInsert = {
	id: RunId;
	deliveryId: DeliveryId;
	agentId: MemberId;
	triggerMessageId: MessageId;
	queuedSeq?: number;
	hostKind: "server" | "machine";
	machineId: MachineId | null;
	machineName: string | null;
	runner: RunnerKind;
	thinking?: Thinking;
	nextBatch?: number;
	stepCount?: number;
	fullRestarts?: number;
	createdAt: string;
};

export type DurableRunRecord = {
	id: RunId;
	deliveryId: DeliveryId;
	agentId: MemberId;
	triggerMessageId: MessageId;
	queuedSeq: number;
	hostKind: "server" | "machine";
	machineId: MachineId | null;
	machineName: string | null;
	runner: RunnerKind;
	thinking: Thinking | undefined;
	status: DurableRunStatus;
	leaseHolder: string | null;
	leaseEpoch: number;
	leaseExpiresAt: string | null;
	graceSince: string | null;
	graceDeadline: string | null;
	cancelRequested: boolean;
	startedAt: string | null;
	dispatchedAt: string | null;
	reranPending: boolean;
	fullRestarts: number;
	seenContext: SharedContext | undefined;
	job: MachineJob | undefined;
	nextBatch: number;
	stepCount: number;
	createdAt: string;
	updatedAt: string;
};

export const MachineRow = z
	.object({
		id: MachineId,
		owner_id: UserId,
		name: z.string(),
		created_at: z.string(),
		sandbox: z.boolean(),
		auto_approve: z.boolean(),
	})
	.transform(
		(row): MachineRecord => ({
			id: row.id,
			ownerId: row.owner_id,
			name: row.name,
			createdAt: row.created_at,
			...(row.sandbox ? { sandbox: true as const } : {}),
			...(row.auto_approve ? { autoApprove: true as const } : {}),
		}),
	);

export const ProgramsPayload = MachineProgramsReport.shape.programs;

export const MountsPayload = z.array(MachineMount);

export const MachineStateRow = z
	.object({
		id: MachineId,
		owner_id: UserId,
		name: z.string(),
		created_at: z.string(),
		last_seen_at: z.string().nullable(),
		connection_id: z.string().nullable(),
		contract_version: z.string().nullable(),
		programs_json: z.string().nullable(),
		mounts_json: z.string().nullable(),
		grace_until: z.string().nullable(),
		hurry: z.boolean(),
		sandbox: z.boolean(),
		auto_approve: z.boolean(),
	})
	.transform(
		(row): MachineStateRecord => ({
			id: row.id,
			ownerId: row.owner_id,
			name: row.name,
			createdAt: row.created_at,
			lastSeenAt: row.last_seen_at,
			connectionId:
				row.connection_id === null
					? null
					: (MachineConnectionId.safeParse(row.connection_id).data ?? null),
			contractVersion: row.contract_version,
			programs:
				row.programs_json === null
					? null
					: (ProgramsPayload.safeParse(parseJson(row.programs_json)).data ??
						null),
			mounts:
				row.mounts_json === null
					? []
					: (MountsPayload.safeParse(safeParseJson(row.mounts_json)).data ??
						[]),
			graceUntil: row.grace_until,
			hurry: row.hurry,
			...(row.sandbox ? { sandbox: true as const } : {}),
			...(row.auto_approve ? { autoApprove: true as const } : {}),
		}),
	);

export const DurableRunRow = z
	.object({
		id: RunId,
		delivery_id: DeliveryId,
		agent_id: MemberId,
		trigger_message_id: MessageId,
		queued_seq: z.number(),
		host_kind: z.enum(["server", "machine"]),
		machine_id: z.string().nullable(),
		machine_name: z.string().nullable(),
		runner: z.enum(runnerOrder),
		thinking_json: z.string().nullable(),
		status: z.enum(["queued", "leased", "waiting", "settling", "finished"]),
		lease_holder: z.string().nullable(),
		lease_epoch: z.number(),
		lease_expires_at: z.string().nullable(),
		grace_since: z.string().nullable(),
		grace_deadline: z.string().nullable(),
		cancel_requested: z.boolean(),
		started_at: z.string().nullable(),
		dispatched_at: z.string().nullable(),
		reran_pending: z.boolean(),
		full_restarts: z.number().int().nonnegative(),
		seen_context_json: z.string().nullable(),
		job_json: z.string().nullable(),
		next_batch: z.number(),
		step_count: z.number(),
		created_at: z.string(),
		updated_at: z.string(),
	})
	.transform(
		(row): DurableRunRecord => ({
			id: row.id,
			deliveryId: row.delivery_id,
			agentId: row.agent_id,
			triggerMessageId: row.trigger_message_id,
			queuedSeq: row.queued_seq,
			hostKind: row.host_kind,
			machineId:
				row.machine_id === null ? null : MachineId.parse(row.machine_id),
			machineName: row.machine_name,
			runner: row.runner,
			thinking:
				row.thinking_json === null
					? undefined
					: Thinking.parse(parseJson(row.thinking_json)),
			status: row.status,
			leaseHolder: row.lease_holder,
			leaseEpoch: row.lease_epoch,
			leaseExpiresAt: row.lease_expires_at,
			graceSince: row.grace_since,
			graceDeadline: row.grace_deadline,
			cancelRequested: row.cancel_requested,
			startedAt: row.started_at,
			dispatchedAt: row.dispatched_at,
			reranPending: row.reran_pending,
			fullRestarts: row.full_restarts,
			seenContext:
				row.seen_context_json === null
					? undefined
					: deserializeContext(row.seen_context_json),
			job:
				row.job_json === null
					? undefined
					: MachineJob.parse(parseJson(row.job_json)),
			nextBatch: row.next_batch,
			stepCount: row.step_count,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		}),
	);

export const machineColumns =
	"id, owner_id, name, created_at, sandbox, auto_approve";

export const machineStateColumns =
	"id, owner_id, name, created_at, sandbox, auto_approve, last_seen_at, connection_id, contract_version, programs_json, mounts_json, grace_until, hurry";

export const durableRunColumns =
	"id, delivery_id, agent_id, trigger_message_id, queued_seq, host_kind, machine_id, machine_name, runner, thinking_json, status, lease_holder, lease_epoch, lease_expires_at, grace_since, grace_deadline, cancel_requested, started_at, dispatched_at, reran_pending, full_restarts, seen_context_json, job_json, next_batch, step_count, created_at, updated_at";
