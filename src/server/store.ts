import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SharedContext } from "../../packages/contract/src/context.ts";
import type {
	HumanMember,
	Member,
	RunnerKind,
	TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	type ArtifactId,
	DeliveryId,
	type ImageId,
	type MachineConnectionId,
	type MachineId,
	MemberId,
	type MessageId,
	OrgId,
	type OwnerCommandId,
	RunId,
	type UserId,
	type WorkspaceId,
	type WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../packages/contract/src/images.ts";
import type {
	MachineJob,
	MachineProgramsReport,
} from "../../packages/contract/src/machine-api.ts";
import type { Capability, OrgRole } from "../../packages/contract/src/orgs.ts";
import type { RoomState } from "../../packages/contract/src/room.ts";
import {
	Delivery,
	type Email,
	type User,
} from "../../packages/contract/src/web-api.ts";
import type {
	ArtifactName,
	MachineMount,
	Sha256,
	SyncDirection,
	SyncMode,
	WorkspaceFileEntry,
} from "../../packages/contract/src/workspaces.ts";
import {
	type MaintenanceStore,
	maintenanceStoreOver,
} from "./maintenance-store.ts";
import type { Account } from "./modules/accounts/rows.ts";
import { accountsStoreOver } from "./modules/accounts/store.ts";
import type {
	ImageClaimInsert,
	ImageClaimRecord,
} from "./modules/images/rows.ts";
import { imagesStoreOver } from "./modules/images/store.ts";
import type {
	OrgInviteInsert,
	OrgMemberRecord,
	OrgMembership,
	OrgRecord,
} from "./modules/orgs/rows.ts";
import { orgsStoreOver } from "./modules/orgs/store.ts";
import type {
	ClientMessageKey,
	InviteInsert,
	OwedCommandRun,
	RoomLease,
	StoredRule,
} from "./modules/rooms/rows.ts";
import {
	deliveryReviewMarker,
	type EventsAfter,
	roomsStoreOver,
} from "./modules/rooms/store.ts";
import type {
	DurableRunExpiryGuard,
	DurableRunInsert,
	DurableRunRecord,
	RenewDurableRunLeaseInput,
} from "./modules/runs/rows.ts";
import { runsStoreOver } from "./modules/runs/store.ts";
import {
	type SandboxStore,
	sandboxesStoreOver,
} from "./modules/sandboxes/store.ts";
import type {
	FileRoomArtifactRowRecord,
	RoomArtifactRowRecord,
	WorkspaceRecord,
} from "./modules/workspaces/rows.ts";
import {
	workspaceArtifactProjector,
	workspacesStoreOver,
} from "./modules/workspaces/store.ts";
import { parseJson } from "./sql-values.ts";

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

export type OrgStanding = {
	id: OrgId;
	name: string;
	role: OrgRole | null;
	capabilities: Capability[];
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

export type MachineRecord = {
	id: MachineId;
	ownerId: UserId;
	name: string;
	createdAt: string;
	sandbox?: true;
	// The server allows every command its agents ask the owner to run.
	autoApprove?: true;
};

export type MachineStateRecord = MachineRecord & {
	lastSeenAt: string | null;
	connectionId: MachineConnectionId | null;
	contractVersion: string | null;
	programs: MachineProgramsReport["programs"] | null;
	mounts: readonly MachineMount[];
	graceUntil: string | null;
	hurry: boolean;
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

export type Lane = DeliveryId | "accounts" | "outbox" | "runs" | "machines";

type CoreStore = MaintenanceStore & {
	transaction<T>(lane: Lane, work: () => Promise<T>): Promise<T>;
	backfillReadModels(): Promise<void>;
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
		sha256?: Sha256,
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
	updateImageClaimContent(
		deliveryId: DeliveryId,
		imageId: ImageId,
		objectKey: string,
		sha256: Sha256,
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
				sha256?: Sha256;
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
	eventsAfter: EventsAfter;
	latestEventSeq(deliveryId: DeliveryId): Promise<number>;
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
		runs: readonly { runId: RunId; epoch: number; restarting?: boolean }[];
		connectionId: string;
		dispatchedAt: string;
		leaseExpiresAt: string;
	}): Promise<Set<RunId>>;
	renewDurableRunLease(
		input: RenewDurableRunLeaseInput,
	): Promise<DurableRunRecord | undefined>;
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
	oweCommandRun(owed: OwedCommandRun): Promise<void>;
	owedCommandRuns(machineId?: MachineId): Promise<OwedCommandRun[]>;
	settleOwedCommandRun(commandId: OwnerCommandId): Promise<void>;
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
	insertOrgInvite(invite: OrgInviteInsert): Promise<void>;
	orgInvite(tokenHash: string): Promise<OrgInvite | undefined>;
	acceptOrgInvite(tokenHash: string, at: string): Promise<boolean>;
	insertMachine(machine: MachineRecord, tokenHash: string): Promise<void>;
	touchMachine(id: MachineId, at: string): Promise<void>;
	touchIdleMachine(input: {
		id: MachineId;
		connectionId: string;
		at: string;
		staleSyncBefore: string;
	}): Promise<boolean>;
	machineLastSeen(): Promise<ReadonlyMap<MachineId, string>>;
	machinesOf(ownerId: UserId): Promise<MachineRecord[]>;
	machineStatesOf(ownerId: UserId): Promise<MachineStateRecord[]>;
	machine(id: MachineId): Promise<MachineRecord | undefined>;
	machineState(id: MachineId): Promise<MachineStateRecord | undefined>;
	machineByToken(tokenHash: string): Promise<MachineRecord | undefined>;
	revokeMachine(id: MachineId, ownerId: UserId, at: string): Promise<boolean>;
	// False when the machine is gone or not this owner's.
	setMachineAutoApprove(
		id: MachineId,
		ownerId: UserId,
		enabled: boolean,
	): Promise<boolean>;
	// Read in the transaction that answers a request, so a switch-off that was
	// saved first always wins.
	machineAutoApprove(id: MachineId): Promise<boolean>;
	disconnectMachineSession(input: {
		id: MachineId;
		connectionId: MachineConnectionId;
		at: string;
		graceMs: number;
		anchorAtDisconnect?: boolean;
	}): Promise<{ graceUntil: string } | undefined>;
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
	}): Promise<FileRoomArtifactRowRecord>;
	roomArtifact(
		deliveryId: DeliveryId,
		artifactId: ArtifactId,
	): Promise<RoomArtifactRowRecord | undefined>;
	latestRoomArtifacts(
		deliveryId: DeliveryId,
	): Promise<FileRoomArtifactRowRecord[]>;
	close(): Promise<void>;
};

