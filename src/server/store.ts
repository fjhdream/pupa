import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SharedContext } from "../../packages/contract/src/context.ts";
import {
	AgentConfig,
	EventEnvelope,
	Handle,
	type HumanMember,
	type Member,
	Role,
	type RunnerKind,
	runnerOrder,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	ArtifactId,
	type ClientMessageId,
	DeliveryId,
	ImageId,
	MachineConnectionId,
	MachineId,
	MemberId,
	MessageId,
	OrgId,
	RunId,
	UserId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import {
	ImageMediaType,
	imagesOf,
	MessageImage,
} from "../../packages/contract/src/images.ts";
import {
	MachineJob,
	MachineProgramsReport,
} from "../../packages/contract/src/machine-api.ts";
import {
	Capability,
	newOrgCapabilities,
	OrgRole,
	type Standing,
} from "../../packages/contract/src/orgs.ts";
import type { RoomState } from "../../packages/contract/src/room.ts";
import { Thinking } from "../../packages/contract/src/thinking.ts";
import {
	Delivery,
	DisplayName,
	Email,
	type User,
} from "../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	MachineMount,
	MountName,
	Sha256,
	SyncDirection,
	SyncMode,
	type WorkspaceBacking,
	WorkspaceFileEntry,
} from "../../packages/contract/src/workspaces.ts";
import {
	deserializeContext,
	deserializeRoomState,
	serializeContext,
	serializeRoomState,
} from "./room-snapshot.ts";
import { readStoredEvent } from "./stored-event.ts";

export type Account = { user: User; passwordHash: string };

export type Invite = {
	tokenHash: string;
	deliveryId: DeliveryId;
	deliveryTitle: string;
	email: Email;
	inviterName: string;
	createdAt: string;
	expiresAt: string;
	acceptedAt: string | null;
};

export const DeliveryRecord = Delivery.extend({
	orgId: OrgId,
});
export type DeliveryRecord = z.infer<typeof DeliveryRecord>;

export const defaultOrgId = OrgId.parse("org_0000000000000000");

export type OrgRecord = { id: OrgId; name: string; createdAt: string };

export type OrgStanding = {
	id: OrgId;
	name: string;
	role: OrgRole | null;
	capabilities: Capability[];
};

export type OrgMembership = OrgStanding & { role: OrgRole };

export type OrgMemberRecord = {
	id: UserId;
	displayName: string;
	email: Email;
	role: OrgRole;
};

export type OrgInvite = {
	tokenHash: string;
	orgId: OrgId;
	orgName: string;
	email: Email;
	role: OrgRole;
	createdBy: UserId;
	inviterName: string;
	createdAt: string;
	expiresAt: string;
	acceptedAt: string | null;
};

export type StoredRule = {
	readonly by: readonly Exclude<Standing, "self-serve">[];
	readonly rolesNeed?: Capability;
};

export type MachineRecord = {
	id: MachineId;
	ownerId: UserId;
	name: string;
	createdAt: string;
};

export type MachineStateRecord = MachineRecord & {
	lastSeenAt: string | null;
	connectionId: MachineConnectionId | null;
	contractVersion: string | null;
	programs: MachineProgramsReport["programs"] | null;
	mounts: readonly MachineMount[];
	graceUntil: string | null;
	intentionalStop: boolean;
	hurry: boolean;
};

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

export type WorkspaceSyncRecord = {
	id: WorkspaceSyncId;
	workspaceId: WorkspaceId;
	deliveryId: DeliveryId;
	machineId: MachineId | null;
	direction: SyncDirection;
	status: "pending" | "running" | "completed" | "failed";
	claimOwner: string | null;
	claimEpoch: number;
	errorText: string | null;
	requestedBy: MemberId | null;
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

export type ImageClaimStatus = "pending" | "staged" | "committed";

export type ImageClaimRecord = {
	id: ImageId;
	deliveryId: DeliveryId;
	uploaderId: MemberId;
	name: string;
	mediaType: ImageMediaType;
	bytes: number;
	objectKey: string;
	status: ImageClaimStatus;
	createdAt: string;
	expiresAt: string | null;
	messageId: MessageId | null;
};

export type ImageClaimInsert = {
	id: ImageId;
	deliveryId: DeliveryId;
	uploaderId: MemberId;
	name: string;
	mediaType: ImageMediaType;
	bytes: number;
	objectKey: string;
	status: ImageClaimStatus;
	createdAt: string;
	expiresAt: string | null;
};

export type RoomLease = {
	holderId: string;
	epoch: number;
	expiresAt: string;
};

export type OutboxTopic = "room.events" | "run.queued";

export type OutboxInsert = {
	id?: string;
	topic: OutboxTopic;
	deliveryId: DeliveryId;
	runId?: RunId;
	agentId?: MemberId;
	eventSeq?: number;
	payload: unknown;
	createdAt: string;
};

export type OutboxRecord = {
	id: string;
	topic: OutboxTopic;
	deliveryId: DeliveryId;
	runId: RunId | null;
	agentId: MemberId | null;
	eventSeq: number | null;
	payload: unknown;
	createdAt: string;
};

export type DurableRunStatus =
	| "queued"
	| "leased"
	| "waiting"
	| "settling"
	| "finished";

export type DurableRunExpiryGuard =
	| { kind: "lease"; at: string }
	| { kind: "grace"; at: string }
	| { kind: "settling"; at: string };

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
	seenContext: SharedContext | undefined;
	job: MachineJob | undefined;
	nextBatch: number;
	stepCount: number;
	createdAt: string;
	updatedAt: string;
};

const SqlBoolean = z
	.union([z.boolean(), z.literal(0), z.literal(1)])
	.transform(Boolean);

const parseJson = (text: string): unknown => JSON.parse(text);

const safeParseJson = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const newOutboxId = () => `obx_${randomBytes(12).toString("hex")}`;

const UserRow = z
	.object({
		id: UserId,
		email: Email,
		display_name: DisplayName,
		password_hash: z.string(),
		is_admin: SqlBoolean,
	})
	.transform(
		(row): Account => ({
			user: {
				id: row.id,
				email: row.email,
				displayName: row.display_name,
				isAdmin: row.is_admin,
			},
			passwordHash: row.password_hash,
		}),
	);

const DeliveryRow = z
	.object({
		id: z.string(),
		title: z.string(),
		brief: z.string(),
		owner_id: z.string(),
		created_at: z.string(),
		org_id: z.string(),
	})
	.transform((row) =>
		DeliveryRecord.parse({
			id: row.id,
			title: row.title,
			brief: row.brief,
			ownerId: row.owner_id,
			createdAt: row.created_at,
			orgId: row.org_id,
		}),
	);

const OrgRow = z.object({
	id: OrgId,
	name: z.string(),
	role: OrgRole,
	capability: z.string().nullable(),
});

const StandingRow = OrgRow.extend({ role: OrgRole.nullable() });

const orgsFrom = <Row extends { id: OrgId; capability: string | null }>(
	rows: readonly Row[],
) => {
	const orgs = new Map<
		OrgId,
		Omit<Row, "capability"> & { capabilities: Capability[] }
	>();
	for (const row of rows) {
		const { capability, ...org } = row;
		const gathered = orgs.get(row.id) ?? { ...org, capabilities: [] };
		orgs.set(row.id, gathered);
		const known = Capability.safeParse(capability);
		if (known.success) gathered.capabilities.push(known.data);
	}
	return [...orgs.values()];
};

const knownCapabilities = (rows: readonly unknown[]) =>
	rows.flatMap((row) => {
		const known = z.object({ capability: Capability }).safeParse(row);
		return known.success ? [known.data.capability] : [];
	});

const OrgMemberRow = z
	.object({
		id: UserId,
		display_name: DisplayName,
		email: Email,
		role: OrgRole,
	})
	.transform(
		(row): OrgMemberRecord => ({
			id: row.id,
			displayName: row.display_name,
			email: row.email,
			role: row.role,
		}),
	);

const OrgInviteRow = z
	.object({
		token_hash: z.string(),
		org_id: OrgId,
		org_name: z.string(),
		email: Email,
		role: OrgRole,
		created_by: UserId,
		inviter_name: z.string(),
		created_at: z.string(),
		expires_at: z.string(),
		accepted_at: z.string().nullable(),
	})
	.transform(
		(row): OrgInvite => ({
			tokenHash: row.token_hash,
			orgId: row.org_id,
			orgName: row.org_name,
			email: row.email,
			role: row.role,
			createdBy: row.created_by,
			inviterName: row.inviter_name,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			acceptedAt: row.accepted_at,
		}),
	);

const InviteRow = z
	.object({
		token_hash: z.string(),
		delivery_id: DeliveryId,
		delivery_title: z.string(),
		email: Email,
		inviter_name: z.string(),
		created_at: z.string(),
		expires_at: z.string(),
		accepted_at: z.string().nullable(),
	})
	.transform(
		(row): Invite => ({
			tokenHash: row.token_hash,
			deliveryId: row.delivery_id,
			deliveryTitle: row.delivery_title,
			email: row.email,
			inviterName: row.inviter_name,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			acceptedAt: row.accepted_at,
		}),
	);

