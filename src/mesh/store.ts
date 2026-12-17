import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	DeliveryId,
	ImageId,
	MachineId,
	RunId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import type { AttachmentMediaType } from "../../packages/contract/src/images.ts";
import {
	type InviteToken,
	type Machine,
	MachinePrograms,
} from "../../packages/contract/src/web-api.ts";
import {
	MachineMount,
	type Sha256,
} from "../../packages/contract/src/workspaces.ts";
import {
	createHybridLogicalClock,
	type HlcTimestamp,
	type HybridLogicalClock,
} from "./hlc.ts";
import type { NodeAdvertisement } from "./identity.ts";
import {
	type MeshOp,
	type MeshOpPayload,
	meshOpPayloadSchema,
	type VectorClock,
} from "./ops.ts";

export interface StoredMeshPeer {
	readonly nodeId: string;
	readonly machineId: MachineId;
	readonly machineName: string;
	readonly userId: UserId;
	readonly userEmail: string;
	readonly userDisplayName: string;
	readonly tailnetName: string;
	readonly tailscaleStableId: string | null;
	readonly tailscaleNodeKey: string | null;
	readonly tailscaleUserLogin: string | null;
	readonly meshUrl: string;
	readonly programs: MachinePrograms;
	readonly mounts: readonly MachineMount[];
	readonly online: boolean;
	readonly lastSeenAt: string;
	readonly createdAt: string;
	readonly revoked: boolean;
}

export interface StoredBlobMeta {
	readonly sha256: Sha256;
	readonly mediaType: string;
	readonly bytes: number;
	readonly filename: string | null;
	readonly createdAt: string;
}

export interface StoredImageRecord {
	readonly imageId: ImageId;
	readonly deliveryId: DeliveryId;
	readonly sha256: Sha256;
	readonly mediaType: AttachmentMediaType;
	readonly filename: string;
	readonly bytes: number;
	readonly uploadedBy: UserId;
	readonly createdAt: string;
}

export interface StoredMeshInvite {
	readonly token: InviteToken;
	readonly deliveryId: DeliveryId;
	readonly deliveryTitle: string;
	readonly inviterName: string;
	readonly email: string;
	readonly createdAt: string;
	readonly expiresAt: string;
	readonly usedAt: string | null;
}

export interface IngestResult {
	readonly inserted: readonly MeshOp[];
	readonly affectedDeliveries: readonly DeliveryId[];
	readonly missingBlobShas: readonly Sha256[];
}

export interface MeshStore {
	readonly dataDir: string;
	readonly nodeId: string;
	readonly clock: HybridLogicalClock;
	appendLocalOp(
		deliveryId: DeliveryId,
		payload: MeshOpPayload,
		at?: string,
	): MeshOp;
	ingestRemoteOps(ops: readonly MeshOp[]): IngestResult;
	listDeliveryIds(): readonly DeliveryId[];
	listOpsForDelivery(deliveryId: DeliveryId): readonly MeshOp[];
	vectorClock(): VectorClock;
	opsMissingFor(
		remoteClock: Readonly<VectorClock>,
		limit?: number,
	): { readonly ops: readonly MeshOp[]; readonly hasMore: boolean };
	upsertPeer(ad: NodeAdvertisement, online: boolean): StoredMeshPeer;
	setPeerOnline(nodeId: string, online: boolean, observedAt?: string): void;
	revokePeerByMachineId(machineId: MachineId): boolean;
	listPeers(options?: {
		readonly includeRevoked?: boolean;
	}): readonly StoredMeshPeer[];
	getPeerByNodeId(nodeId: string): StoredMeshPeer | undefined;
	getPeerByMachineId(machineId: MachineId): StoredMeshPeer | undefined;
	putBlob(
		bytes: Uint8Array,
		mediaType: string,
		filename?: string,
	): StoredBlobMeta;
	hasBlob(sha256: string): boolean;
	getBlob(
		sha256: string,
	): { readonly meta: StoredBlobMeta; readonly bytes: Uint8Array } | undefined;
	putImage(record: StoredImageRecord): void;
	getImage(
		deliveryId: DeliveryId,
		imageId: ImageId,
	): StoredImageRecord | undefined;
	deleteImage(deliveryId: DeliveryId, imageId: ImageId): boolean;
	claimRunLocally(runId: RunId, deliveryId: DeliveryId): boolean;
	markRunClaimFinished(runId: RunId): void;
	isRunClaimedLocally(runId: RunId): boolean;
	createInvite(invite: Omit<StoredMeshInvite, "usedAt">): StoredMeshInvite;
	getInvite(token: InviteToken): StoredMeshInvite | undefined;
	markInviteUsed(token: InviteToken): boolean;
	close(): void;
}

