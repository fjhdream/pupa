import { existsSync } from "node:fs";
import { z } from "zod";
import type { RunId, WorkspaceId } from "../../packages/contract/src/ids.ts";
import {
	CreatedWorkspaceBlobUpload,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import {
	ArtifactName,
	artifactLimits,
	type Sha256,
	type WorkspaceFileEntry,
	WorkspaceManifest,
} from "../../packages/contract/src/workspaces.ts";
import {
	isGitRepository,
	isInGitRepository,
	namesGitInternals,
	outsideGitRepositories,
} from "../runtime/git-repositories.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	type LocalWorkspaceFile,
	materializeWorkspaceFile,
	readWorkspaceFileSnapshot,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
	setWorkspaceFileExecutable,
	WorkspaceScanLimitError,
	type WorkspaceScanOptions,
} from "../runtime/workspace.ts";
import {
	createSyncClient,
	runHeaders,
	type SyncClient,
	type SyncLink,
} from "./sync-requests.ts";
import {
	assertSafeDirectory,
	downloadFile,
	removeFile,
	safeTargetPath,
} from "./synced-files.ts";

interface DeskLink extends SyncLink {
	workspaceId: WorkspaceId;
	executionWs: ExecutionWorkspace;
}

export class WorkspaceDeskNotInitializedError extends Error {
	override name = "WorkspaceDeskNotInitializedError";

	constructor(workspaceId: WorkspaceId) {
		super(
			`Workspace "${workspaceId}" has not been pulled onto this machine yet; pull before pushing.`,
		);
	}
}

export class WorkspaceDeskStaleError extends Error {
	override name = "WorkspaceDeskStaleError";
	readonly localRevision: number;
	readonly remoteRevision: number;

	constructor(
		workspaceId: WorkspaceId,
		localRevision: number,
		remoteRevision: number,
	) {
		super(
			`Workspace "${workspaceId}" local cache is at revision ${localRevision}, behind remote revision ${remoteRevision}; pull before pushing.`,
		);
		this.localRevision = localRevision;
		this.remoteRevision = remoteRevision;
	}
}

const protectedDeskTopLevel = new Set([
	"node_modules",
	".pupa-scratch",
	"inbox",
	"outbox",
]);

const syncedManifestName = "synced-manifest.json";

const SyncedManifestState = z.object({
	revision: z.number().int().nonnegative(),
	paths: z.array(ArtifactName),
	// The files here may be newer than that revision.
	unsent: z.boolean().optional(),
});
type SyncedManifestState = z.infer<typeof SyncedManifestState>;

function isSafeDeskPath(relPath: string): boolean {
	const parsed = ArtifactName.safeParse(relPath);
	if (!parsed.success || parsed.data !== relPath) return false;
	const top = relPath.split("/")[0] ?? "";
	return !protectedDeskTopLevel.has(top) && !namesGitInternals(relPath);
}

function readSyncedManifest(
	executionWs: ExecutionWorkspace,
): SyncedManifestState | undefined {
	try {
		const snapshot = readWorkspaceFileSnapshot({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.scratchDir,
			relPath: syncedManifestName,
		});
		if (snapshot === undefined) return undefined;
		const raw = new TextDecoder().decode(snapshot.bytes);
		return SyncedManifestState.safeParse(JSON.parse(raw)).data;
	} catch {
		// Unreadable counts as never synced.
		return undefined;
	}
}

function writeSyncedManifest(
	executionWs: ExecutionWorkspace,
	state: SyncedManifestState,
): void {
	assertSafeDirectory(executionWs.rootPath);
	assertSafeDirectory(executionWs.scratchDir);
	const paths = [...new Set(state.paths)].sort();
	materializeWorkspaceFile({
		boundaryRoot: executionWs.rootPath,
		targetRoot: executionWs.scratchDir,
		relPath: syncedManifestName,
		bytes: new TextEncoder().encode(`${JSON.stringify({ ...state, paths })}\n`),
		modePolicy: "user",
	});
}

// Goes on the disk before the push starts, so it holds when the push fails or
// the program ends halfway. A finished push or pull takes it off again.
export function markDeskUnsent(executionWs: ExecutionWorkspace): void {
	const synced = readSyncedManifest(executionWs);
	if (synced === undefined) return;
	writeSyncedManifest(executionWs, { ...synced, unsent: true });
}

function toManifestEntries(
	files: readonly LocalWorkspaceFile[],
): WorkspaceFileEntry[] {
	return files.map(({ path, bytes, sha256, mediaType, executable }) => ({
		path,
		bytes,
		sha256,
		mediaType,
		...(executable ? { executable: true } : {}),
	}));
}

