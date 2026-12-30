import { createHash } from "node:crypto";
import type { EventBody } from "../../../../packages/contract/src/events.ts";
import {
	ArtifactId,
	type DeliveryId,
	type MemberId,
	newId,
	type RunId,
	type WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	cleanArtifactName,
	type RoomArtifact,
	type Sha256,
} from "../../../../packages/contract/src/workspaces.ts";
import { type ObjectStore, sha256OfBytes } from "../images/index.ts";
import type { Rooms, Seat } from "../rooms/index.ts";
import { isFileRoomArtifactRow, type RoomArtifactRowRecord } from "./rows.ts";
import type { WorkspacesStore } from "./store.ts";
import {
	assertSyncActive,
	assertSyncNotAborted,
	type SyncGuard,
} from "./sync-guard.ts";
import { WorkspaceIdempotencyConflictError } from "./workspace-errors.ts";

// Runs the work in one transaction of a room, or returns undefined when the
// delivery has no room.
export type RoomTransactionRunner = <T>(
	work: (
		append: (events: readonly EventBody[]) => Promise<unknown>,
	) => Promise<T>,
) => Promise<T | undefined>;

export function roomTransaction(room: Seat["room"]): RoomTransactionRunner {
	return (work) =>
		room.transaction(() => work((events) => room.append(events)));
}

export function deliveryTransaction(
	rooms: Pick<Rooms, "withRoom">,
	deliveryId: DeliveryId,
): RoomTransactionRunner {
	return (work) =>
		rooms.withRoom(deliveryId, (room) => roomTransaction(room)(work));
}

export function deterministicArtifactId(
	deliveryId: DeliveryId,
	workspaceId: WorkspaceId | null,
	idempotencyKey: string,
): ArtifactId {
	const digest = createHash("sha256")
		.update(`${deliveryId}\0${workspaceId ?? ""}\0${idempotencyKey}`)
		.digest();
	let suffix = "";
	for (let i = 0; i < 16; i += 1) {
		suffix += ((digest[i] ?? 0) % 36).toString(36);
	}
	return ArtifactId.parse(`art_${suffix}`);
}

export function artifactRowToRoomArtifact(
	row: RoomArtifactRowRecord,
): RoomArtifact {
	return {
		id: row.id,
		lineageKey: row.lineageKey,
		name: row.name,
		version: row.version,
		parentArtifactId: row.parentArtifactId,
		source: row.source,
		createdBy: row.createdBy,
		runId: row.runId,
		workspaceId: row.workspaceId,
		...(row.summary === undefined ? {} : { summary: row.summary }),
	};
}

interface ArtifactContent {
	readonly workspaceId: WorkspaceId | null;
	readonly name: ArtifactName;
	readonly sha256: Sha256;
}

function sameArtifact(
	existing: RoomArtifactRowRecord,
	{ workspaceId, name, sha256 }: ArtifactContent,
): RoomArtifact {
	if (
		!isFileRoomArtifactRow(existing) ||
		existing.workspaceId !== workspaceId ||
		existing.name !== name ||
		existing.sha256 !== sha256
	) {
		throw new WorkspaceIdempotencyConflictError();
	}
	return artifactRowToRoomArtifact(existing);
}

export interface CommitRoomArtifactInput extends ArtifactContent, SyncGuard {
	readonly store: WorkspacesStore;
	readonly inTransaction: RoomTransactionRunner;
	readonly id: ArtifactId;
	readonly deliveryId: DeliveryId;
	readonly mediaType: string;
	readonly bytes: number;
	readonly objectKey: string;
	readonly createdBy: MemberId;
	readonly runId: RunId | null;
	readonly summary?: string;
	readonly createdAt: string;
}

// Publishes stored bytes. An id that the room knows already belongs to an
// earlier try: then nothing is written, and no artifact points to `objectKey`.
export async function commitRoomArtifact({
	store,
	inTransaction,
	signal,
	assertActive,
	summary,
	...content
}: CommitRoomArtifactInput): Promise<{
	artifact: RoomArtifact;
	isNew: boolean;
}> {
	const committed = await inTransaction(async (append) => {
		await assertSyncActive({ signal, assertActive });
		const existing = await store.roomArtifact(content.deliveryId, content.id);
		if (existing !== undefined) {
			return { artifact: sameArtifact(existing, content), isNew: false };
		}
		const trimmedSummary = summary?.trim() ?? "";
		const row = await store.insertRoomArtifact({
			...content,
			lineageKey: content.name,
			...(trimmedSummary === "" ? {} : { summary: trimmedSummary }),
		});
		const artifact = artifactRowToRoomArtifact(row);
		await append([{ kind: "artifact.published", artifact }]);
		return { artifact, isNew: true };
	});
	if (committed === undefined) {
		throw new Error("Delivery room not found while publishing artifact.");
	}
	return committed;
}

export interface PublishRoomArtifactInput extends SyncGuard {
	readonly store: WorkspacesStore;
	readonly objectStore: ObjectStore;
	readonly append: (events: readonly EventBody[]) => Promise<unknown>;
	readonly inTransaction?: RoomTransactionRunner;
	readonly idempotencyKey?: string;
	readonly deliveryId: DeliveryId;
	readonly name: string;
	readonly mediaType: string;
	readonly bytes: Uint8Array;
	readonly createdBy: MemberId;
	readonly runId: RunId | null;
	readonly workspaceId: WorkspaceId | null;
	readonly summary?: string;
	readonly nowIso: string;
}

export async function publishRoomArtifact({
	store,
	objectStore,
	append,
	inTransaction,
	signal,
	assertActive,
	idempotencyKey,
	deliveryId,
	name,
	mediaType,
	bytes,
	createdBy,
	runId,
	workspaceId,
	summary,
	nowIso,
}: PublishRoomArtifactInput): Promise<RoomArtifact> {
	await assertSyncActive({ signal, assertActive });
	const cleanName = ArtifactName.parse(cleanArtifactName(name));
	const resolvedMediaType =
		mediaType.trim() === "" ? "application/octet-stream" : mediaType.trim();
	const sha256 = sha256OfBytes(bytes);
	let id = newId.artifact();
	// Tries with one key share the artifact but never an object, so that a try
	// that loses cannot delete what the winner published.
	const objectKey = objectStore.artifactKey(deliveryId, id);
	if (idempotencyKey !== undefined) {
		id = deterministicArtifactId(deliveryId, workspaceId, idempotencyKey);
		const existing = await store.roomArtifact(deliveryId, id);
		if (existing !== undefined) {
			return sameArtifact(existing, { workspaceId, name: cleanName, sha256 });
		}
	}
	await objectStore.putObject(objectKey, bytes, resolvedMediaType);
	let isObjectUsed = false;
	try {
		assertSyncNotAborted(signal);
		const { artifact, isNew } = await commitRoomArtifact({
			store,
			inTransaction:
				inTransaction ??
				((work) => store.transaction(deliveryId, () => work(append))),
			signal,
			assertActive,
			id,
			deliveryId,
			workspaceId,
			name: cleanName,
			mediaType: resolvedMediaType,
			bytes: bytes.byteLength,
			sha256,
			objectKey,
			createdBy,
			runId,
			summary,
			createdAt: nowIso,
		});
		isObjectUsed = isNew;
		return artifact;
	} finally {
		if (!isObjectUsed) {
			await objectStore.deleteObject(objectKey).catch(() => undefined);
		}
	}
}