const MachineRow = z
	.object({
		id: MachineId,
		owner_id: UserId,
		name: z.string(),
		created_at: z.string(),
	})
	.transform(
		(row): MachineRecord => ({
			id: row.id,
			ownerId: row.owner_id,
			name: row.name,
			createdAt: row.created_at,
		}),
	);

const ProgramsPayload = MachineProgramsReport.shape.programs;
const MountsPayload = z.array(MachineMount);
const WorkspaceManifestFiles = z.array(WorkspaceFileEntry);
const WorkspaceSyncStatus = z.enum([
	"pending",
	"running",
	"completed",
	"failed",
]);

const MachineStateRow = z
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
		intentional_stop: SqlBoolean,
		hurry: SqlBoolean,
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
			intentionalStop: row.intentional_stop,
			hurry: row.hurry,
		}),
	);

const WorkspaceRow = z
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

const WorkspaceSyncRow = z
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

const RoomArtifactRow = z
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

const RoomMemberRow = z
	.object({
		member_id: MemberId,
		kind: z.enum(["human", "agent"]),
		user_id: z.string().nullable(),
		handle: Handle,
		display_name: z.string(),
		role: z.string().nullable(),
		agent_json: z.string().nullable(),
	})
	.transform((row): Member => {
		if (row.kind === "human") {
			return {
				id: row.member_id,
				kind: "human",
				userId: UserId.parse(row.user_id),
				handle: row.handle,
				displayName: row.display_name,
				role: Role.parse(row.role),
			};
		}
		return {
			id: row.member_id,
			kind: "agent",
			handle: row.handle,
			displayName: row.display_name,
			agent: AgentConfig.parse(parseJson(row.agent_json ?? "null")),
		};
	});

const ImageClaimRow = z
	.object({
		id: ImageId,
		delivery_id: DeliveryId,
		uploader_id: MemberId,
		name: z.string(),
		media_type: ImageMediaType,
		bytes: z.number(),
		object_key: z.string(),
		status: z.enum(["pending", "staged", "committed"]),
		created_at: z.string(),
		expires_at: z.string().nullable(),
		message_id: z.string().nullable(),
	})
	.transform(
		(row): ImageClaimRecord => ({
			id: row.id,
			deliveryId: row.delivery_id,
			uploaderId: row.uploader_id,
			name: row.name,
			mediaType: row.media_type,
			bytes: row.bytes,
			objectKey: row.object_key,
			status: row.status,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			messageId:
				row.message_id === null ? null : MessageId.parse(row.message_id),
		}),
	);

const LeaseRow = z
	.object({
		holder_id: z.string(),
		epoch: z.number(),
		expires_at: z.string(),
	})
	.transform(
		(row): RoomLease => ({
			holderId: row.holder_id,
			epoch: row.epoch,
			expiresAt: row.expires_at,
		}),
	);

const SnapshotRow = z
	.object({
		seq: z.number(),
		state_json: z.string(),
	})
	.transform((row) => ({
		seq: row.seq,
		state: deserializeRoomState(row.state_json),
	}));

const OutboxRow = z
	.object({
		id: z.string(),
		topic: z.enum(["room.events", "run.queued"]),
		delivery_id: DeliveryId,
		run_id: z.string().nullable().optional(),
		agent_id: z.string().nullable().optional(),
		event_seq: z.number().nullable().optional(),
		payload: z.string(),
		created_at: z.string(),
	})
	.transform(
		(row): OutboxRecord => ({
			id: row.id,
			topic: row.topic,
			deliveryId: row.delivery_id,
			runId:
				row.run_id === null || row.run_id === undefined
					? null
					: (RunId.safeParse(row.run_id).data ?? null),
			agentId:
				row.agent_id === null || row.agent_id === undefined
					? null
					: (MemberId.safeParse(row.agent_id).data ?? null),
			eventSeq: row.event_seq ?? null,
			payload: parseJson(row.payload),
			createdAt: row.created_at,
		}),
	);

const DurableRunRow = z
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
		cancel_requested: SqlBoolean,
		started_at: z.string().nullable(),
		dispatched_at: z.string().nullable(),
		reran_pending: SqlBoolean,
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

const EventRow = z
	.object({
		delivery_id: z.string(),
		seq: z.number(),
		at: z.string(),
		payload: z.string(),
	})
	.transform(
		(row): TimelineEvent => ({
			...EventEnvelope.parse({
				deliveryId: row.delivery_id,
				seq: row.seq,
				at: row.at,
			}),
			...readStoredEvent(parseJson(row.payload)),
		}),
	);

const TokenHashRow = z.object({ token_hash: z.string() });
const CountRow = z.object({ count: z.number() });
const IdRow = z.object({ id: z.string() });

export class DatabaseInUseError extends Error {
	override name = "DatabaseInUseError";
	readonly database: string;

	constructor(database: string) {
		super(`Another process holds the database ${database}.`);
		this.database = database;
	}
}

export class StaleRoomLeaseError extends Error {
	override name = "StaleRoomLeaseError";
	readonly deliveryId: DeliveryId;
	readonly expectedEpoch: number;

	constructor(deliveryId: DeliveryId, expectedEpoch: number) {
		super(
			`The room lease for ${deliveryId} at epoch ${expectedEpoch} is no longer current.`,
		);
		this.deliveryId = deliveryId;
		this.expectedEpoch = expectedEpoch;
	}
}

type Session = {
	tokenHash: string;
	userId: UserId;
	createdAt: string;
	expiresAt: string;
};

export type ClientMessageKey = {
	deliveryId: DeliveryId;
	authorId: MemberId;
	clientMessageId: ClientMessageId;
};

type InviteInsert = {
	tokenHash: string;
	deliveryId: DeliveryId;
	email: Email;
	createdBy: UserId;
	createdAt: string;
	expiresAt: string;
};

type OrgInviteInsert = {
	tokenHash: string;
	orgId: OrgId;
	email: Email;
	role: OrgRole;
	createdBy: UserId;
	createdAt: string;
	expiresAt: string;
};

export type Lane = DeliveryId | "accounts" | "outbox" | "runs" | "machines";