export type Store = CoreStore & SandboxStore;

export type Sql = {
	query(
		sql: string,
		params?: readonly unknown[],
	): Promise<{ rows: unknown[]; changes: number }>;
	script(sql: string): Promise<void>;
};

export type StoreSql = {
	query: (sql: string, params?: readonly unknown[]) => ReturnType<Sql["query"]>;
	one: <T>(
		sql: string,
		params: readonly unknown[],
		parse: (row: unknown) => T,
	) => Promise<T | undefined>;
	many: <T>(
		sql: string,
		params: readonly unknown[],
		parse: (row: unknown) => T,
	) => Promise<T[]>;
	changed: (sql: string, params: readonly unknown[]) => Promise<boolean>;
	transaction: Store["transaction"];
	inTransaction: () => boolean;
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

export const migrate = async (sql: Sql, dir: string) => {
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
	const migrations = migrationsOf(dir);
	const known = new Set(migrations.map(({ version }) => version));
	for (const version of applied) {
		if (!known.has(version)) {
			throw new Error(
				`Unknown database migration ${version}. Use a server build that includes this migration.`,
			);
		}
	}
	for (const migration of migrations) {
		if (applied.has(migration.version)) continue;
		await sql.script("BEGIN");
		try {
			await sql.script(migration.sql);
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

	const sql: StoreSql = {
		query,
		one,
		many,
		changed,
		transaction,
		inTransaction: () => tx.getStore() !== undefined,
	};

	return {
		transaction,
		...roomsStoreOver(sql, workspaceArtifactProjector(sql)),
		...accountsStoreOver(sql),
		...imagesStoreOver(sql),
		claimOutbox: async (holderId, nowIso, claimUntilIso, limit) => {
			if (limit <= 0) return [];
			const claimed = await many(
				`WITH picked AS (
					SELECT id
					FROM outbox
					WHERE processed_at IS NULL
					  AND (claimed_until IS NULL OR claimed_until <= $1)
					ORDER BY row_id ASC
					LIMIT $2
					FOR UPDATE SKIP LOCKED
				)
				UPDATE outbox
				SET claimed_by = $3, claimed_until = $4
				FROM picked
				WHERE outbox.id = picked.id
				RETURNING outbox.row_id, outbox.id, outbox.topic, outbox.delivery_id,
					outbox.run_id, outbox.agent_id, outbox.event_seq, outbox.payload, outbox.created_at`,
				[nowIso, limit, holderId, claimUntilIso],
				(item) => {
					const rowId = z
						.object({
							row_id: z.union([z.bigint(), z.number(), z.string()]),
						})
						.parse(item).row_id;
					return { rowId: BigInt(rowId), record: OutboxRow.parse(item) };
				},
			);
			claimed.sort((a, b) =>
				a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0,
			);
			return claimed.map((row) => row.record);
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
		...runsStoreOver(sql),
		...maintenanceStoreOver(sql),
		...sandboxesStoreOver(sql),
		...orgsStoreOver(sql),
		...workspacesStoreOver(sql, deliveryReviewMarker(sql)),
		close: async () => {
			if (closed) return;
			closed = true;
			await database.close();
		},
	};
};
