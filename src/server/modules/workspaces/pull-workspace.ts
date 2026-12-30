import type { ArtifactId } from "../../../../packages/contract/src/ids.ts";
import type { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
import { cleanInboxArtifacts } from "../../../runtime/chat-assets.ts";
import {
	isGitRepository,
	isInGitRepository,
	outsideGitRepositories,
} from "../../../runtime/git-repositories.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	resolveArtifactStagingPaths,
	scanWorkspaceFiles,
} from "../../../runtime/workspace.ts";
import { type ObjectStore, sha256OfBytes } from "../images/index.ts";
import {
	deletePulledFile,
	entryAt,
	isSafeDeskPath,
	readSyncedManifest,
	type SyncedManifestState,
	safePathWithin,
	setDeskFileExecutable,
	writeDeskFile,
	writeSyncedManifest,
} from "./desk-files.ts";
import { isFileRoomArtifactRow, type WorkspaceRecord } from "./rows.ts";
import { withServerWorkspaceLock } from "./server-workspace-lock.ts";
import type { WorkspacesStore } from "./store.ts";
import {
	assertSyncActive,
	assertSyncNotAborted,
	type SyncGuard,
} from "./sync-guard.ts";
import {
	WorkspaceBlobUnavailableError,
	WorkspaceUnsafeDestinationError,
} from "./workspace-errors.ts";

interface PullTarget extends SyncGuard {
	readonly objectStore: ObjectStore;
	readonly workspace: WorkspaceRecord;
	readonly executionWs: ExecutionWorkspace;
}

export interface PullServerWorkspaceInput extends PullTarget {
	readonly store: WorkspacesStore;
	readonly pullDesk?: boolean;
	// Leaves files alone that a push still has to bring to the room. Without it,
	// the room's files replace them.
	readonly keepUnsent?: boolean;
	readonly pullArtifacts?: "latest" | readonly ArtifactId[] | false;
}

export async function pullServerWorkspace({
	store,
	pullDesk = true,
	keepUnsent = false,
	pullArtifacts = "latest",
	...target
}: PullServerWorkspaceInput): Promise<void> {
	const { workspace, executionWs } = target;
	await withServerWorkspaceLock(executionWs.rootPath, async () => {
		await assertSyncActive(target);
		ensureExecutionWorkspace(executionWs);

		const previous = readSyncedManifest(executionWs);
		const keepsDesk =
			keepUnsent &&
			previous?.unsent === true &&
			previous.revision === workspace.remoteRevision;
		if (isGitRepository(executionWs.rootPath)) {
			// Nothing in a repository syncs. What changes here meanwhile still has to
			// reach the room once this directory is no longer one.
			if (previous !== undefined) {
				writeSyncedManifest(executionWs, { ...previous, unsent: true });
			}
		} else if (pullDesk && !keepsDesk) {
			await pullDeskFiles(target, previous);
		}
		if (pullArtifacts !== false) {
			await stageInbox(target, store, pullArtifacts);
		}
	});
}

async function pullDeskFiles(
	target: PullTarget,
	previous: SyncedManifestState | undefined,
): Promise<void> {
	const { objectStore, workspace, executionWs, signal } = target;
	const { rootPath } = executionWs;
	const remoteEntries = outsideGitRepositories(
		rootPath,
		workspace.manifest,
	).filter((entry) => isSafeDeskPath(entry.path));
	const manifestPaths = new Set(remoteEntries.map((entry) => entry.path));

	// Remove only obsolete previously synced paths (preserving untracked local
	// drafts from pushDesk: false, cancelled, or failed runs) before
	// materializing replacements.
	for (const stalePath of previous?.paths ?? []) {
		assertSyncNotAborted(signal);
		if (
			!manifestPaths.has(stalePath) &&
			isSafeDeskPath(stalePath) &&
			!isInGitRepository(rootPath, stalePath)
		) {
			deletePulledFile(rootPath, stalePath);
		}
	}

	const localByPath = new Map(
		scanWorkspaceFiles(rootPath).map((file) => [file.path, file]),
	);
	for (const entry of remoteEntries) {
		assertSyncNotAborted(signal);
		const existing = localByPath.get(entry.path);
		const wantExecutable = entry.executable === true;
		if (existing !== undefined && existing.sha256 === entry.sha256) {
			if (existing.executable !== wantExecutable) {
				setDeskFileExecutable(executionWs, entry.path, wantExecutable);
			}
			continue;
		}
		if (safePathWithin(rootPath, entry.path) === undefined) {
			throw new WorkspaceUnsafeDestinationError(entry.path);
		}
		const bytes = await readVerified(target, {
			objectKey: objectStore.workspaceBlobKey(workspace.id, entry.sha256),
			name: entry.path,
			sha256: entry.sha256,
		});
		writeDeskFile(executionWs, rootPath, entry.path, bytes, wantExecutable);
	}

	await assertSyncActive(target);
	writeSyncedManifest(executionWs, {
		revision: workspace.remoteRevision,
		paths: [...manifestPaths],
	});
}

async function stageInbox(
	target: PullTarget,
	store: WorkspacesStore,
	wanted: "latest" | readonly ArtifactId[],
): Promise<void> {
	const { workspace, executionWs, signal } = target;
	const { rootPath, inboxPath } = executionWs;
	await assertSyncActive(target);
	const inbox = entryAt(inboxPath);
	if (
		entryAt(rootPath) !== "directory" ||
		(inbox !== "directory" && inbox !== "missing")
	) {
		throw new WorkspaceUnsafeDestinationError("inbox");
	}
	cleanInboxArtifacts(inboxPath);

	const rows =
		wanted === "latest"
			? await store.latestRoomArtifacts(workspace.deliveryId)
			: (
					await Promise.all(
						wanted.map((artifactId) =>
							store.roomArtifact(workspace.deliveryId, artifactId),
						),
					)
				).filter((row) => row !== undefined && isFileRoomArtifactRow(row));

	for (const { artifact, stagePath } of resolveArtifactStagingPaths(rows)) {
		assertSyncNotAborted(signal);
		if (safePathWithin(inboxPath, stagePath) === undefined) {
			throw new WorkspaceUnsafeDestinationError(stagePath);
		}
		const bytes = await readVerified(target, artifact);
		writeDeskFile(executionWs, inboxPath, stagePath, bytes);
	}
}

async function readVerified(
	{ objectStore, signal }: PullTarget,
	{
		objectKey,
		name,
		sha256,
	}: { objectKey: string; name: string; sha256: Sha256 },
): Promise<Uint8Array> {
	const bytes = await objectStore.readObject(objectKey);
	assertSyncNotAborted(signal);
	if (bytes === undefined) {
		throw new WorkspaceBlobUnavailableError(name, "missing");
	}
	if (sha256OfBytes(bytes) !== sha256) {
		throw new WorkspaceBlobUnavailableError(name, "corrupted");
	}
	return bytes;
}