interface RawOpRow {
	readonly op_id: string;
	readonly delivery_id: string;
	readonly origin_node_id: string;
	readonly origin_seq: number;
	readonly hlc_wall_ms: number;
	readonly hlc_logical: number;
	readonly hlc_node_id: string;
	readonly at: string;
	readonly payload_json: string;
}

interface RawPeerRow {
	readonly node_id: string;
	readonly machine_id: string;
	readonly machine_name: string;
	readonly user_id: string;
	readonly user_email: string;
	readonly user_display_name: string;
	readonly tailnet_name: string;
	readonly tailscale_stable_id: string | null;
	readonly tailscale_node_key: string | null;
	readonly tailscale_user_login: string | null;
	readonly mesh_url: string;
	readonly programs_json: string;
	readonly mounts_json: string;
	readonly online: number;
	readonly last_seen_at: string;
	readonly created_at: string;
	readonly revoked: number;
}

interface RawBlobRow {
	readonly sha256: string;
	readonly media_type: string;
	readonly bytes: number;
	readonly filename: string | null;
	readonly created_at: string;
}

interface RawImageRow {
	readonly image_id: string;
	readonly delivery_id: string;
	readonly sha256: string;
	readonly media_type: string;
	readonly filename: string;
	readonly bytes: number;
	readonly uploaded_by: string;
	readonly created_at: string;
}

interface RawInviteRow {
	readonly token: string;
	readonly delivery_id: string;
	readonly delivery_title: string;
	readonly inviter_name: string;
	readonly email: string;
	readonly created_at: string;
	readonly expires_at: string;
	readonly used_at: string | null;
}

const sha256Pattern = /^[0-9a-f]{64}$/;

function newOpId(): string {
	return `mop_${randomBytes(12).toString("hex")}`;
}

function decodeOpRow(row: RawOpRow): MeshOp {
	return {
		opId: row.op_id,
		deliveryId: row.delivery_id as DeliveryId,
		originNodeId: row.origin_node_id,
		originSeq: row.origin_seq,
		hlc: {
			wallMs: row.hlc_wall_ms,
			logical: row.hlc_logical,
			nodeId: row.hlc_node_id,
		},
		at: row.at,
		payload: meshOpPayloadSchema.parse(JSON.parse(row.payload_json)),
	};
}

function decodePeerRow(row: RawPeerRow): StoredMeshPeer {
	return {
		nodeId: row.node_id,
		machineId: row.machine_id as MachineId,
		machineName: row.machine_name,
		userId: row.user_id as UserId,
		userEmail: row.user_email,
		userDisplayName: row.user_display_name,
		tailnetName: row.tailnet_name,
		tailscaleStableId: row.tailscale_stable_id,
		tailscaleNodeKey: row.tailscale_node_key,
		tailscaleUserLogin: row.tailscale_user_login,
		meshUrl: row.mesh_url,
		programs: MachinePrograms.parse(JSON.parse(row.programs_json)),
		mounts: MachineMount.array().parse(JSON.parse(row.mounts_json)),
		online: row.online === 1,
		lastSeenAt: row.last_seen_at,
		createdAt: row.created_at,
		revoked: row.revoked === 1,
	};
}

export function machineViewFromPeer(peer: StoredMeshPeer): Machine {
	return {
		id: peer.machineId,
		name: peer.machineName,
		online: peer.online && !peer.revoked,
		programs: peer.programs,
		mounts: [...peer.mounts],
		...(peer.tailscaleStableId !== null
			? {
					tailscaleBinding: {
						mode: "tofu" as const,
						stableId: peer.tailscaleStableId,
						nodeKey: peer.tailscaleNodeKey,
						boundAt: peer.createdAt,
					},
				}
			: {}),
		createdAt: peer.createdAt,
	};
}

function blobRefsOfPayload(payload: MeshOpPayload): readonly Sha256[] {
	if (payload.kind === "artifact.published") {
		if (payload.blobSha256 !== undefined) {
			return [payload.blobSha256];
		}
		if (payload.artifact.source.kind === "file") {
			return [payload.artifact.source.sha256];
		}
	}
	if (payload.kind === "message.posted" && payload.imageBlobs !== undefined) {
		return payload.imageBlobs.map((item) => item.sha256);
	}
	return [];
}

