import { existsSync } from "node:fs";
import type { EventBody } from "../../../../packages/contract/src/events.ts";
import type {
	MemberId,
	RunId,
	WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	RoomArtifact,
	WorkspaceFileEntry,
} from "../../../../packages/contract/src/workspaces.ts";
import { isGitRepository } from "../../../runtime/git-repositories.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	scanOutboxFilesChecked,
	scanWorkspaceFilesChecked,
	WorkspaceScanLimitError,
	type WorkspaceScanOptions,
} from "../../../runtime/workspace.ts";
import type { ObjectStore } from "../images/index.ts";
import {
	deleteDeskFileIfUnchanged,
	readDeskFile,
	readSyncedManifest,
	type SyncedManifestState,
	writeSyncedManifest,
} from "./desk-files.ts";
import {
	publishRoomArtifact,
	type RoomTransactionRunner,
} from "./room-artifacts.ts";
import type { WorkspaceRecord } from "./rows.ts";
import { withServerWorkspaceLock } from "./server-workspace-lock.ts";
import type { WorkspacesStore } from "./store.ts";
import { workspaceUpdatedEvent } from "./sync-errors.ts";
import {
	assertSyncActive,
	assertSyncNotAborted,
	type SyncGuard,
} from "./sync-guard.ts";
import {
	WorkspaceFileChangedError,
	WorkspaceManifestConflictError,
	WorkspaceNotInitializedError,
} from "./workspace-errors.ts";

export interface PushServerWorkspaceInput extends SyncGuard {
	readonly store: WorkspacesStore;
	readonly objectStore: ObjectStore;
	readonly append: (events: readonly EventBody[]) => Promise<unknown>;
	readonly inTransaction?: RoomTransactionRunner;
	readonly syncId?: WorkspaceSyncId;
	readonly workspace: WorkspaceRecord;
	readonly executionWs: ExecutionWorkspace;
	readonly agentId: MemberId;
	readonly runId: RunId | null;
	readonly publishOutbox: boolean;
	readonly pushDesk: boolean;
	readonly forceCommit?: boolean;
	readonly scanOptions?: WorkspaceScanOptions;
	readonly nowIso: string;
}

// The returned workspace is the one passed in, unless this push committed a
// new revision and told the room.
export async function publishOutboxAndPushServerWorkspace(
	input: PushServerWorkspaceInput,
): Promise<{ published: RoomArtifact[]; workspace: WorkspaceRecord }> {
	const { workspace, executionWs } = input;
	const { rootPath } = executionWs;
	return withServerWorkspaceLock(rootPath, async () => {
		await assertSyncActive(input);
		const hadLocalRoot = existsSync(rootPath);
		// Nothing in a repository syncs. An empty manifest would say its files
		// were deleted.
		const pushDesk = input.pushDesk && !isGitRepository(rootPath);
		const previous = hadLocalRoot ? readSyncedManifest(executionWs) : undefined;
		// This refuses BEFORE an empty root directory is created or an outbox
		// artifact is published, so that a stale worker cannot clobber a newer
		// revision.
		const isCommitted = pushDesk && isDeskCommitted(input, previous);
		if (!hadLocalRoot && !pushDesk) return { published: [], workspace };
		ensureExecutionWorkspace(executionWs);
		if (input.pushDesk && previous !== undefined) {
			writeSyncedManifest(executionWs, { ...previous, unsent: true });
		}
		const published = input.publishOutbox
			? await publishOutboxFiles(input)
			: [];
		return {
			published,
			workspace: pushDesk ? await pushDeskFiles(input, isCommitted) : workspace,
		};
	});
}

function transactionOf({
	store,
	append,
	inTransaction,
	workspace,
}: PushServerWorkspaceInput): RoomTransactionRunner {
	return (
		inTransaction ??
		((work) => store.transaction(workspace.deliveryId, () => work(append)))
	);
}

function scanDesk({ executionWs, scanOptions }: PushServerWorkspaceInput) {
	const { files, truncated } = scanWorkspaceFilesChecked(
		executionWs.rootPath,
		scanOptions,
	);
	const entries = files.map(
		({ path, bytes, sha256, mediaType, executable }): WorkspaceFileEntry => ({
			path,
			bytes,
			sha256,
			mediaType,
			...(executable ? { executable: true } : {}),
		}),
	);
	return { entries, truncated };
}

// A push from a desk that is not at the room's revision would delete what others
// added since, so that is refused. Yet the desk may equal the room's files: then
// an earlier push committed them and stopped before it wrote that down.
function isDeskCommitted(
	input: PushServerWorkspaceInput,
	previous: SyncedManifestState | undefined,
): boolean {
	const { workspace } = input;
	if (
		workspace.remoteRevision === 0 ||
		previous?.revision === workspace.remoteRevision
	) {
		return false;
	}
	const { entries, truncated } = scanDesk(input);
	const mayBeBlank = previous !== undefined;
	if (
		truncated === null &&
		(mayBeBlank || entries.length > 0) &&
		areManifestsEqual(workspace.manifest, entries)
	) {
		return true;
	}
	throw previous === undefined
		? new WorkspaceNotInitializedError(workspace.id)
		: new WorkspaceManifestConflictError(
				workspace.id,
				previous.revision,
				workspace.remoteRevision,
			);
}