function sameFiles(
	left: readonly WorkspaceFileEntry[],
	right: readonly WorkspaceFileEntry[],
): boolean {
	const byPath = new Map(right.map((entry) => [entry.path, entry]));
	return (
		left.length === right.length &&
		left.every((a) => {
			const b = byPath.get(a.path);
			return (
				a.sha256 === b?.sha256 &&
				a.bytes === b.bytes &&
				a.mediaType === b.mediaType &&
				(a.executable === true) === (b.executable === true)
			);
		})
	);
}

export function sameLocalFiles(
	left: readonly LocalWorkspaceFile[],
	right: readonly LocalWorkspaceFile[],
): boolean {
	return sameFiles(left, right);
}

async function fetchManifest(
	client: SyncClient,
	workspaceId: WorkspaceId,
): Promise<WorkspaceManifest> {
	const response = await client.request(
		machinePaths.workspaceManifest(workspaceId),
		"Failed to fetch workspace manifest",
		{ method: "GET", requestClass: "sync-meta" },
	);
	return WorkspaceManifest.parse(await response.json());
}

export async function pullRemoteDesk({
	workspaceId,
	executionWs,
	keepUnsent = false,
	...link
}: DeskLink & {
	// Leaves files alone that a push still has to bring to the server. Without
	// it, the server's files replace them.
	keepUnsent?: boolean;
}): Promise<{ revision: number; downloaded: number; unsent: boolean }> {
	const { rootPath } = executionWs;
	const client = createSyncClient(link);
	ensureExecutionWorkspace(executionWs);
	assertSafeDirectory(rootPath);
	const manifest = await fetchManifest(client, workspaceId);
	const { revision } = manifest;
	// Nothing in a repository syncs. What changes here meanwhile still has to
	// reach the server once this directory is no longer one.
	if (isGitRepository(rootPath)) {
		markDeskUnsent(executionWs);
		return { revision, downloaded: 0, unsent: true };
	}
	const previous = readSyncedManifest(executionWs);
	if (
		keepUnsent &&
		previous?.unsent === true &&
		previous.revision === revision
	) {
		return { revision, downloaded: 0, unsent: true };
	}
	const remoteEntries = outsideGitRepositories(rootPath, manifest.files).filter(
		(entry) => isSafeDeskPath(entry.path),
	);
	const remotePaths = new Set(remoteEntries.map((entry) => entry.path));
	const tracked = new Set(previous?.paths);
	if (remoteEntries.some(({ path }) => !tracked.has(path))) {
		// A pull that stops halfway leaves files here. The next one removes those
		// the server has dropped only if this list names them. The old revision
		// stays, so nobody pushes half a pull.
		writeSyncedManifest(executionWs, {
			...(previous ?? { revision: 0 }),
			paths: [...tracked, ...remotePaths],
		});
	}

	// Remove obsolete tracked files and prune their empty parent directories
	// before materializing replacements so file<->directory transitions
	// (e.g. "foo" -> "foo/bar" and "foo/bar" -> "foo") succeed cleanly.
	for (const stalePath of previous?.paths ?? []) {
		if (
			remotePaths.has(stalePath) ||
			!isSafeDeskPath(stalePath) ||
			isInGitRepository(rootPath, stalePath)
		) {
			continue;
		}
		try {
			removeFile(safeTargetPath(rootPath, stalePath), rootPath);
		} catch {
			// Symlinked or inaccessible.
		}
	}

	const localByPath = new Map(
		scanWorkspaceFiles(rootPath).map((file) => [file.path, file]),
	);
	let downloaded = 0;
	for (const entry of remoteEntries) {
		const existing = localByPath.get(entry.path);
		const executable = entry.executable === true;
		if (existing?.sha256 === entry.sha256) {
			if (existing.executable !== executable) {
				setWorkspaceFileExecutable({
					boundaryRoot: rootPath,
					targetRoot: rootPath,
					relPath: entry.path,
					executable,
					modePolicy: "user",
				});
			}
			continue;
		}
		await downloadFile(client, {
			url:
				manifest.blobDownloadUrls?.[entry.sha256] ??
				machinePaths.downloadWorkspaceBlob(workspaceId, entry.sha256),
			sha256: entry.sha256,
			failure: `Failed to download workspace file "${entry.path}"`,
			mismatch: `SHA-256 mismatch while downloading "${entry.path}".`,
			boundaryRoot: rootPath,
			targetRoot: rootPath,
			relPath: entry.path,
			executable,
		});
		downloaded += 1;
	}

	writeSyncedManifest(executionWs, { revision, paths: [...remotePaths] });
	return { revision, downloaded, unsent: false };
}