export type Store = {
	transaction<T>(lane: Lane, work: () => Promise<T>): Promise<T>;
	backfillReadModels(): Promise<void>;
	ensureSetupCode(code: string, createdAt: string): Promise<string>;
	registerSetupCode(
		nodeId: string,
		code: string,
		createdAt: string,
	): Promise<void>;
	unregisterSetupCode(nodeId: string): Promise<void>;
	activeSetupCodes(nowIso?: string, ttlMs?: number): Promise<string[]>;
	clearSetupCode(): Promise<void>;
	hasUsers(): Promise<boolean>;
	createInitialAdmin(account: Account, createdAt: string): Promise<boolean>;
	insertUser(account: Account, createdAt: string): Promise<void>;
	insertUserIfAbsent(
		account: Account,
		createdAt: string,
		membership?: { orgId: OrgId; role: OrgRole },
	): Promise<boolean>;
	accountByEmail(email: Email): Promise<Account | undefined>;
	accountById(id: UserId): Promise<Account | undefined>;
	users(): Promise<User[]>;
	setPasswordHash(id: UserId, passwordHash: string): Promise<void>;
	replacePasswordHash(
		id: UserId,
		verified: string,
		next: string,
	): Promise<boolean>;
	insertSession(session: Session): Promise<void>;
	userBySession(tokenHash: string, now: string): Promise<User | undefined>;
	deleteSession(tokenHash: string): Promise<void>;
	deleteSessionsOf(userId: UserId, keep: string | null): Promise<string[]>;
	insertDelivery(delivery: DeliveryRecord): Promise<void>;
	delivery(id: DeliveryId): Promise<DeliveryRecord | undefined>;
	deliveries(): Promise<DeliveryRecord[]>;
	deliveriesForUser(userId: UserId): Promise<DeliveryRecord[]>;
	deliveriesInOrgFor(orgId: OrgId, userId: UserId): Promise<DeliveryRecord[]>;
	deliveriesInOrg(orgId: OrgId): Promise<DeliveryRecord[]>;
	deliveriesWithUnfinishedRuns(): Promise<DeliveryId[]>;
	roomSeat(
		deliveryId: DeliveryId,
		userId: UserId,
	): Promise<
		| { delivery: DeliveryRecord; member: HumanMember }
		| "not_member"
		| "not_found"
	>;
	roomMembers(deliveryId: DeliveryId): Promise<Member[]>;
	hasImageRef(deliveryId: DeliveryId, imageId: ImageId): Promise<boolean>;
	insertImageClaim(claim: ImageClaimInsert): Promise<void>;
	claimPendingImageCompletion(
		deliveryId: DeliveryId,
		imageId: ImageId,
		expectedObjectKey: string,
		completingObjectKey: string,
		nowMs?: number,
	): Promise<boolean>;
	releasePendingImageCompletion(
		deliveryId: DeliveryId,
		imageId: ImageId,
		completingObjectKey: string,
		restoredObjectKey: string,
	): Promise<boolean>;
	deletePendingImageClaim(
		deliveryId: DeliveryId,
		imageId: ImageId,
	): Promise<boolean>;
	markImageClaimStaged(
		deliveryId: DeliveryId,
		imageId: ImageId,
		objectKey?: string,
		expectedPendingKey?: string,
	): Promise<ImageClaimRecord | undefined>;
	imageClaim(
		deliveryId: DeliveryId,
		imageId: ImageId,
	): Promise<ImageClaimRecord | undefined>;
	bindImageClaimToMessage(input: {
		deliveryId: DeliveryId;
		imageId: ImageId;
		messageId: MessageId;
		nowIso: string;
	}): Promise<ImageClaimRecord | undefined>;
	deleteUnboundImageClaim(
		deliveryId: DeliveryId,
		imageId: ImageId,
	): Promise<
		| { kind: "deleted"; objectKey: string }
		| { kind: "bound" }
		| { kind: "missing" }
	>;
	expiredImageClaims(
		nowIso: string,
		limit: number,
	): Promise<ImageClaimRecord[]>;
	unpromotedCommittedImageClaims(limit: number): Promise<ImageClaimRecord[]>;
	updateImageClaimObjectKey(
		deliveryId: DeliveryId,
		imageId: ImageId,
		objectKey: string,
	): Promise<boolean>;
	deleteExpiredImageClaim(
		deliveryId: DeliveryId,
		imageId: ImageId,
		nowIso: string,
	): Promise<string | undefined>;
	jobImageAccess(
		runId: RunId,
		imageId: ImageId,
		machineId: MachineId,
	): Promise<
		| {
				deliveryId: DeliveryId;
				image: MessageImage;
				objectKey: string | undefined;
		  }
		| undefined
	>;
	acquireRoomLease(
		deliveryId: DeliveryId,
		holderId: string,
		nowIso: string,
		expiresAtIso: string,
	): Promise<RoomLease | undefined>;
	renewRoomLease(
		deliveryId: DeliveryId,
		holderId: string,
		epoch: number,
		expiresAtIso: string,
	): Promise<boolean>;
	parkRoomLease(
		deliveryId: DeliveryId,
		holderId: string,
		epoch: number,
	): Promise<void>;
	releaseRoomLease(
		deliveryId: DeliveryId,
		holderId: string,
		epoch: number,
	): Promise<void>;
	roomLease(deliveryId: DeliveryId): Promise<RoomLease | undefined>;
	roomSnapshot(
		deliveryId: DeliveryId,
	): Promise<{ seq: number; state: RoomState } | undefined>;
	saveRoomSnapshot(
		deliveryId: DeliveryId,
		seq: number,
		state: RoomState,
		updatedAt: string,
	): Promise<void>;
	appendRoomEvents(input: {
		deliveryId: DeliveryId;
		holderId: string;
		epoch: number;
		events: readonly TimelineEvent[];
		outboxItems?: readonly OutboxInsert[];
		snapshot?: { seq: number; state: RoomState; updatedAt: string };
	}): Promise<void>;
	insertEvents(events: readonly TimelineEvent[]): Promise<void>;
	eventsAfter(deliveryId: DeliveryId, seq: number): Promise<TimelineEvent[]>;
	claimOutbox(
		holderId: string,
		nowIso: string,
		claimUntilIso: string,
		limit: number,
	): Promise<OutboxRecord[]>;
	pendingOutboxRunIds(): Promise<RunId[]>;
	completeOutbox(id: string, processedAtIso: string): Promise<void>;
	insertDurableRun(run: DurableRunInsert): Promise<boolean>;
	tombstoneDurableRunCancel(
		run: DurableRunInsert,
		updatedAt: string,
	): Promise<void>;
	durableRun(runId: RunId): Promise<DurableRunRecord | undefined>;
	durableRunsOfMachine(machineId: MachineId): Promise<DurableRunRecord[]>;
	unfinishedDurableRuns(): Promise<DurableRunRecord[]>;
	claimServerRun(
		workerId: string,
		nowIso: string,
		leaseExpiresAtIso: string,
	): Promise<DurableRunRecord | undefined>;
	peekClaimableMachineRuns(input: {
		machineId: MachineId;
		readyRunners: readonly RunnerKind[];
		limit: number;
		nowIso: string;
	}): Promise<DurableRunRecord[]>;
	claimMachineRuns(input: {
		machineId: MachineId;
		connectionId: string;
		readyRunners: readonly RunnerKind[];
		limit: number;
		onlyRunId?: RunId;
		nowIso: string;
		leaseExpiresAtIso: string;
	}): Promise<DurableRunRecord[]>;
	updateDurableRunStart(input: {
		runId: RunId;
		epoch: number;
		connectionId?: string;
		startedAt: string;
		seenContext: SharedContext;
		overwriteSeenContext?: boolean;
		preserveGrace?: boolean;
		job?: MachineJob;
		updatedAt: string;
	}): Promise<boolean>;
	markMachineRunsDispatched(input: {
		runs: readonly { runId: RunId; epoch: number }[];
		connectionId: string;
		dispatchedAt: string;
		leaseExpiresAt: string;
	}): Promise<Set<RunId>>;
	renewDurableRunLease(input: {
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
		requireUndispatched?: boolean;
		updatedAt: string;
	}): Promise<DurableRunRecord | undefined>;
	releaseDroppedMachineRun(input: {
		runId: RunId;
		epoch: number;
		connectionId: string;
		updatedAt: string;
	}): Promise<boolean>;
	requestDurableRunCancel(
		runId: RunId,
		updatedAt: string,
	): Promise<DurableRunRecord | undefined>;
	recordDurableRunSteps(input: {
		runId: RunId;
		epoch?: number;
		batch?: number;
		count: number;
		maxSteps: number;
		updatedAt: string;
	}): Promise<
		| { kind: "ok"; acceptCount: number; addCutNote: boolean }
		| { kind: "duplicate_batch" }
		| { kind: "fenced" }
	>;
	settleDurableRun(input: {
		runId: RunId;
		epoch?: number;
		ifExpired?: DurableRunExpiryGuard;
		requireUncancelled?: boolean;
		requireNotReranPending?: boolean;
		updatedAt: string;
	}): Promise<DurableRunRecord | "fenced">;
	expiredLeasedRuns(nowIso: string, limit: number): Promise<DurableRunRecord[]>;
	expiredWaitingRuns(
		nowIso: string,
		limit: number,
	): Promise<DurableRunRecord[]>;
	messageByClientId(key: ClientMessageKey): Promise<MessageId | undefined>;
	claimClientMessageId(
		key: ClientMessageKey,
		messageId: MessageId,
	): Promise<MessageId>;
	insertInvite(invite: InviteInsert): Promise<void>;
	invite(tokenHash: string): Promise<Invite | undefined>;
	inviterOf(tokenHash: string): Promise<Account | undefined>;
	acceptInvite(tokenHash: string, at: string): Promise<boolean>;
	closeInvitesNotAllowedBy(
		deliveryId: DeliveryId,
		rule: StoredRule,
		at: string,
	): Promise<void>;
	orgsOf(userId: UserId): Promise<OrgMembership[]>;
	orgStanding(orgId: OrgId, userId: UserId): Promise<OrgStanding | undefined>;
	createOrg(org: OrgRecord, ownerId: UserId): Promise<void>;
	addOrgMember(
		orgId: OrgId,
		userId: UserId,
		role: OrgRole,
		at: string,
	): Promise<boolean>;
	orgMembers(orgId: OrgId): Promise<OrgMemberRecord[]>;
	setOrgCapability(
		orgId: OrgId,
		capability: Capability,
		granted: boolean,
		at: string,
	): Promise<Capability[]>;
	insertOrgInvite(invite: OrgInviteInsert): Promise<void>;
	orgInvite(tokenHash: string): Promise<OrgInvite | undefined>;
	acceptOrgInvite(tokenHash: string, at: string): Promise<boolean>;
	insertMachine(machine: MachineRecord, tokenHash: string): Promise<void>;
	touchMachine(id: MachineId, at: string): Promise<void>;
	machineLastSeen(): Promise<ReadonlyMap<MachineId, string>>;
	machinesOf(ownerId: UserId): Promise<MachineRecord[]>;
	machineStatesOf(ownerId: UserId): Promise<MachineStateRecord[]>;
	machine(id: MachineId): Promise<MachineRecord | undefined>;
	machineState(id: MachineId): Promise<MachineStateRecord | undefined>;
	machineByToken(tokenHash: string): Promise<MachineRecord | undefined>;
	revokeMachine(id: MachineId, ownerId: UserId, at: string): Promise<boolean>;
	connectMachineSession(input: {
		id: MachineId;
		connectionId: MachineConnectionId;
		contractVersion: string;
		at: string;
	}): Promise<{ previousConnectionId: MachineConnectionId | null }>;
	disconnectMachineSession(input: {
		id: MachineId;
		connectionId: MachineConnectionId;
		at: string;
		graceMs: number;
		anchorAtDisconnect?: boolean;
	}): Promise<{ intentional: boolean; graceUntil: string | null } | undefined>;
	recordMachinePrograms(input: {
		id: MachineId;
		connectionId: MachineConnectionId;
		programs: MachineProgramsReport["programs"];
		at: string;
	}): Promise<boolean>;
	heartbeatMachine(input: {
		id: MachineId;
		connectionId: MachineConnectionId;
		register?: boolean;
		contractVersion?: string;
		programs?: MachineProgramsReport["programs"];
		mounts?: readonly MachineMount[];
		at: string;
	}): Promise<{
		replaced: boolean;
		expired?: boolean;
		previousConnectionId: MachineConnectionId | null;
		hurry: boolean;
	} | null>;
	requestMachineReconnect(id: MachineId): Promise<void>;
	takeMachineReconnect(id: MachineId): Promise<boolean>;
	markMachineStopped(id: MachineId): Promise<MachineConnectionId | null>;
	noteMachineGrace(
		id: MachineId,
		graceUntil: string,
		nowIso: string,
	): Promise<void>;
	clearMachineGrace(id: MachineId, connectionId?: string): Promise<void>;
	insertWorkspace(
		record: Omit<
			WorkspaceRecord,
			"remoteRevision" | "manifest" | "lastSyncedAt"
		> & {
			remoteRevision?: number;
			manifest?: readonly WorkspaceFileEntry[];
			lastSyncedAt?: string | null;
		},
	): Promise<WorkspaceRecord>;
	workspace(id: WorkspaceId): Promise<WorkspaceRecord | undefined>;
	workspaceByMember(
		deliveryId: DeliveryId,
		memberId: MemberId,
	): Promise<WorkspaceRecord | undefined>;
	workspacesOfDelivery(deliveryId: DeliveryId): Promise<WorkspaceRecord[]>;
	updateWorkspacePolicy(input: {
		id: WorkspaceId;
		syncMode: SyncMode;
		updatedAt: string;
	}): Promise<WorkspaceRecord | undefined>;
	commitWorkspaceManifest(input: {
		id: WorkspaceId;
		expectedRevision: number;
		files: readonly WorkspaceFileEntry[];
		syncedAt: string;
	}): Promise<
		| { ok: true; workspace: WorkspaceRecord }
		| { ok: false; kind: "not-found" | "conflict"; currentRevision?: number }
	>;
	enqueueWorkspaceSync(input: {
		id: WorkspaceSyncId;
		workspaceId: WorkspaceId;
		deliveryId: DeliveryId;
		machineId: MachineId | null;
		direction: SyncDirection;
		requestedBy: MemberId | null;
		createdAt: string;
	}): Promise<WorkspaceSyncRecord>;
	claimPendingWorkspaceSyncs(
		machineId: MachineId,
		updatedAt: string,
		staleBeforeIso?: string,
	): Promise<WorkspaceSyncRecord[]>;
	releaseWorkspaceSyncs(
		machineId: MachineId,
		syncIds: readonly WorkspaceSyncId[],
		updatedAt: string,
	): Promise<number>;
	requeueRunningWorkspaceSyncs(
		machineId: MachineId,
		updatedAt: string,
	): Promise<number>;
	workspaceSync(
		syncId: WorkspaceSyncId,
	): Promise<WorkspaceSyncRecord | undefined>;
	enqueueOrClaimServerWorkspaceSync(input: {
		id: WorkspaceSyncId;
		workspaceId: WorkspaceId;
		deliveryId: DeliveryId;
		direction: SyncDirection;
		requestedBy: MemberId | null;
		claimOwner: string;
		createdAt: string;
		claimImmediately: boolean;
	}): Promise<
		| { kind: "not_found" }
		| { kind: "claimed"; sync: WorkspaceSyncRecord }
		| { kind: "queued"; sync: WorkspaceSyncRecord }
	>;
	claimPendingServerWorkspaceSyncs(
		owner: string,
		updatedAt: string,
		staleBeforeIso?: string,
		excludeWorkspaceIds?: readonly WorkspaceId[],
	): Promise<WorkspaceSyncRecord[]>;
	renewServerWorkspaceSync(input: {
		syncId: WorkspaceSyncId;
		claimOwner: string;
		claimEpoch: number;
		updatedAt: string;
	}): Promise<WorkspaceSyncRecord | undefined>;
	releaseServerWorkspaceSync(input: {
		syncId: WorkspaceSyncId;
		claimOwner: string;
		claimEpoch: number;
		updatedAt: string;
	}): Promise<WorkspaceSyncRecord | undefined>;
	completeServerWorkspaceSync(input: {
		syncId: WorkspaceSyncId;
		claimOwner: string;
		claimEpoch: number;
		ok: boolean;
		error?: string;
		updatedAt: string;
	}): Promise<WorkspaceSyncRecord | undefined>;
	completeWorkspaceSync(input: {
		syncId: WorkspaceSyncId;
		machineId: MachineId;
		ok: boolean;
		error?: string;
		updatedAt: string;
	}): Promise<WorkspaceSyncRecord | undefined>;
	insertRoomArtifact(input: {
		id: ArtifactId;
		deliveryId: DeliveryId;
		lineageKey: ArtifactName;
		name: ArtifactName;
		mediaType: string;
		bytes: number;
		sha256: Sha256;
		objectKey: string;
		createdBy: MemberId;
		runId: RunId | null;
		workspaceId: WorkspaceId | null;
		summary?: string;
		createdAt: string;
	}): Promise<RoomArtifactRowRecord>;
	roomArtifact(
		deliveryId: DeliveryId,
		artifactId: ArtifactId,
	): Promise<RoomArtifactRowRecord | undefined>;
	latestRoomArtifacts(deliveryId: DeliveryId): Promise<RoomArtifactRowRecord[]>;
	close(): Promise<void>;
};