function areManifestsEqual(
	left: readonly WorkspaceFileEntry[],
	right: readonly WorkspaceFileEntry[],
): boolean {
	return (
		left.length === right.length &&
		left.every((a, index) => {
			const b = right[index];
			return (
				a.path === b?.path &&
				a.sha256 === b.sha256 &&
				a.bytes === b.bytes &&
				a.mediaType === b.mediaType &&
				(a.executable === true) === (b.executable === true)
			);
		})
	);
}

function idempotencyKeyOf(
	{ syncId, runId }: PushServerWorkspaceInput,
	file: string,
): string | undefined {
	if (syncId !== undefined) return `server-sync:${syncId}:${file}`;
	return runId === null ? undefined : `server-run:${runId}:${file}`;
}

async function publishOutboxFiles(
	input: PushServerWorkspaceInput,
): Promise<RoomArtifact[]> {
	const { workspace, executionWs, signal } = input;
	const { outboxPath } = executionWs;
	const { files, truncated } = scanOutboxFilesChecked(outboxPath);
	if (truncated !== null) throw new WorkspaceScanLimitError(truncated);
	const published: RoomArtifact[] = [];
	for (const file of files) {
		assertSyncNotAborted(signal);
		const before = readDeskFile(executionWs, outboxPath, file.path);
		if (before === undefined) continue;
		published.push(
			await publishRoomArtifact({
				store: input.store,
				objectStore: input.objectStore,
				append: input.append,
				inTransaction: input.inTransaction,
				signal,
				assertActive: input.assertActive,
				idempotencyKey: idempotencyKeyOf(
					input,
					`${file.path}:${before.sha256}`,
				),
				deliveryId: workspace.deliveryId,
				name: file.path,
				mediaType: file.mediaType,
				bytes: before.bytes,
				createdBy: input.agentId,
				runId: input.runId,
				workspaceId: workspace.id,
				nowIso: input.nowIso,
			}),
		);
		if (!signal?.aborted) {
			deleteDeskFileIfUnchanged(executionWs, outboxPath, file.path, before);
		}
	}
	return published;
}

async function pushDeskFiles(
	input: PushServerWorkspaceInput,
	isCommitted: boolean,
): Promise<WorkspaceRecord> {
	const { workspace, executionWs, signal, forceCommit = false } = input;
	assertSyncNotAborted(signal);
	const { entries, truncated } = scanDesk(input);
	if (truncated !== null) throw new WorkspaceScanLimitError(truncated);
	await uploadMissingBlobs(input, entries);
	const isChanged = !areManifestsEqual(workspace.manifest, entries);
	const current =
		isChanged || (forceCommit && !isCommitted)
			? await commitDesk(input, entries)
			: workspace;
	await assertSyncActive(input);
	writeSyncedManifest(executionWs, {
		revision: current.remoteRevision,
		paths: current.manifest.map((entry) => entry.path),
	});
	return current;
}

async function uploadMissingBlobs(
	input: PushServerWorkspaceInput,
	entries: readonly WorkspaceFileEntry[],
): Promise<void> {
	const { objectStore, workspace, executionWs, signal } = input;
	const knownShas = new Set(workspace.manifest.map((entry) => entry.sha256));
	await input.assertActive?.();
	for (const file of entries) {
		assertSyncNotAborted(signal);
		if (knownShas.has(file.sha256)) continue;
		const snapshot = readDeskFile(executionWs, executionWs.rootPath, file.path);
		if (snapshot?.size !== file.bytes || snapshot.sha256 !== file.sha256) {
			throw new WorkspaceFileChangedError(file.path);
		}
		await objectStore.putObject(
			objectStore.workspaceBlobKey(workspace.id, file.sha256),
			snapshot.bytes,
			file.mediaType,
		);
		assertSyncNotAborted(signal);
		knownShas.add(file.sha256);
	}
}

async function commitDesk(
	input: PushServerWorkspaceInput,
	files: WorkspaceFileEntry[],
): Promise<WorkspaceRecord> {
	const { store, workspace, signal } = input;
	assertSyncNotAborted(signal);
	const updated = await transactionOf(input)(async (append) => {
		assertSyncNotAborted(signal);
		// Commit manifest (locking workspaces) before assertActive (locking
		// workspace_syncs) to maintain global lock order:
		// workspaces -> workspace_syncs -> durable_runs. If assertActive
		// throws, the transaction rolls the manifest update back cleanly.
		const committed = await store.commitWorkspaceManifest({
			id: workspace.id,
			expectedRevision: workspace.remoteRevision,
			files,
			syncedAt: input.nowIso,
		});
		await input.assertActive?.();
		if (committed.ok) {
			await append([
				workspaceUpdatedEvent(committed.workspace, {
					lastSyncedAt: committed.workspace.lastSyncedAt,
					lastSyncError: null,
				}),
			]);
			return committed.workspace;
		}
		if (committed.kind === "conflict") {
			throw new WorkspaceManifestConflictError(
				workspace.id,
				workspace.remoteRevision,
				committed.currentRevision ?? 0,
			);
		}
		return undefined;
	});
	return updated ?? workspace;
}