// False when the server already held the file.
async function uploadBlob(
	client: SyncClient,
	workspaceId: WorkspaceId,
	{ path, sha256 }: LocalWorkspaceFile,
	bytes: Uint8Array,
): Promise<boolean> {
	const failure = `Failed to upload workspace file "${path}"`;
	const created = await client.openUpload(
		machinePaths.createWorkspaceBlobUpload(workspaceId, sha256),
		`Failed to initiate workspace file upload "${path}"`,
		{ bytes: bytes.byteLength },
		CreatedWorkspaceBlobUpload,
	);
	if (created?.stored === true) return false;
	if (created !== undefined && created.upload !== null) {
		await client.sendUpload(created.upload, failure, bytes);
		const completed = await client.postJson(
			machinePaths.completeWorkspaceBlobUpload(workspaceId, sha256),
			`Failed to complete workspace file upload "${path}"`,
			{},
		);
		await completed.body?.cancel();
		return true;
	}
	const uploaded = await client.request(
		machinePaths.uploadWorkspaceBlob(workspaceId, sha256),
		failure,
		{
			method: "PUT",
			headers: { "content-type": "application/octet-stream" },
			body: Uint8Array.from(bytes),
			requestClass: "blob-transfer",
		},
	);
	await uploaded.body?.cancel();
	return true;
}

export async function pushRemoteDesk({
	workspaceId,
	executionWs,
	runId,
	runEpoch,
	storedShas = new Set(),
	scanOptions,
	...link
}: DeskLink & {
	runId?: RunId;
	runEpoch?: number;
	// Blobs the server is known to hold. The push adds to it as it goes, so a
	// caller that retries with the same set resumes where the last one stopped.
	storedShas?: Set<Sha256>;
	scanOptions?: WorkspaceScanOptions;
}): Promise<{ revision: number; uploaded: number }> {
	const { rootPath } = executionWs;
	const client = createSyncClient(link);
	if (existsSync(rootPath)) assertSafeDirectory(rootPath);
	const previous = readSyncedManifest(executionWs);
	const scanned = scanWorkspaceFilesChecked(rootPath, scanOptions);
	if (scanned.truncated !== null) {
		throw new WorkspaceScanLimitError(scanned.truncated);
	}
	const files = toManifestEntries(scanned.files);
	const remote = await fetchManifest(client, workspaceId);
	// Nothing in a repository syncs. An empty manifest would say its files were
	// deleted, and every other computer would delete them too.
	if (isGitRepository(rootPath)) {
		return { revision: remote.revision, uploaded: 0 };
	}
	const pulledBefore = remote.revision === 0 || previous !== undefined;
	// The same files on both sides can also mean that an earlier push reached the
	// server and only its answer was lost.
	if ((pulledBefore || files.length > 0) && sameFiles(files, remote.files)) {
		writeSyncedManifest(executionWs, {
			revision: remote.revision,
			paths: files.map((file) => file.path),
		});
		return { revision: remote.revision, uploaded: 0 };
	}
	if (remote.revision > 0) {
		if (previous === undefined) {
			throw new WorkspaceDeskNotInitializedError(workspaceId);
		}
		if (previous.revision !== remote.revision) {
			throw new WorkspaceDeskStaleError(
				workspaceId,
				previous.revision,
				remote.revision,
			);
		}
	}

	const remoteShas = new Set(remote.files.map((file) => file.sha256));
	let uploaded = 0;
	for (const file of scanned.files) {
		if (remoteShas.has(file.sha256) || storedShas.has(file.sha256)) continue;
		const snapshot = readWorkspaceFileSnapshot({
			boundaryRoot: rootPath,
			targetRoot: rootPath,
			relPath: file.path,
			maxBytes: artifactLimits.maxBytes,
		});
		if (
			snapshot === undefined ||
			snapshot.size !== file.bytes ||
			snapshot.sha256 !== file.sha256
		) {
			throw new Error(`Workspace file "${file.path}" changed during push.`);
		}
		if (await uploadBlob(client, workspaceId, file, snapshot.bytes)) {
			uploaded += 1;
		}
		storedShas.add(file.sha256);
	}

	const response = await client.postJson(
		machinePaths.commitWorkspaceManifest(workspaceId),
		"Failed to commit workspace manifest",
		{ expectedRevision: remote.revision, files },
		runHeaders(runId, runEpoch),
	);
	const committed = WorkspaceManifest.parse(await response.json());
	writeSyncedManifest(executionWs, {
		revision: committed.revision,
		paths: committed.files.map((file) => file.path),
	});
	return { revision: committed.revision, uploaded };
}