const userColumns =
	"users.id, users.email, users.display_name, users.password_hash, users.is_admin";

const deliveryColumns =
	"d.id, d.title, d.brief, d.owner_id, d.created_at, d.org_id";

const machineStateColumns =
	"id, owner_id, name, created_at, last_seen_at, connection_id, contract_version, programs_json, mounts_json, grace_until, intentional_stop, hurry";

const workspaceColumns =
	"id, delivery_id, member_id, host_kind, machine_id, backing_kind, mount_name, sync_mode, remote_revision, manifest_json, last_synced_at, created_at, updated_at";

const workspaceSyncColumns =
	"id, workspace_id, delivery_id, machine_id, direction, status, claim_owner, claim_epoch, error_text, requested_by, created_at, updated_at";

const roomArtifactColumns =
	"id, delivery_id, lineage_key, name, version, parent_artifact_id, media_type, bytes, sha256, object_key, created_by, run_id, workspace_id, summary, created_at";

const durableRunColumns =
	"id, delivery_id, agent_id, trigger_message_id, queued_seq, host_kind, machine_id, machine_name, runner, thinking_json, status, lease_holder, lease_epoch, lease_expires_at, grace_since, grace_deadline, cancel_requested, started_at, dispatched_at, reran_pending, seen_context_json, job_json, next_batch, step_count, created_at, updated_at";

const completingLeaseExpired = (
	objectKey: string,
	deliveryId: DeliveryId,
	imageId: ImageId,
	nowMs: number,
): boolean => {
	const prefix = `staging/${deliveryId}/completing_`;
	if (!objectKey.startsWith(prefix)) return false;
	const rest = objectKey.slice(prefix.length);
	if (rest === imageId) return true;
	const sepIdx = rest.indexOf("_");
	if (sepIdx <= 0) return false;
	const untilMs = Number(rest.slice(0, sepIdx));
	const suffixId = rest.slice(sepIdx + 1);
	return suffixId === imageId && Number.isFinite(untilMs) && untilMs <= nowMs;
};

const OutboxRunMetadata = z.object({
	run: z.object({
		id: RunId,
		agentId: MemberId,
	}),
	queuedSeq: z.number().int().nonnegative().optional(),
});

export type Sql = {
	query(
		sql: string,
		params?: readonly unknown[],
	): Promise<{ rows: unknown[]; changes: number }>;
	script(sql: string): Promise<void>;
};

export type Database = Sql & {
	hold<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
	close(): Promise<void>;
};

const migrationsOf = (dir: string) =>
	readdirSync(dir)
		.filter((name) => /^\d+_.*\.sql$/.test(name))
		.sort()
		.map((name) => ({
			version: Number(name.split("_")[0]),
			sql: readFileSync(join(dir, name), "utf8"),
		}));

const VersionRow = z.object({ version: z.number() });