function blobPathFor(blobsDir: string, sha256: string): string {
	return join(blobsDir, sha256.slice(0, 2), sha256);
}

export function openMeshStore(options: {
	readonly dataDir: string;
	readonly nodeId: string;
	readonly now?: () => number;
}): MeshStore {
	const { dataDir, nodeId } = options;
	mkdirSync(dataDir, { recursive: true });
	const blobsDir = join(dataDir, "blobs");
	mkdirSync(blobsDir, { recursive: true });

	const dbPath = join(dataDir, "mesh.sqlite");
	const db = new DatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		PRAGMA foreign_keys = ON;
		PRAGMA busy_timeout = 5000;

		CREATE TABLE IF NOT EXISTS mesh_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS mesh_ops (
			op_id TEXT PRIMARY KEY,
			delivery_id TEXT NOT NULL,
			origin_node_id TEXT NOT NULL,
			origin_seq INTEGER NOT NULL,
			hlc_wall_ms INTEGER NOT NULL,
			hlc_logical INTEGER NOT NULL,
			hlc_node_id TEXT NOT NULL,
			at TEXT NOT NULL,
			kind TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			inserted_at TEXT NOT NULL,
			UNIQUE (origin_node_id, origin_seq)
		);

		CREATE INDEX IF NOT EXISTS idx_mesh_ops_delivery_hlc
			ON mesh_ops (delivery_id, hlc_wall_ms, hlc_logical, hlc_node_id, origin_seq, op_id);

		CREATE INDEX IF NOT EXISTS idx_mesh_ops_origin_seq
			ON mesh_ops (origin_node_id, origin_seq);

		CREATE TABLE IF NOT EXISTS mesh_peers (
			node_id TEXT PRIMARY KEY,
			machine_id TEXT NOT NULL,
			machine_name TEXT NOT NULL,
			user_id TEXT NOT NULL,
			user_email TEXT NOT NULL,
			user_display_name TEXT NOT NULL,
			tailnet_name TEXT NOT NULL,
			tailscale_stable_id TEXT,
			tailscale_node_key TEXT,
			tailscale_user_login TEXT,
			mesh_url TEXT NOT NULL,
			programs_json TEXT NOT NULL,
			mounts_json TEXT NOT NULL,
			online INTEGER NOT NULL DEFAULT 0,
			last_seen_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			revoked INTEGER NOT NULL DEFAULT 0
		);

		CREATE TABLE IF NOT EXISTS mesh_blobs (
			sha256 TEXT PRIMARY KEY,
			media_type TEXT NOT NULL,
			bytes INTEGER NOT NULL,
			filename TEXT,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS mesh_images (
			image_id TEXT PRIMARY KEY,
			delivery_id TEXT NOT NULL,
			sha256 TEXT NOT NULL,
			media_type TEXT NOT NULL,
			filename TEXT NOT NULL,
			bytes INTEGER NOT NULL,
			uploaded_by TEXT NOT NULL,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS local_run_claims (
			run_id TEXT PRIMARY KEY,
			delivery_id TEXT NOT NULL,
			claimed_at TEXT NOT NULL,
			finished_at TEXT
		);

		CREATE TABLE IF NOT EXISTS mesh_invites (
			token TEXT PRIMARY KEY,
			delivery_id TEXT NOT NULL,
			delivery_title TEXT NOT NULL,
			inviter_name TEXT NOT NULL,
			email TEXT NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			used_at TEXT
		);
	`);

	// Restore highest HLC seen in the database so clocks never regress across restarts.
	const maxHlcRow = db
		.prepare(
			`SELECT hlc_wall_ms, hlc_logical, hlc_node_id
			 FROM mesh_ops
			 ORDER BY hlc_wall_ms DESC, hlc_logical DESC
			 LIMIT 1`,
		)
		.get() as
		| {
				readonly hlc_wall_ms: number;
				readonly hlc_logical: number;
				readonly hlc_node_id: string;
		  }
		| undefined;

	const initialHlc: HlcTimestamp | undefined =
		maxHlcRow === undefined
			? undefined
			: {
					wallMs: maxHlcRow.hlc_wall_ms,
					logical: maxHlcRow.hlc_logical,
					nodeId,
				};

	const clock = createHybridLogicalClock(nodeId, {
		now: options.now,
		initial: initialHlc,
	});

	const selectMaxOriginSeq = db.prepare(
		"SELECT COALESCE(MAX(origin_seq), 0) AS max_seq FROM mesh_ops WHERE origin_node_id = ?",
	);
	const insertOpStmt = db.prepare(
		`INSERT OR IGNORE INTO mesh_ops (
			op_id, delivery_id, origin_node_id, origin_seq,
			hlc_wall_ms, hlc_logical, hlc_node_id, at, kind, payload_json, inserted_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const selectDeliveryIdsStmt = db.prepare(
		"SELECT DISTINCT delivery_id FROM mesh_ops ORDER BY delivery_id ASC",
	);
	const selectOpsByDeliveryStmt = db.prepare(
		`SELECT op_id, delivery_id, origin_node_id, origin_seq,
			hlc_wall_ms, hlc_logical, hlc_node_id, at, payload_json
		 FROM mesh_ops
		 WHERE delivery_id = ?
		 ORDER BY hlc_wall_ms ASC, hlc_logical ASC, hlc_node_id ASC, origin_seq ASC, op_id ASC`,
	);
	const selectVectorClockStmt = db.prepare(
		"SELECT origin_node_id, MAX(origin_seq) AS max_seq FROM mesh_ops GROUP BY origin_node_id",
	);
	const selectMissingByOriginStmt = db.prepare(
		`SELECT op_id, delivery_id, origin_node_id, origin_seq,
			hlc_wall_ms, hlc_logical, hlc_node_id, at, payload_json
		 FROM mesh_ops
		 WHERE origin_node_id = ? AND origin_seq > ?
		 ORDER BY origin_seq ASC
		 LIMIT ?`,
	);
	const upsertPeerStmt = db.prepare(
		`INSERT INTO mesh_peers (
			node_id, machine_id, machine_name, user_id, user_email, user_display_name,
			tailnet_name, tailscale_stable_id, tailscale_node_key, tailscale_user_login,
			mesh_url, programs_json, mounts_json, online, last_seen_at, created_at, revoked
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
		ON CONFLICT(node_id) DO UPDATE SET
			machine_id = excluded.machine_id,
			machine_name = excluded.machine_name,
			user_id = excluded.user_id,
			user_email = excluded.user_email,
			user_display_name = excluded.user_display_name,
			tailnet_name = excluded.tailnet_name,
			tailscale_stable_id = excluded.tailscale_stable_id,
			tailscale_node_key = excluded.tailscale_node_key,
			tailscale_user_login = excluded.tailscale_user_login,
			mesh_url = excluded.mesh_url,
			programs_json = excluded.programs_json,
			mounts_json = excluded.mounts_json,
			online = excluded.online,
			last_seen_at = excluded.last_seen_at`,
	);
	const setPeerOnlineStmt = db.prepare(
		"UPDATE mesh_peers SET online = ?, last_seen_at = COALESCE(?, last_seen_at) WHERE node_id = ?",
	);
	const revokePeerStmt = db.prepare(
		"UPDATE mesh_peers SET revoked = 1, online = 0 WHERE machine_id = ?",
	);
	const selectPeersStmt = db.prepare(
		"SELECT * FROM mesh_peers ORDER BY created_at ASC, node_id ASC",
	);
	const selectActivePeersStmt = db.prepare(
		"SELECT * FROM mesh_peers WHERE revoked = 0 ORDER BY created_at ASC, node_id ASC",
	);
	const selectPeerByNodeStmt = db.prepare(
		"SELECT * FROM mesh_peers WHERE node_id = ?",
	);
	const selectPeerByMachineStmt = db.prepare(
		"SELECT * FROM mesh_peers WHERE machine_id = ? LIMIT 1",
	);
	const insertBlobStmt = db.prepare(
		`INSERT OR IGNORE INTO mesh_blobs (sha256, media_type, bytes, filename, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
	);
	const selectBlobStmt = db.prepare(
		"SELECT sha256, media_type, bytes, filename, created_at FROM mesh_blobs WHERE sha256 = ?",
	);
	const upsertImageStmt = db.prepare(
		`INSERT OR REPLACE INTO mesh_images (
			image_id, delivery_id, sha256, media_type, filename, bytes, uploaded_by, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const selectImageStmt = db.prepare(
		`SELECT image_id, delivery_id, sha256, media_type, filename, bytes, uploaded_by, created_at
		 FROM mesh_images WHERE delivery_id = ? AND image_id = ?`,
	);
	const deleteImageStmt = db.prepare(
		"DELETE FROM mesh_images WHERE delivery_id = ? AND image_id = ?",
	);
	const insertRunClaimStmt = db.prepare(
		"INSERT OR IGNORE INTO local_run_claims (run_id, delivery_id, claimed_at) VALUES (?, ?, ?)",
	);
	const markRunClaimFinishedStmt = db.prepare(
		"UPDATE local_run_claims SET finished_at = ? WHERE run_id = ?",
	);
	const selectRunClaimStmt = db.prepare(
		"SELECT run_id FROM local_run_claims WHERE run_id = ?",
	);
	const insertInviteStmt = db.prepare(
		`INSERT INTO mesh_invites (
			token, delivery_id, delivery_title, inviter_name, email, created_at, expires_at, used_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
	);
	const selectInviteStmt = db.prepare(
		"SELECT * FROM mesh_invites WHERE token = ?",
	);
	const markInviteUsedStmt = db.prepare(
		"UPDATE mesh_invites SET used_at = ? WHERE token = ? AND used_at IS NULL",
	);

	function hasBlob(sha256: string): boolean {
		if (!sha256Pattern.test(sha256)) {
			return false;
		}
		const row = selectBlobStmt.get(sha256) as RawBlobRow | undefined;
		return row !== undefined && existsSync(blobPathFor(blobsDir, sha256));
	}

	function indexRemoteMessageImages(op: MeshOp): void {
		if (
			op.payload.kind !== "message.posted" ||
			op.payload.imageBlobs === undefined ||
			op.payload.message.images === undefined
		) {
			return;
		}
		const shaByImageId = new Map<ImageId, Sha256>();
		for (const item of op.payload.imageBlobs) {
			shaByImageId.set(item.imageId, item.sha256);
		}
		for (const img of op.payload.message.images) {
			const sha = shaByImageId.get(img.id);
			if (sha === undefined) {
				continue;
			}
			upsertImageStmt.run(
				img.id,
				op.deliveryId,
				sha,
				img.mediaType,
				img.name,
				img.bytes,
				op.originNodeId,
				op.at,
			);
		}
	}

	return {
		dataDir,
		nodeId,
		clock,

		appendLocalOp(
			deliveryId: DeliveryId,
			payload: MeshOpPayload,
			at?: string,
		): MeshOp {
			const hlc = clock.tick();
			const timestamp = at ?? new Date(hlc.wallMs).toISOString();
			const maxRow = selectMaxOriginSeq.get(nodeId) as {
				readonly max_seq: number;
			};
			const originSeq = (maxRow?.max_seq ?? 0) + 1;
			const op: MeshOp = {
				opId: newOpId(),
				deliveryId,
				originNodeId: nodeId,
				originSeq,
				hlc,
				at: timestamp,
				payload,
			};
			insertOpStmt.run(
				op.opId,
				op.deliveryId,
				op.originNodeId,
				op.originSeq,
				op.hlc.wallMs,
				op.hlc.logical,
				op.hlc.nodeId,
				op.at,
				op.payload.kind,
				JSON.stringify(op.payload),
				new Date().toISOString(),
			);
			return op;
		},

		ingestRemoteOps(ops: readonly MeshOp[]): IngestResult {
			const inserted: MeshOp[] = [];
			const affected = new Set<DeliveryId>();
			const missingShas = new Set<Sha256>();
			const nowIso = new Date().toISOString();

			db.exec("BEGIN IMMEDIATE");
			try {
				for (const op of ops) {
					clock.receive(op.hlc);
					const result = insertOpStmt.run(
						op.opId,
						op.deliveryId,
						op.originNodeId,
						op.originSeq,
						op.hlc.wallMs,
						op.hlc.logical,
						op.hlc.nodeId,
						op.at,
						op.payload.kind,
						JSON.stringify(op.payload),
						nowIso,
					);
					if (Number(result.changes) > 0) {
						inserted.push(op);
						affected.add(op.deliveryId);
						indexRemoteMessageImages(op);
					}
					for (const sha of blobRefsOfPayload(op.payload)) {
						if (!hasBlob(sha)) {
							missingShas.add(sha);
						}
					}
				}
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}

			return {
				inserted,
				affectedDeliveries: [...affected],
				missingBlobShas: [...missingShas],
			};
		},

		listDeliveryIds(): readonly DeliveryId[] {
			const rows = selectDeliveryIdsStmt.all() as unknown as ReadonlyArray<{
				readonly delivery_id: string;
			}>;
			return rows.map((row) => row.delivery_id as DeliveryId);
		},

		listOpsForDelivery(deliveryId: DeliveryId): readonly MeshOp[] {
			const rows = selectOpsByDeliveryStmt.all(
				deliveryId,
			) as unknown as readonly RawOpRow[];
			return rows.map(decodeOpRow);
		},

		vectorClock(): VectorClock {
			const rows = selectVectorClockStmt.all() as unknown as ReadonlyArray<{
				readonly origin_node_id: string;
				readonly max_seq: number;
			}>;
			const out: VectorClock = {};
			for (const row of rows) {
				out[row.origin_node_id] = row.max_seq;
			}
			return out;
		},

		opsMissingFor(
			remoteClock: Readonly<VectorClock>,
			limit = 500,
		): { readonly ops: readonly MeshOp[]; readonly hasMore: boolean } {
			const localClock = this.vectorClock();
			const origins = Object.keys(localClock).sort();
			const ops: MeshOp[] = [];
			let hasMore = false;

			for (const origin of origins) {
				const localSeq = localClock[origin] ?? 0;
				const remoteSeq = remoteClock[origin] ?? 0;
				if (localSeq <= remoteSeq) {
					continue;
				}
				const remaining = limit - ops.length;
				if (remaining <= 0) {
					hasMore = true;
					break;
				}
				const rows = selectMissingByOriginStmt.all(
					origin,
					remoteSeq,
					remaining + 1,
				) as unknown as readonly RawOpRow[];
				if (rows.length > remaining) {
					hasMore = true;
					for (let index = 0; index < remaining; index += 1) {
						const row = rows[index];
						if (row !== undefined) {
							ops.push(decodeOpRow(row));
						}
					}
					break;
				}
				for (const row of rows) {
					ops.push(decodeOpRow(row));
				}
			}

			return { ops, hasMore };
		},

		upsertPeer(ad: NodeAdvertisement, online: boolean): StoredMeshPeer {
			upsertPeerStmt.run(
				ad.nodeId,
				ad.machineId,
				ad.machineName,
				ad.userId,
				ad.userEmail,
				ad.userDisplayName,
				ad.tailnetName,
				ad.tailscaleStableId,
				ad.tailscaleNodeKey,
				ad.tailscaleUserLogin,
				ad.meshUrl,
				JSON.stringify(ad.programs),
				JSON.stringify(ad.mounts),
				online ? 1 : 0,
				ad.observedAt,
				ad.createdAt,
			);
			const stored = selectPeerByNodeStmt.get(
				ad.nodeId,
			) as unknown as RawPeerRow;
			return decodePeerRow(stored);
		},

		setPeerOnline(nodeId: string, online: boolean, observedAt?: string): void {
			setPeerOnlineStmt.run(online ? 1 : 0, observedAt ?? null, nodeId);
		},

		revokePeerByMachineId(machineId: MachineId): boolean {
			const result = revokePeerStmt.run(machineId);
			return Number(result.changes) > 0;
		},

		listPeers(options?: {
			readonly includeRevoked?: boolean;
		}): readonly StoredMeshPeer[] {
			const rows = (options?.includeRevoked === true
				? selectPeersStmt.all()
				: selectActivePeersStmt.all()) as unknown as readonly RawPeerRow[];
			return rows.map(decodePeerRow);
		},

		getPeerByNodeId(targetNodeId: string): StoredMeshPeer | undefined {
			const row = selectPeerByNodeStmt.get(targetNodeId) as
				| RawPeerRow
				| undefined;
			return row === undefined ? undefined : decodePeerRow(row);
		},

		getPeerByMachineId(machineId: MachineId): StoredMeshPeer | undefined {
			const row = selectPeerByMachineStmt.get(machineId) as
				| RawPeerRow
				| undefined;
			return row === undefined ? undefined : decodePeerRow(row);
		},

		putBlob(
			bytes: Uint8Array,
			mediaType: string,
			filename?: string,
		): StoredBlobMeta {
			const sha256 = createHash("sha256").update(bytes).digest("hex") as Sha256;
			const targetPath = blobPathFor(blobsDir, sha256);
			const prefixDir = join(blobsDir, sha256.slice(0, 2));
			mkdirSync(prefixDir, { recursive: true });
			if (!existsSync(targetPath)) {
				const tempPath = `${targetPath}.${randomBytes(6).toString("hex")}.tmp`;
				try {
					writeFileSync(tempPath, bytes, { mode: 0o600 });
					renameSync(tempPath, targetPath);
				} catch (error) {
					try {
						unlinkSync(tempPath);
					} catch (cleanupError) {
						void cleanupError;
					}
					throw error;
				}
			}
			const createdAt = new Date().toISOString();
			insertBlobStmt.run(
				sha256,
				mediaType,
				bytes.byteLength,
				filename ?? null,
				createdAt,
			);
			const row = selectBlobStmt.get(sha256) as unknown as RawBlobRow;
			return {
				sha256: row.sha256 as Sha256,
				mediaType: row.media_type,
				bytes: row.bytes,
				filename: row.filename,
				createdAt: row.created_at,
			};
		},

		hasBlob,

		getBlob(
			sha256: string,
		):
			| { readonly meta: StoredBlobMeta; readonly bytes: Uint8Array }
			| undefined {
			if (!sha256Pattern.test(sha256)) {
				return undefined;
			}
			const row = selectBlobStmt.get(sha256) as RawBlobRow | undefined;
			const targetPath = blobPathFor(blobsDir, sha256);
			if (row === undefined || !existsSync(targetPath)) {
				return undefined;
			}
			const bytes = readFileSync(targetPath);
			return {
				meta: {
					sha256: row.sha256 as Sha256,
					mediaType: row.media_type,
					bytes: row.bytes,
					filename: row.filename,
					createdAt: row.created_at,
				},
				bytes,
			};
		},

		putImage(record: StoredImageRecord): void {
			upsertImageStmt.run(
				record.imageId,
				record.deliveryId,
				record.sha256,
				record.mediaType,
				record.filename,
				record.bytes,
				record.uploadedBy,
				record.createdAt,
			);
		},

		getImage(
			deliveryId: DeliveryId,
			imageId: ImageId,
		): StoredImageRecord | undefined {
			const row = selectImageStmt.get(deliveryId, imageId) as
				| RawImageRow
				| undefined;
			if (row === undefined) {
				return undefined;
			}
			return {
				imageId: row.image_id as ImageId,
				deliveryId: row.delivery_id as DeliveryId,
				sha256: row.sha256 as Sha256,
				mediaType: row.media_type as AttachmentMediaType,
				filename: row.filename,
				bytes: row.bytes,
				uploadedBy: row.uploaded_by as UserId,
				createdAt: row.created_at,
			};
		},

		deleteImage(deliveryId: DeliveryId, imageId: ImageId): boolean {
			const result = deleteImageStmt.run(deliveryId, imageId);
			return Number(result.changes) > 0;
		},

		claimRunLocally(runId: RunId, deliveryId: DeliveryId): boolean {
			const result = insertRunClaimStmt.run(
				runId,
				deliveryId,
				new Date().toISOString(),
			);
			return Number(result.changes) > 0;
		},

		markRunClaimFinished(runId: RunId): void {
			markRunClaimFinishedStmt.run(new Date().toISOString(), runId);
		},

		isRunClaimedLocally(runId: RunId): boolean {
			return selectRunClaimStmt.get(runId) !== undefined;
		},

		createInvite(invite: Omit<StoredMeshInvite, "usedAt">): StoredMeshInvite {
			insertInviteStmt.run(
				invite.token,
				invite.deliveryId,
				invite.deliveryTitle,
				invite.inviterName,
				invite.email,
				invite.createdAt,
				invite.expiresAt,
			);
			return { ...invite, usedAt: null };
		},

		getInvite(token: InviteToken): StoredMeshInvite | undefined {
			const row = selectInviteStmt.get(token) as RawInviteRow | undefined;
			if (row === undefined) {
				return undefined;
			}
			return {
				token: row.token as InviteToken,
				deliveryId: row.delivery_id as DeliveryId,
				deliveryTitle: row.delivery_title,
				inviterName: row.inviter_name,
				email: row.email,
				createdAt: row.created_at,
				expiresAt: row.expires_at,
				usedAt: row.used_at,
			};
		},

		markInviteUsed(token: InviteToken): boolean {
			const result = markInviteUsedStmt.run(new Date().toISOString(), token);
			return Number(result.changes) > 0;
		},

		close(): void {
			db.close();
		},
	};
}