export const migrate = async (
	sql: Sql,
	dir: string,
	check: (sql: Sql) => Promise<void> = async () => {},
) => {
	await sql.script(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version integer PRIMARY KEY,
			applied_at text NOT NULL
		)
	`);
	const applied = new Set(
		(await sql.query("SELECT version FROM schema_migrations")).rows.map(
			(row) => VersionRow.parse(row).version,
		),
	);
	for (const migration of migrationsOf(dir)) {
		if (applied.has(migration.version)) continue;
		await sql.script("BEGIN");
		try {
			await sql.script(migration.sql);
			await check(sql);
			await sql.query(
				"INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)",
				[migration.version, new Date().toISOString()],
			);
			await sql.script("COMMIT");
		} catch (error) {
			await sql.script("ROLLBACK");
			throw error;
		}
	}
};

type Transaction = { lane: Lane; sql: Sql; depth: number };

export const storeOver = (database: Database): Store => {
	const tx = new AsyncLocalStorage<Transaction>();
	const lanes = new Map<Lane, Promise<void>>();
	let closed = false;

	const query = (sql: string, params: readonly unknown[] = []) =>
		(tx.getStore()?.sql ?? database).query(sql, params);

	const one = async <T>(
		sql: string,
		params: readonly unknown[],
		parse: (row: unknown) => T,
	): Promise<T | undefined> => {
		const row = (await query(sql, params)).rows[0];
		return row === undefined ? undefined : parse(row);
	};

	const many = async <T>(
		sql: string,
		params: readonly unknown[],
		parse: (row: unknown) => T,
	): Promise<T[]> => (await query(sql, params)).rows.map(parse);

	const changed = async (sql: string, params: readonly unknown[]) =>
		(await query(sql, params)).changes > 0;

	const messageHolding = ({
		deliveryId,
		authorId,
		clientMessageId,
	}: ClientMessageKey) =>
		one(
			"SELECT message_id FROM client_message_ids WHERE delivery_id = $1 AND author_id = $2 AND client_message_id = $3",
			[deliveryId, authorId, clientMessageId],
			(row) => z.object({ message_id: MessageId }).parse(row).message_id,
		);

	const transaction = async <T>(
		lane: Lane,
		work: () => Promise<T>,
	): Promise<T> => {
		const current = tx.getStore();
		if (current !== undefined) {
			if (current.lane !== lane) {
				throw new Error(
					`A transaction on ${current.lane} cannot open one on ${lane}: it would hold its connection while it waits.`,
				);
			}
			const name = `pupa_${current.depth}`;
			current.depth += 1;
			try {
				await current.sql.script(`SAVEPOINT ${name}`);
				try {
					const result = await work();
					await current.sql.script(`RELEASE SAVEPOINT ${name}`);
					return result;
				} catch (error) {
					await current.sql.script(`ROLLBACK TO SAVEPOINT ${name}`);
					await current.sql.script(`RELEASE SAVEPOINT ${name}`);
					throw error;
				}
			} finally {
				current.depth -= 1;
			}
		}
		const run = (lanes.get(lane) ?? Promise.resolve()).then(() =>
			database.hold(async (sql) => {
				await sql.script("BEGIN");
				try {
					const result = await tx.run({ lane, sql, depth: 0 }, work);
					await sql.script("COMMIT");
					return result;
				} catch (error) {
					await sql.script("ROLLBACK");
					throw error;
				}
			}),
		);
		const done = () => {
			if (lanes.get(lane) === tail) lanes.delete(lane);
		};
		const tail = run.then(done, done);
		lanes.set(lane, tail);
		return run;
	};

	const projectEvents = async (events: readonly TimelineEvent[]) => {
		for (const event of events) {
			if (event.kind === "member.joined") {
				const { member } = event;
				await query(
					`INSERT INTO room_members (
						delivery_id, member_id, kind, user_id, handle, display_name, role, agent_json, joined_seq
					) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
					ON CONFLICT (delivery_id, member_id) DO NOTHING`,
					[
						event.deliveryId,
						member.id,
						member.kind,
						member.kind === "human" ? member.userId : null,
						member.handle,
						member.displayName,
						member.kind === "human" ? member.role : null,
						member.kind === "agent" ? JSON.stringify(member.agent) : null,
						event.seq,
					],
				);
			} else if (event.kind === "message.posted") {
				for (const image of imagesOf(event.message)) {
					await query(
						`INSERT INTO room_image_refs (delivery_id, image_id, message_id, bound_seq)
						VALUES ($1, $2, $3, $4)
						ON CONFLICT (delivery_id, image_id) DO NOTHING`,
						[event.deliveryId, image.id, event.message.id, event.seq],
					);
					await query(
						`UPDATE image_claims
						SET status = 'committed', expires_at = NULL, message_id = $1
						WHERE id = $2 AND delivery_id = $3`,
						[event.message.id, image.id, event.deliveryId],
					);
				}
			}
		}
	};

	const writeEventsAndProjections = async (
		events: readonly TimelineEvent[],
		outboxItems: readonly OutboxInsert[],
	) => {
		for (const { deliveryId, seq, at, ...body } of events) {
			await query(
				"INSERT INTO events (delivery_id, seq, at, payload) VALUES ($1, $2, $3, $4)",
				[deliveryId, seq, at, JSON.stringify(body)],
			);
		}
		await projectEvents(events);
		for (const item of outboxItems) {
			let runId = item.runId ?? null;
			let agentId = item.agentId ?? null;
			let eventSeq = item.eventSeq ?? null;
			if (
				item.topic === "run.queued" &&
				(runId === null || agentId === null || eventSeq === null)
			) {
				const parsed = OutboxRunMetadata.safeParse(item.payload);
				if (parsed.success) {
					runId ??= parsed.data.run.id;
					agentId ??= parsed.data.run.agentId;
					eventSeq ??= parsed.data.queuedSeq ?? null;
					if (eventSeq === null) {
						const matched = events.find(
							(ev) =>
								ev.kind === "run.queued" && ev.run.id === parsed.data.run.id,
						);
						if (matched !== undefined) eventSeq = matched.seq;
					}
				}
			}
			await query(
				`INSERT INTO outbox (
					id, topic, delivery_id, run_id, agent_id, event_seq, payload, created_at
				)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
				ON CONFLICT (id) DO NOTHING`,
				[
					item.id ?? newOutboxId(),
					item.topic,
					item.deliveryId,
					runId,
					agentId,
					eventSeq,
					JSON.stringify(item.payload),
					item.createdAt,
				],
			);
		}
	};

	return {
		transaction,
		backfillReadModels: async () => {
			const unprojected = await many(
				`SELECT d.id
				FROM deliveries d
				WHERE EXISTS (SELECT 1 FROM events e WHERE e.delivery_id = d.id)
				  AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.delivery_id = d.id)`,
				[],
				(row) => z.object({ id: DeliveryId }).parse(row).id,
			);
			for (const deliveryId of unprojected) {
				await transaction(deliveryId, async () => {
					const events = await many(
						"SELECT delivery_id, seq, at, payload FROM events WHERE delivery_id = $1 ORDER BY seq",
						[deliveryId],
						(row) => EventRow.parse(row),
					);
					await projectEvents(events);
				});
			}
		},
		ensureSetupCode: async (code, createdAt) => {
			await query(
				"INSERT INTO cluster_setup (id, code, created_at) VALUES ('default', $1, $2) ON CONFLICT (id) DO NOTHING",
				[code, createdAt],
			);
			const stored = await one(
				"SELECT code FROM cluster_setup WHERE id = 'default'",
				[],
				(row) => z.object({ code: z.string() }).parse(row).code,
			);
			return stored ?? code;
		},
		registerSetupCode: async (nodeId, code, createdAt) => {
			await query(
				`INSERT INTO cluster_setup (id, code, created_at)
				VALUES ($1, $2, $3)
				ON CONFLICT (id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at`,
				[nodeId, code, createdAt],
			);
		},
		unregisterSetupCode: async (nodeId) => {
			await query("DELETE FROM cluster_setup WHERE id = $1", [nodeId]);
		},
		activeSetupCodes: async (
			nowIso = new Date().toISOString(),
			ttlMs = 90_000,
		) => {
			const cutoffIso = new Date(Date.parse(nowIso) - ttlMs).toISOString();
			await query("DELETE FROM cluster_setup WHERE created_at <= $1", [
				cutoffIso,
			]);
			return many(
				"SELECT code FROM cluster_setup WHERE created_at > $1",
				[cutoffIso],
				(row) => z.object({ code: z.string() }).parse(row).code,
			);
		},
		clearSetupCode: async () => {
			await query("DELETE FROM cluster_setup");
		},
		hasUsers: async () => {
			const count = CountRow.parse(
				(await query("SELECT CAST(count(*) AS integer) AS count FROM users"))
					.rows[0],
			).count;
			return count > 0;
		},
		createInitialAdmin: (account, createdAt) =>
			transaction("accounts", async () => {
				const inserted = await changed(
					`INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at)
					SELECT $1, $2, $3, $4, $5, $6
					WHERE NOT EXISTS (SELECT 1 FROM users)
					ON CONFLICT DO NOTHING`,
					[
						account.user.id,
						account.user.email,
						account.user.displayName,
						account.passwordHash,
						true,
						createdAt,
					],
				);
				if (inserted) {
					await query("DELETE FROM cluster_setup");
					await query(
						"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, user_id) DO NOTHING",
						[defaultOrgId, account.user.id, OrgRole.enum.owner, createdAt],
					);
				}
				return inserted;
			}),
		insertUser: async (account, createdAt) => {
			await query(
				"INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
				[
					account.user.id,
					account.user.email,
					account.user.displayName,
					account.passwordHash,
					account.user.isAdmin,
					createdAt,
				],
			);
		},
		insertUserIfAbsent: async (account, createdAt, membership) => {
			const inserted = await changed(
				"INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
				[
					account.user.id,
					account.user.email,
					account.user.displayName,
					account.passwordHash,
					account.user.isAdmin,
					createdAt,
				],
			);
			if (inserted && membership !== undefined) {
				await query(
					"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4)",
					[membership.orgId, account.user.id, membership.role, createdAt],
				);
			}
			return inserted;
		},
		accountByEmail: (email) =>
			one(`SELECT ${userColumns} FROM users WHERE email = $1`, [email], (row) =>
				UserRow.parse(row),
			),
		accountById: (id) =>
			one(`SELECT ${userColumns} FROM users WHERE id = $1`, [id], (row) =>
				UserRow.parse(row),
			),
		users: async () =>
			(
				await many(
					`SELECT ${userColumns} FROM users ORDER BY users.created_at, users.row_id`,
					[],
					(row) => UserRow.parse(row),
				)
			).map((account) => account.user),
		setPasswordHash: async (id, passwordHash) => {
			await query("UPDATE users SET password_hash = $1 WHERE id = $2", [
				passwordHash,
				id,
			]);
		},
		replacePasswordHash: (id, verified, next) =>
			changed(
				"UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3",
				[next, id, verified],
			),
		insertSession: async (session) => {
			await query(
				"INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)",
				[
					session.tokenHash,
					session.userId,
					session.createdAt,
					session.expiresAt,
				],
			);
		},
		userBySession: async (tokenHash, now) => {
			const account = await one(
				`SELECT ${userColumns} FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = $1 AND sessions.expires_at > $2`,
				[tokenHash, now],
				(row) => UserRow.parse(row),
			);
			return account?.user;
		},
		deleteSession: async (tokenHash) => {
			await query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
		},
		deleteSessionsOf: (userId, keep) =>
			many(
				"DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2 RETURNING token_hash",
				[userId, keep],
				(row) => TokenHashRow.parse(row).token_hash,
			),
		insertDelivery: async (delivery) => {
			await query(
				"INSERT INTO deliveries (id, title, brief, owner_id, created_at, org_id) VALUES ($1, $2, $3, $4, $5, $6)",
				[
					delivery.id,
					delivery.title,
					delivery.brief,
					delivery.ownerId,
					delivery.createdAt,
					delivery.orgId,
				],
			);
		},
		delivery: (id) =>
			one(
				`SELECT ${deliveryColumns} FROM deliveries d WHERE d.id = $1`,
				[id],
				(row) => DeliveryRow.parse(row),
			),
		deliveries: () =>
			many(
				`SELECT ${deliveryColumns} FROM deliveries d ORDER BY d.created_at DESC, d.row_id DESC`,
				[],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesForUser: (userId) =>
			many(
				`SELECT ${deliveryColumns}
				FROM deliveries d
				WHERE EXISTS (
					SELECT 1 FROM room_members m
					WHERE m.delivery_id = d.id AND m.kind = 'human' AND m.user_id = $1
				)
				ORDER BY d.created_at DESC, d.row_id DESC`,
				[userId],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesInOrgFor: (orgId, userId) =>
			many(
				`SELECT ${deliveryColumns}
				FROM deliveries d
				WHERE d.org_id = $1 AND EXISTS (
					SELECT 1 FROM room_members m
					WHERE m.delivery_id = d.id AND m.kind = 'human' AND m.user_id = $2
				)
				ORDER BY d.created_at DESC, d.row_id DESC`,
				[orgId, userId],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesInOrg: (orgId) =>
			many(
				`SELECT ${deliveryColumns}
				FROM deliveries d
				WHERE d.org_id = $1
				ORDER BY d.created_at DESC, d.row_id DESC`,
				[orgId],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesWithUnfinishedRuns: () =>
			many(
				`SELECT DISTINCT delivery_id FROM durable_runs WHERE status != 'finished'
				UNION
				SELECT delivery_id FROM events
				WHERE payload LIKE '%"kind":"run.queued"%' OR payload LIKE '%"kind":"run.finished"%'
				GROUP BY delivery_id
				HAVING SUM(CASE WHEN payload LIKE '%"kind":"run.queued"%' THEN 1 ELSE 0 END)
				     > SUM(CASE WHEN payload LIKE '%"kind":"run.finished"%' THEN 1 ELSE 0 END)`,
				[],
				(row) => z.object({ delivery_id: DeliveryId }).parse(row).delivery_id,
			),
		roomSeat: async (deliveryId, userId) => {
			const delivery = await one(
				`SELECT ${deliveryColumns} FROM deliveries d WHERE d.id = $1`,
				[deliveryId],
				(row) => DeliveryRow.parse(row),
			);
			if (delivery === undefined) return "not_found";
			const member = await one(
				`SELECT member_id, kind, user_id, handle, display_name, role, agent_json
				FROM room_members
				WHERE delivery_id = $1 AND kind = 'human' AND user_id = $2
				ORDER BY joined_seq ASC
				LIMIT 1`,
				[deliveryId, userId],
				(row) => RoomMemberRow.parse(row),
			);
			if (member === undefined || member.kind !== "human") return "not_member";
			return { delivery, member };
		},
		roomMembers: (deliveryId) =>
			many(
				`SELECT member_id, kind, user_id, handle, display_name, role, agent_json
				FROM room_members
				WHERE delivery_id = $1
				ORDER BY joined_seq ASC`,
				[deliveryId],
				(row) => RoomMemberRow.parse(row),
			),
		hasImageRef: async (deliveryId, imageId) =>
			(await one(
				"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
				[deliveryId, imageId],
				(row) => z.object({ image_id: ImageId }).parse(row).image_id,
			)) !== undefined,
		insertImageClaim: async (claim) => {
			await query(
				`INSERT INTO image_claims (
					id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id
				) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)`,
				[
					claim.id,
					claim.deliveryId,
					claim.uploaderId,
					claim.name,
					claim.mediaType,
					claim.bytes,
					claim.objectKey,
					claim.status,
					claim.createdAt,
					claim.expiresAt,
				],
			);
		},
		claimPendingImageCompletion: (
			deliveryId,
			imageId,
			expectedObjectKey,
			completingObjectKey,
			nowMs = Date.now(),
		) =>
			transaction(deliveryId, async () => {
				const existing = await one(
					`SELECT status, object_key
					FROM image_claims
					WHERE delivery_id = $1 AND id = $2`,
					[deliveryId, imageId],
					(row) =>
						z.object({ status: z.string(), object_key: z.string() }).parse(row),
				);
				if (existing === undefined || existing.status !== "pending") {
					return false;
				}
				if (
					existing.object_key !== expectedObjectKey &&
					!completingLeaseExpired(
						existing.object_key,
						deliveryId,
						imageId,
						nowMs,
					)
				) {
					return false;
				}
				return changed(
					`UPDATE image_claims
					SET object_key = $3
					WHERE delivery_id = $1 AND id = $2 AND status = 'pending' AND object_key = $4`,
					[deliveryId, imageId, completingObjectKey, existing.object_key],
				);
			}),
		releasePendingImageCompletion: (
			deliveryId,
			imageId,
			completingObjectKey,
			restoredObjectKey,
		) =>
			changed(
				`UPDATE image_claims
				SET object_key = $4
				WHERE delivery_id = $1 AND id = $2 AND status = 'pending' AND object_key = $3`,
				[deliveryId, imageId, completingObjectKey, restoredObjectKey],
			),
		deletePendingImageClaim: (deliveryId, imageId) =>
			changed(
				"DELETE FROM image_claims WHERE delivery_id = $1 AND id = $2 AND status = 'pending'",
				[deliveryId, imageId],
			),
		markImageClaimStaged: (
			deliveryId,
			imageId,
			objectKey,
			expectedPendingKey,
		) =>
			one(
				expectedPendingKey === undefined
					? `UPDATE image_claims
						SET status = CASE WHEN status = 'committed' THEN 'committed' ELSE 'staged' END,
							object_key = COALESCE($3, object_key)
						WHERE id = $1 AND delivery_id = $2
						RETURNING id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id`
					: `UPDATE image_claims
						SET status = CASE WHEN status = 'committed' THEN 'committed' ELSE 'staged' END,
							object_key = COALESCE($3, object_key)
						WHERE id = $1 AND delivery_id = $2 AND (status = 'committed' OR (status = 'pending' AND object_key = $4))
						RETURNING id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id`,
				expectedPendingKey === undefined
					? [imageId, deliveryId, objectKey ?? null]
					: [imageId, deliveryId, objectKey ?? null, expectedPendingKey],
				(row) => ImageClaimRow.parse(row),
			),
		imageClaim: (deliveryId, imageId) =>
			one(
				`SELECT id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id
				FROM image_claims
				WHERE delivery_id = $1 AND id = $2`,
				[deliveryId, imageId],
				(row) => ImageClaimRow.parse(row),
			),
		bindImageClaimToMessage: ({ deliveryId, imageId, messageId, nowIso }) =>
			one(
				`UPDATE image_claims
				SET status = 'committed', expires_at = NULL, message_id = $3
				WHERE delivery_id = $1
				  AND id = $2
				  AND status = 'staged'
				  AND message_id IS NULL
				  AND (expires_at IS NULL OR expires_at > $4)
				RETURNING id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id`,
				[deliveryId, imageId, messageId, nowIso],
				(row) => ImageClaimRow.parse(row),
			),
		deleteUnboundImageClaim: async (deliveryId, imageId) =>
			transaction(deliveryId, async () => {
				const bound = await one(
					"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
					[deliveryId, imageId],
					(row) => z.object({ image_id: ImageId }).parse(row).image_id,
				);
				if (bound !== undefined) return { kind: "bound" as const };
				const deleted = await one(
					`DELETE FROM image_claims
					WHERE delivery_id = $1 AND id = $2 AND status != 'committed' AND message_id IS NULL
					RETURNING object_key`,
					[deliveryId, imageId],
					(row) => z.object({ object_key: z.string() }).parse(row).object_key,
				);
				if (deleted !== undefined) {
					return { kind: "deleted" as const, objectKey: deleted };
				}
				const recheckBound = await one(
					"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
					[deliveryId, imageId],
					(row) => z.object({ image_id: ImageId }).parse(row).image_id,
				);
				if (recheckBound !== undefined) return { kind: "bound" as const };
				const claim = await one(
					"SELECT status, message_id FROM image_claims WHERE delivery_id = $1 AND id = $2",
					[deliveryId, imageId],
					(row) =>
						z
							.object({
								status: z.string(),
								message_id: z.string().nullable(),
							})
							.parse(row),
				);
				if (
					claim !== undefined &&
					(claim.status === "committed" || claim.message_id !== null)
				) {
					return { kind: "bound" as const };
				}
				return { kind: "missing" as const };
			}),
		expiredImageClaims: (nowIso, limit) =>
			many(
				`SELECT id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id
				FROM image_claims
				WHERE status != 'committed' AND expires_at IS NOT NULL AND expires_at <= $1
				ORDER BY expires_at ASC
				LIMIT $2`,
				[nowIso, limit],
				(row) => ImageClaimRow.parse(row),
			),
		unpromotedCommittedImageClaims: (limit) =>
			many(
				`SELECT id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id
				FROM image_claims
				WHERE status = 'committed' AND object_key LIKE 'staging/%'
				ORDER BY created_at ASC
				LIMIT $1`,
				[limit],
				(row) => ImageClaimRow.parse(row),
			),
		updateImageClaimObjectKey: (deliveryId, imageId, objectKey) =>
			changed(
				"UPDATE image_claims SET object_key = $3 WHERE delivery_id = $1 AND id = $2",
				[deliveryId, imageId, objectKey],
			),
		deleteExpiredImageClaim: (deliveryId, imageId, nowIso) =>
			transaction(deliveryId, async () => {
				const bound = await one(
					"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
					[deliveryId, imageId],
					(row) => z.object({ image_id: ImageId }).parse(row).image_id,
				);
				if (bound !== undefined) return undefined;
				return one(
					`DELETE FROM image_claims
					WHERE delivery_id = $1
					  AND id = $2
					  AND status != 'committed'
					  AND message_id IS NULL
					  AND expires_at IS NOT NULL
					  AND expires_at <= $3
					RETURNING object_key`,
					[deliveryId, imageId, nowIso],
					(row) => z.object({ object_key: z.string() }).parse(row).object_key,
				);
			}),
		jobImageAccess: async (runId, imageId, machineId) => {
			const run = await one(
				`SELECT ${durableRunColumns} FROM durable_runs WHERE id = $1`,
				[runId],
				(row) => DurableRunRow.parse(row),
			);
			if (
				run === undefined ||
				run.hostKind !== "machine" ||
				run.machineId !== machineId
			) {
				return undefined;
			}
			const ref = await one(
				`SELECT message_id FROM room_image_refs
				WHERE delivery_id = $1 AND image_id = $2 AND message_id = $3`,
				[run.deliveryId, imageId, run.triggerMessageId],
				(row) => z.object({ message_id: MessageId }).parse(row).message_id,
			);
			if (ref === undefined) return undefined;
			const claim = await one(
				`SELECT id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id
				FROM image_claims
				WHERE delivery_id = $1 AND id = $2`,
				[run.deliveryId, imageId],
				(row) => ImageClaimRow.parse(row),
			);
			if (claim !== undefined) {
				return {
					deliveryId: run.deliveryId,
					image: MessageImage.parse({
						id: claim.id,
						name: claim.name,
						mediaType: claim.mediaType,
						bytes: claim.bytes,
					}),
					objectKey: claim.objectKey,
				};
			}
			const jobImage = run.job?.images?.find(
				(candidate) => candidate.id === imageId,
			);
			if (jobImage !== undefined) {
				return {
					deliveryId: run.deliveryId,
					image: jobImage,
					objectKey: undefined,
				};
			}
			return undefined;
		},
		acquireRoomLease: (deliveryId, holderId, nowIso, expiresAtIso) =>
			one(
				`INSERT INTO room_leases (delivery_id, holder_id, epoch, expires_at)
				VALUES ($1, $2, 1, $3)
				ON CONFLICT (delivery_id) DO UPDATE SET
					holder_id = excluded.holder_id,
					epoch = CASE
						WHEN (room_leases.holder_id = $2 AND room_leases.expires_at > $4)
						  OR room_leases.holder_id = $5
						THEN room_leases.epoch
						ELSE room_leases.epoch + 1
					END,
					expires_at = excluded.expires_at
				WHERE room_leases.holder_id = $2
				   OR room_leases.holder_id = $5
				   OR room_leases.expires_at <= $4
				RETURNING holder_id, epoch, expires_at`,
				[deliveryId, holderId, expiresAtIso, nowIso, `idle:${holderId}`],
				(row) => LeaseRow.parse(row),
			),
		renewRoomLease: (deliveryId, holderId, epoch, expiresAtIso) =>
			changed(
				`UPDATE room_leases
				SET expires_at = $4
				WHERE delivery_id = $1 AND holder_id = $2 AND epoch = $3`,
				[deliveryId, holderId, epoch, expiresAtIso],
			),
		parkRoomLease: async (deliveryId, holderId, epoch) => {
			await query(
				`UPDATE room_leases
				SET holder_id = $4, expires_at = '1970-01-01T00:00:00.000Z'
				WHERE delivery_id = $1 AND holder_id = $2 AND epoch = $3`,
				[deliveryId, holderId, epoch, `idle:${holderId}`],
			);
		},
		releaseRoomLease: async (deliveryId, holderId, epoch) => {
			await query(
				`UPDATE room_leases
				SET holder_id = '', expires_at = '1970-01-01T00:00:00.000Z'
				WHERE delivery_id = $1 AND (holder_id = $2 OR holder_id = $4) AND epoch = $3`,
				[deliveryId, holderId, epoch, `idle:${holderId}`],
			);
		},
		roomLease: (deliveryId) =>
			one(
				"SELECT holder_id, epoch, expires_at FROM room_leases WHERE delivery_id = $1",
				[deliveryId],
				(row) => LeaseRow.parse(row),
			),
		roomSnapshot: (deliveryId) =>
			one(
				"SELECT seq, state_json FROM room_snapshots WHERE delivery_id = $1",
				[deliveryId],
				(row) => SnapshotRow.parse(row),
			),
		saveRoomSnapshot: async (deliveryId, seq, state, updatedAt) => {
			await query(
				`INSERT INTO room_snapshots (delivery_id, seq, state_json, updated_at)
				VALUES ($1, $2, $3, $4)
				ON CONFLICT (delivery_id) DO UPDATE SET
					seq = excluded.seq,
					state_json = excluded.state_json,
					updated_at = excluded.updated_at
				WHERE excluded.seq > room_snapshots.seq`,
				[deliveryId, seq, serializeRoomState(state), updatedAt],
			);
		},
		appendRoomEvents: ({
			deliveryId,
			holderId,
			epoch,
			events,
			outboxItems = [],
			snapshot,
		}) => {
			const write = async () => {
				const locked = await changed(
					`UPDATE room_leases
					SET epoch = epoch
					WHERE delivery_id = $1
					  AND epoch = $2
					  AND (holder_id = $3 OR holder_id = $4)`,
					[deliveryId, epoch, holderId, `idle:${holderId}`],
				);
				if (!locked) {
					throw new StaleRoomLeaseError(deliveryId, epoch);
				}
				if (events.length > 0 || outboxItems.length > 0) {
					await writeEventsAndProjections(events, outboxItems);
				}
				if (snapshot !== undefined) {
					await query(
						`INSERT INTO room_snapshots (delivery_id, seq, state_json, updated_at)
						VALUES ($1, $2, $3, $4)
						ON CONFLICT (delivery_id) DO UPDATE SET
							seq = excluded.seq,
							state_json = excluded.state_json,
							updated_at = excluded.updated_at
						WHERE excluded.seq > room_snapshots.seq`,
						[
							deliveryId,
							snapshot.seq,
							serializeRoomState(snapshot.state),
							snapshot.updatedAt,
						],
					);
				}
			};
			return tx.getStore() !== undefined
				? write()
				: transaction(deliveryId, write);
		},
		insertEvents: (events) => {
			const write = () => writeEventsAndProjections(events, []);
			const [first] = events;
			return tx.getStore() !== undefined || first === undefined
				? write()
				: transaction(first.deliveryId, write);
		},
		eventsAfter: (deliveryId, seq) =>
			many(
				"SELECT delivery_id, seq, at, payload FROM events WHERE delivery_id = $1 AND seq > $2 ORDER BY seq",
				[deliveryId, seq],
				(row) => EventRow.parse(row),
			),
		claimOutbox: async (holderId, nowIso, claimUntilIso, limit) => {
			const candidates = await many(
				`SELECT id FROM outbox
				WHERE processed_at IS NULL AND (claimed_until IS NULL OR claimed_until <= $1)
				ORDER BY row_id ASC
				LIMIT $2`,
				[nowIso, limit],
				(row) => IdRow.parse(row).id,
			);
			const claimed: OutboxRecord[] = [];
			for (const id of candidates) {
				const row = await one(
					`UPDATE outbox
					SET claimed_by = $2, claimed_until = $3
					WHERE id = $1 AND processed_at IS NULL AND (claimed_until IS NULL OR claimed_until <= $4)
					RETURNING id, topic, delivery_id, run_id, agent_id, event_seq, payload, created_at`,
					[id, holderId, claimUntilIso, nowIso],
					(item) => OutboxRow.parse(item),
				);
				if (row !== undefined) claimed.push(row);
			}
			return claimed;
		},
		completeOutbox: async (id, processedAtIso) => {
			await query(
				"UPDATE outbox SET processed_at = $2, claimed_until = NULL WHERE id = $1 AND processed_at IS NULL",
				[id, processedAtIso],
			);
		},
		pendingOutboxRunIds: async () => {
			const rows = await many(
				"SELECT payload FROM outbox WHERE topic = 'run.queued' AND processed_at IS NULL",
				[],
				(row) => z.object({ payload: z.string() }).parse(row).payload,
			);
			const ids: RunId[] = [];
			for (const text of rows) {
				try {
					const parsed = z
						.object({ run: z.object({ id: RunId }) })
						.safeParse(parseJson(text));
					if (parsed.success) ids.push(parsed.data.run.id);
				} catch {}
			}
			return ids;
		},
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
		messageByClientId: (key) => messageHolding(key),
		claimClientMessageId: async (key, messageId) => {
			const claimed = await changed(
				"INSERT INTO client_message_ids (delivery_id, author_id, client_message_id, message_id) VALUES ($1, $2, $3, $4) ON CONFLICT (delivery_id, author_id, client_message_id) DO NOTHING",
				[key.deliveryId, key.authorId, key.clientMessageId, messageId],
			);
			if (claimed) return messageId;
			const holder = await messageHolding(key);
			if (holder === undefined) {
				throw new Error("A client message ID is taken but holds no message.");
			}
			return holder;
		},
		insertInvite: async (invite) => {
			await query(
				"INSERT INTO invites (token_hash, delivery_id, email, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
				[
					invite.tokenHash,
					invite.deliveryId,
					invite.email,
					invite.createdBy,
					invite.createdAt,
					invite.expiresAt,
				],
			);
		},
		invite: (tokenHash) =>
			one(
				"SELECT invites.*, deliveries.title AS delivery_title, users.display_name AS inviter_name FROM invites JOIN deliveries ON deliveries.id = invites.delivery_id JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1",
				[tokenHash],
				(row) => InviteRow.parse(row),
			),
		inviterOf: (tokenHash) =>
			one(
				`SELECT ${userColumns} FROM invites JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1`,
				[tokenHash],
				(row) => UserRow.parse(row),
			),
		acceptInvite: (tokenHash, at) =>
			changed(
				"UPDATE invites SET accepted_at = $1 WHERE token_hash = $2 AND accepted_at IS NULL",
				[at, tokenHash],
			),
		closeInvitesNotAllowedBy: async (deliveryId, rule, at) => {
			const params: unknown[] = [at, deliveryId];
			const bound = (value: unknown) => {
				params.push(value);
				return `$${params.length}`;
			};
			const capability = () =>
				rule.rolesNeed === undefined
					? ""
					: ` AND EXISTS (SELECT 1 FROM org_capabilities c WHERE c.org_id = d.org_id AND c.capability = ${bound(rule.rolesNeed)})`;
			const keeps = rule.by.map((standing) =>
				standing === "platform"
					? `created_by IN (SELECT id FROM users WHERE is_admin = ${bound(true)})`
					: `created_by IN (SELECT m.user_id FROM deliveries d JOIN org_members m ON m.org_id = d.org_id WHERE d.id = $2 AND m.role = ${bound(standing)}${capability()})`,
			);
			await query(
				`UPDATE invites SET expires_at = $1
				WHERE delivery_id = $2 AND accepted_at IS NULL AND expires_at > $1
				  AND NOT (${["FALSE", ...keeps].join(" OR ")})`,
				params,
			);
		},
		orgsOf: async (userId) =>
			orgsFrom(
				await many(
					`SELECT o.id, o.name, m.role, c.capability
					FROM org_members m
					JOIN orgs o ON o.id = m.org_id
					LEFT JOIN org_capabilities c ON c.org_id = o.id
					WHERE m.user_id = $1
					ORDER BY m.created_at, o.id, c.capability`,
					[userId],
					(row) => OrgRow.parse(row),
				),
			),
		orgStanding: async (orgId, userId) =>
			orgsFrom(
				await many(
					`SELECT o.id, o.name, m.role, c.capability
					FROM orgs o
					LEFT JOIN org_members m ON m.org_id = o.id AND m.user_id = $2
					LEFT JOIN org_capabilities c ON c.org_id = o.id
					WHERE o.id = $1
					ORDER BY c.capability`,
					[orgId, userId],
					(row) => StandingRow.parse(row),
				),
			)[0],
		createOrg: (org, ownerId) =>
			transaction("accounts", async () => {
				await query(
					"INSERT INTO orgs (id, name, created_at) VALUES ($1, $2, $3)",
					[org.id, org.name, org.createdAt],
				);
				await query(
					"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4)",
					[org.id, ownerId, OrgRole.enum.owner, org.createdAt],
				);
				for (const capability of newOrgCapabilities) {
					await query(
						"INSERT INTO org_capabilities (org_id, capability, granted_at) VALUES ($1, $2, $3)",
						[org.id, capability, org.createdAt],
					);
				}
			}),
		addOrgMember: (orgId, userId, role, at) =>
			transaction("accounts", () =>
				changed(
					"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, user_id) DO NOTHING",
					[orgId, userId, role, at],
				),
			),
		orgMembers: (orgId) =>
			many(
				`SELECT users.id, users.display_name, users.email, m.role
				FROM org_members m
				JOIN users ON users.id = m.user_id
				WHERE m.org_id = $1
				ORDER BY m.created_at, users.row_id`,
				[orgId],
				(row) => OrgMemberRow.parse(row),
			),
		setOrgCapability: (orgId, capability, granted, at) =>
			transaction("accounts", async () => {
				await query(
					granted
						? "INSERT INTO org_capabilities (org_id, capability, granted_at) VALUES ($1, $2, $3) ON CONFLICT (org_id, capability) DO NOTHING"
						: "DELETE FROM org_capabilities WHERE org_id = $1 AND capability = $2",
					granted ? [orgId, capability, at] : [orgId, capability],
				);
				return knownCapabilities(
					(
						await query(
							"SELECT capability FROM org_capabilities WHERE org_id = $1 ORDER BY capability",
							[orgId],
						)
					).rows,
				);
			}),
		insertOrgInvite: (invite) =>
			transaction("accounts", async () => {
				await query(
					"INSERT INTO org_invites (token_hash, org_id, email, role, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
					[
						invite.tokenHash,
						invite.orgId,
						invite.email,
						invite.role,
						invite.createdBy,
						invite.createdAt,
						invite.expiresAt,
					],
				);
			}),
		orgInvite: (tokenHash) =>
			one(
				`SELECT i.token_hash, i.org_id, orgs.name AS org_name, i.email, i.role,
					i.created_by, users.display_name AS inviter_name, i.created_at, i.expires_at, i.accepted_at
				FROM org_invites i
				JOIN orgs ON orgs.id = i.org_id
				JOIN users ON users.id = i.created_by
				WHERE i.token_hash = $1`,
				[tokenHash],
				(row) => OrgInviteRow.parse(row),
			),
		acceptOrgInvite: (tokenHash, at) =>
			transaction("accounts", () =>
				changed(
					"UPDATE org_invites SET accepted_at = $1 WHERE token_hash = $2 AND accepted_at IS NULL",
					[at, tokenHash],
				),
			),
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
						current.connectionId !== null &&
						current.connectionId !== connectionId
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
					record.backing.kind === "host-mount"
						? record.backing.mountName
						: null,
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
					z
						.object({ remote_revision: z.number().int().nonnegative() })
						.parse(row).remote_revision,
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
			return tx.getStore() !== undefined
				? claim()
				: transaction("machines", claim);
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
			return tx.getStore() !== undefined
				? release()
				: transaction("machines", release);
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
			return tx.getStore() !== undefined ? run() : transaction("runs", run);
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
							ORDER BY created_at ASC, id ASC`,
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
											AND active.updated_at > $4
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
				const row =
					tx.getStore() !== undefined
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
		releaseServerWorkspaceSync: ({
			syncId,
			claimOwner,
			claimEpoch,
			updatedAt,
		}) =>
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
		close: async () => {
			if (closed) return;
			closed = true;
			await database.close();
		},
	};
};
