import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import type {
	AgentMember,
	EventBody,
} from "../../../../packages/contract/src/events.ts";
import {
	ArtifactId,
	type DeliveryId,
	type MemberId,
	newId,
	type RunId,
	type WorkspaceId,
	type WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	artifactLimits,
	cleanArtifactName,
	type RoomArtifact,
	Sha256,
	type WorkspaceFileEntry,
} from "../../../../packages/contract/src/workspaces.ts";
import { cleanInboxArtifacts } from "../../../runtime/chat-assets.ts";
import {
	isGitRepository,
	isInGitRepository,
	namesGitInternals,
	outsideGitRepositories,
} from "../../../runtime/git-repositories.ts";
import {
	deleteWorkspaceFileIfUnchanged,
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	materializeWorkspaceFile,
	type RegularFileSnapshot,
	readWorkspaceFileSnapshot,
	resolveArtifactStagingPaths,
	scanOutboxFilesChecked,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
	setWorkspaceFileExecutable,
	WorkspaceMaterializationError,
	WorkspaceScanLimitError,
	type WorkspaceScanOptions,
} from "../../../runtime/workspace.ts";
import type { ObjectStore } from "../images/index.ts";
import {
	type FileRoomArtifactRowRecord,
	isFileRoomArtifactRow,
	type RoomArtifactRowRecord,
	type WorkspaceRecord,
} from "./rows.ts";
import type { WorkspacesStore } from "./store.ts";

export class WorkspaceNotInitializedError extends Error {
	override name = "WorkspaceNotInitializedError";

	constructor(workspaceId: WorkspaceId) {
		super(
			`Server workspace "${workspaceId}" has not been pulled onto this worker yet; pull before pushing.`,
		);
	}
}

export class WorkspaceFileChangedError extends Error {
	override name = "WorkspaceFileChangedError";

	constructor(path: string) {
		super(`Workspace file "${path}" changed during push.`);
	}
}

export class WorkspaceSyncAbortedError extends Error {
	override name = "WorkspaceSyncAbortedError";

	constructor() {
		super("Workspace sync was aborted.");
	}
}

export class WorkspaceManifestConflictError extends Error {
	override name = "WorkspaceManifestConflictError";
	readonly expectedRevision: number;
	readonly currentRevision: number;

	constructor(
		workspaceId: WorkspaceId,
		expectedRevision: number,
		currentRevision: number,
	) {
		super(
			`Workspace "${workspaceId}" manifest conflict: expected revision ${expectedRevision}, current revision is ${currentRevision}.`,
		);
		this.expectedRevision = expectedRevision;
		this.currentRevision = currentRevision;
	}
}

export class WorkspaceBlobUnavailableError extends Error {
	override name = "WorkspaceBlobUnavailableError";

	constructor(path: string, reason: "missing" | "corrupted") {
		super(
			reason === "missing"
				? `Workspace file "${path}" could not be restored from storage.`
				: `Workspace file "${path}" failed SHA-256 verification when restoring from storage.`,
		);
	}
}

export class WorkspaceIdempotencyConflictError extends Error {
	override name = "WorkspaceIdempotencyConflictError";

	constructor() {
		super(
			"Artifact idempotency key was already committed with different content or path.",
		);
	}
}

export class WorkspaceUnsafeDestinationError extends Error {
	override name = "WorkspaceUnsafeDestinationError";

	constructor(path: string) {
		super(
			`Cannot restore workspace path "${path}": destination is a symlink, directory conflict, or outside workspace.`,
		);
	}
}

export const deterministicArtifactId = (
	deliveryId: DeliveryId,
	workspaceId: WorkspaceId | null,
	idempotencyKey: string,
): ArtifactId => {
	const digest = createHash("sha256")
		.update(`${deliveryId}\0${workspaceId ?? ""}\0${idempotencyKey}`)
		.digest();
	let suffix = "";
	for (let i = 0; i < 16; i += 1) {
		suffix += ((digest[i] ?? 0) % 36).toString(36);
	}
	return ArtifactId.parse(`art_${suffix}`);
};

const assertSyncNotAborted = (signal?: AbortSignal) => {
	if (signal?.aborted) {
		throw new WorkspaceSyncAbortedError();
	}
};

const sha256OfBytes = (bytes: Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(bytes).digest("hex"));

const serverWorkspaceLocks = new Map<string, Promise<void>>();
const heldServerWorkspaceLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export const withServerWorkspaceLock = async <T>(
	rootPath: string,
	work: () => Promise<T>,
): Promise<T> => {
	const key = resolve(rootPath);
	const held = heldServerWorkspaceLocks.getStore();
	if (held?.has(key)) {
		return await work();
	}
	const previous = serverWorkspaceLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolveGate) => {
		release = resolveGate;
	});
	const tail = previous.then(() => gate);
	serverWorkspaceLocks.set(key, tail);
	await previous;
	const nextHeld = new Set(held);
	nextHeld.add(key);
	try {
		return await heldServerWorkspaceLocks.run(nextHeld, work);
	} finally {
		release();
		if (serverWorkspaceLocks.get(key) === tail) {
			serverWorkspaceLocks.delete(key);
		}
	}
};

export const tryWithServerWorkspaceLock = async <T>(
	rootPath: string,
	work: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> => {
	const key = resolve(rootPath);
	const held = heldServerWorkspaceLocks.getStore();
	if (held?.has(key)) {
		return { acquired: true, value: await work() };
	}
	if (serverWorkspaceLocks.has(key)) {
		return { acquired: false };
	}
	let release!: () => void;
	const gate = new Promise<void>((resolveGate) => {
		release = resolveGate;
	});
	serverWorkspaceLocks.set(key, gate);
	const nextHeld = new Set(held);
	nextHeld.add(key);
	try {
		return {
			acquired: true,
			value: await heldServerWorkspaceLocks.run(nextHeld, work),
		};
	} finally {
		release();
		if (serverWorkspaceLocks.get(key) === gate) {
			serverWorkspaceLocks.delete(key);
		}
	}
};

export const serverWorkspaceRoot = (
	dataDir: string,
	workspaceId: WorkspaceId,
): string => join(dataDir, "workspaces", workspaceId);

export const artifactRowToRoomArtifact = (
	row: RoomArtifactRowRecord,
): RoomArtifact => ({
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
});

export const ensureWorkspaceRecord = async ({
	store,
	deliveryId,
	agent,
	nowIso,
}: {
	store: WorkspacesStore;
	deliveryId: DeliveryId;
	agent: AgentMember;
	nowIso: string;
}): Promise<WorkspaceRecord> => {
	const existing = await store.workspaceByMember(deliveryId, agent.id);
	if (existing !== undefined) return existing;
	const configured = agent.agent.workspace;
	const host = agent.agent.host;
	const record = {
		id: configured?.id ?? newId.workspace(),
		deliveryId,
		memberId: agent.id,
		hostKind: host.kind,
		machineId: host.kind === "machine" ? host.machineId : null,
		backing: configured?.backing ?? { kind: "remote-desk" as const },
		syncMode: configured?.syncMode ?? ("auto" as const),
		createdAt: nowIso,
		updatedAt: nowIso,
	};
	try {
		return await store.insertWorkspace(record);
	} catch (error) {
		const raced = await store.workspaceByMember(deliveryId, agent.id);
		if (raced !== undefined) return raced;
		throw error;
	}
};

const protectedDeskTopLevel = new Set([
	"node_modules",
	".pupa-scratch",
	"inbox",
	"outbox",
]);

const isSafeDeskPath = (relPath: ArtifactName): boolean => {
	const top = relPath.split("/")[0] ?? "";
	return !protectedDeskTopLevel.has(top) && !namesGitInternals(relPath);
};

const safePathWithin = (
	rootDir: string,
	relPath: ArtifactName,
): string | undefined => {
	const base = resolve(rootDir);
	try {
		const rootStat = lstatSync(base);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			return undefined;
		}
	} catch {
		return undefined;
	}
	const target = resolve(base, relPath);
	if (!target.startsWith(`${base}${sep}`)) return undefined;
	const segments = relPath.split("/");
	let current = base;
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index] ?? "";
		current = join(current, segment);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(current);
		} catch (error) {
			const code =
				error instanceof Error && "code" in error ? error.code : undefined;
			if (code === "ENOENT") break;
			return undefined;
		}
		if (stat.isSymbolicLink()) return undefined;
		const isLast = index === segments.length - 1;
		if (!isLast && !stat.isDirectory()) return undefined;
		if (isLast && stat.isDirectory()) return undefined;
	}
	return target;
};

const SyncedManifestState = z.object({
	revision: z.number().int().nonnegative(),
	paths: z.array(ArtifactName),
	// The files here may be newer than that revision.
	unsent: z.boolean().optional(),
});

const readSyncedManifest = (
	executionWs: ExecutionWorkspace,
): z.infer<typeof SyncedManifestState> | undefined => {
	try {
		const snapshot = readWorkspaceFileSnapshot({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.scratchDir,
			relPath: "synced-manifest.json",
		});
		if (snapshot === undefined) return undefined;
		const parsed = SyncedManifestState.safeParse(
			JSON.parse(new TextDecoder().decode(snapshot.bytes)),
		);
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
};

const writeSyncedManifest = (
	executionWs: ExecutionWorkspace,
	state: {
		revision: number;
		paths: readonly ArtifactName[];
		unsent?: boolean;
	},
) => {
	const scratchRoot = resolve(executionWs.scratchDir);
	try {
		const stat = lstatSync(scratchRoot);
		if (stat.isSymbolicLink() || !stat.isDirectory()) return;
	} catch {
		mkdirSync(scratchRoot, { recursive: true });
	}
	const uniquePaths = [...new Set(state.paths)].sort();
	try {
		materializeWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot: scratchRoot,
			relPath: "synced-manifest.json",
			bytes: new TextEncoder().encode(
				`${JSON.stringify({ ...state, paths: uniquePaths })}\n`,
			),
			modePolicy: "private",
		});
	} catch (error) {
		if (error instanceof WorkspaceMaterializationError) return;
		throw error;
	}
};

const writeFileWithinServerWorkspace = (
	executionWs: ExecutionWorkspace,
	targetRoot: string,
	relPath: ArtifactName,
	bytes: Uint8Array,
	executable = false,
) => {
	try {
		materializeWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot,
			relPath,
			bytes,
			modePolicy: "private",
			executable,
		});
	} catch (error) {
		if (error instanceof WorkspaceMaterializationError) {
			throw new WorkspaceUnsafeDestinationError(relPath);
		}
		throw error;
	}
};

const readFileWithinServerWorkspace = (
	executionWs: ExecutionWorkspace,
	targetRoot: string,
	relPath: ArtifactName,
): RegularFileSnapshot | undefined => {
	try {
		return readWorkspaceFileSnapshot({
			boundaryRoot: executionWs.rootPath,
			targetRoot,
			relPath,
			maxBytes: artifactLimits.maxBytes,
		});
	} catch (error) {
		if (error instanceof WorkspaceMaterializationError) {
			throw new WorkspaceUnsafeDestinationError(relPath);
		}
		throw error;
	}
};

const deleteFileWithinServerWorkspaceIfUnchanged = (
	executionWs: ExecutionWorkspace,
	targetRoot: string,
	relPath: ArtifactName,
	expected: RegularFileSnapshot,
): boolean => {
	try {
		return deleteWorkspaceFileIfUnchanged({
			boundaryRoot: executionWs.rootPath,
			targetRoot,
			relPath,
			expected,
			maxBytes: artifactLimits.maxBytes,
		});
	} catch (error) {
		if (error instanceof WorkspaceMaterializationError) {
			throw new WorkspaceUnsafeDestinationError(relPath);
		}
		throw error;
	}
};

const applyExecutableBit = (
	executionWs: ExecutionWorkspace,
	executable: boolean,
	relPath: ArtifactName,
) => {
	try {
		setWorkspaceFileExecutable({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.rootPath,
			relPath,
			executable,
			modePolicy: "private",
		});
	} catch (error) {
		if (error instanceof WorkspaceMaterializationError) {
			throw new WorkspaceUnsafeDestinationError(relPath);
		}
		throw error;
	}
};

const pruneEmptyParents = (stopAt: string, startDir: string) => {
	const boundary = resolve(stopAt);
	let current = resolve(startDir);
	while (current !== boundary && current.startsWith(`${boundary}${sep}`)) {
		try {
			if (readdirSync(current).length > 0) break;
			rmdirSync(current);
		} catch {
			break;
		}
		current = dirname(current);
	}
};

const manifestsEqual = (
	left: readonly WorkspaceFileEntry[],
	right: readonly WorkspaceFileEntry[],
): boolean => {
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i += 1) {
		const a = left[i];
		const b = right[i];
		if (
			a === undefined ||
			b === undefined ||
			a.path !== b.path ||
			a.sha256 !== b.sha256 ||
			a.bytes !== b.bytes ||
			a.mediaType !== b.mediaType ||
			(a.executable === true) !== (b.executable === true)
		) {
			return false;
		}
	}
	return true;
};

export type RoomTransactionRunner = <T>(
	work: (
		append: (events: readonly EventBody[]) => Promise<unknown>,
	) => Promise<T>,
) => Promise<T | undefined>;

export const publishRoomArtifact = async ({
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
}: {
	store: WorkspacesStore;
	objectStore: ObjectStore;
	append: (events: readonly EventBody[]) => Promise<unknown>;
	inTransaction?: RoomTransactionRunner;
	signal?: AbortSignal;
	assertActive?: () => Promise<void>;
	idempotencyKey?: string;
	deliveryId: DeliveryId;
	name: string;
	mediaType: string;
	bytes: Uint8Array;
	createdBy: MemberId;
	runId: RunId | null;
	workspaceId: WorkspaceId | null;
	summary?: string;
	nowIso: string;
}): Promise<RoomArtifact> => {
	assertSyncNotAborted(signal);
	await assertActive?.();
	const cleanName = ArtifactName.parse(cleanArtifactName(name));
	const resolvedMediaType =
		mediaType.trim() === "" ? "application/octet-stream" : mediaType.trim();
	const sha256 = Sha256.parse(createHash("sha256").update(bytes).digest("hex"));
	const id =
		idempotencyKey !== undefined
			? deterministicArtifactId(deliveryId, workspaceId, idempotencyKey)
			: newId.artifact();
	const matchCommitted = (existing: RoomArtifactRowRecord): RoomArtifact => {
		if (
			!isFileRoomArtifactRow(existing) ||
			existing.workspaceId !== workspaceId ||
			existing.name !== cleanName ||
			existing.sha256 !== sha256
		) {
			throw new WorkspaceIdempotencyConflictError();
		}
		return artifactRowToRoomArtifact(existing);
	};
	if (idempotencyKey !== undefined) {
		const existing = await store.roomArtifact(deliveryId, id);
		if (existing !== undefined) {
			return matchCommitted(existing);
		}
	}
	const objectKey = objectStore.artifactKey(
		deliveryId,
		idempotencyKey !== undefined ? newId.artifact() : id,
	);
	await objectStore.putObject(objectKey, bytes, resolvedMediaType);
	const runTx: RoomTransactionRunner =
		inTransaction ??
		((work) => store.transaction(deliveryId, () => work(append)));
	let reusedExisting = false;
	try {
		assertSyncNotAborted(signal);
		const published = await runTx(async (txAppend) => {
			assertSyncNotAborted(signal);
			await assertActive?.();
			if (idempotencyKey !== undefined) {
				const existingInTx = await store.roomArtifact(deliveryId, id);
				if (existingInTx !== undefined) {
					reusedExisting = true;
					return matchCommitted(existingInTx);
				}
			}
			const row = await store.insertRoomArtifact({
				id,
				deliveryId,
				lineageKey: cleanName,
				name: cleanName,
				mediaType: resolvedMediaType,
				bytes: bytes.byteLength,
				sha256,
				objectKey,
				createdBy,
				runId,
				workspaceId,
				...(summary === undefined || summary.trim() === ""
					? {}
					: { summary: summary.trim() }),
				createdAt: nowIso,
			});
			const artifact = artifactRowToRoomArtifact(row);
			await txAppend([{ kind: "artifact.published", artifact }]);
			return artifact;
		});
		if (reusedExisting) {
			await objectStore.deleteObject(objectKey).catch(() => undefined);
		}
		if (published === undefined) {
			throw new Error("Delivery room not found while publishing artifact.");
		}
		return published;
	} catch (error) {
		await objectStore.deleteObject(objectKey).catch(() => undefined);
		throw error;
	}
};

export const pullServerWorkspace = async ({
	store,
	objectStore,
	workspace,
	executionWs,
	pullDesk = true,
	keepUnsent = false,
	pullArtifacts = "latest",
	signal,
	assertActive,
}: {
	store: WorkspacesStore;
	objectStore: ObjectStore;
	workspace: WorkspaceRecord;
	executionWs: ExecutionWorkspace;
	pullDesk?: boolean;
	// Leaves files alone that a push still has to bring to the room. Without it,
	// the room's files replace them.
	keepUnsent?: boolean;
	pullArtifacts?: "latest" | readonly ArtifactId[] | false;
	signal?: AbortSignal;
	assertActive?: () => Promise<void>;
}): Promise<void> =>
	withServerWorkspaceLock(executionWs.rootPath, async () => {
		assertSyncNotAborted(signal);
		await assertActive?.();
		ensureExecutionWorkspace(executionWs);

		const previous = readSyncedManifest(executionWs);
		const keepsDesk =
			keepUnsent &&
			previous?.unsent === true &&
			previous.revision === workspace.remoteRevision;
		// Nothing in a repository syncs. What changes here meanwhile still has to
		// reach the room once this directory is no longer one.
		const isRepository = isGitRepository(executionWs.rootPath);
		if (isRepository && previous !== undefined) {
			writeSyncedManifest(executionWs, { ...previous, unsent: true });
		}
		if (pullDesk && !keepsDesk && !isRepository) {
			const remoteEntries = outsideGitRepositories(
				executionWs.rootPath,
				workspace.manifest,
			).filter((entry) => isSafeDeskPath(entry.path));
			const manifestPaths = new Set(remoteEntries.map((entry) => entry.path));

			// Remove only obsolete previously synced paths (preserving untracked
			// local drafts from pushDesk: false, cancelled, or failed runs) before
			// materializing replacements.
			if (previous !== undefined) {
				for (const stalePath of previous.paths) {
					assertSyncNotAborted(signal);
					if (
						manifestPaths.has(stalePath) ||
						!isSafeDeskPath(stalePath) ||
						isInGitRepository(executionWs.rootPath, stalePath)
					) {
						continue;
					}
					const target = safePathWithin(executionWs.rootPath, stalePath);
					if (target === undefined) continue;
					try {
						const stat = lstatSync(target);
						if (stat.isFile()) {
							rmSync(target, { force: true });
							pruneEmptyParents(executionWs.rootPath, dirname(target));
						}
					} catch {}
				}
			}

			const localFiles = scanWorkspaceFiles(executionWs.rootPath);
			const localByPath = new Map(localFiles.map((file) => [file.path, file]));

			for (const entry of remoteEntries) {
				assertSyncNotAborted(signal);
				const existing = localByPath.get(entry.path);
				const wantExecutable = entry.executable === true;
				if (existing !== undefined && existing.sha256 === entry.sha256) {
					if (existing.executable !== wantExecutable) {
						applyExecutableBit(executionWs, wantExecutable, entry.path);
					}
					continue;
				}
				const dest = safePathWithin(executionWs.rootPath, entry.path);
				if (dest === undefined) {
					throw new WorkspaceUnsafeDestinationError(entry.path);
				}
				const blob = await objectStore.readObject(
					objectStore.workspaceBlobKey(workspace.id, entry.sha256),
				);
				assertSyncNotAborted(signal);
				if (blob === undefined) {
					throw new WorkspaceBlobUnavailableError(entry.path, "missing");
				}
				if (sha256OfBytes(blob) !== entry.sha256) {
					throw new WorkspaceBlobUnavailableError(entry.path, "corrupted");
				}
				writeFileWithinServerWorkspace(
					executionWs,
					executionWs.rootPath,
					entry.path,
					blob,
					wantExecutable,
				);
			}

			assertSyncNotAborted(signal);
			await assertActive?.();
			writeSyncedManifest(executionWs, {
				revision: workspace.remoteRevision,
				paths: [...manifestPaths],
			});
		}

		if (pullArtifacts !== false) {
			assertSyncNotAborted(signal);
			await assertActive?.();
			try {
				const rootStat = lstatSync(resolve(executionWs.rootPath));
				if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
					throw new WorkspaceUnsafeDestinationError("inbox");
				}
			} catch (error) {
				if (error instanceof WorkspaceUnsafeDestinationError) throw error;
				throw new WorkspaceUnsafeDestinationError("inbox");
			}
			try {
				const inboxStat = lstatSync(resolve(executionWs.inboxPath));
				if (inboxStat.isSymbolicLink() || !inboxStat.isDirectory()) {
					throw new WorkspaceUnsafeDestinationError("inbox");
				}
			} catch (error) {
				if (error instanceof WorkspaceUnsafeDestinationError) throw error;
				const code =
					error instanceof Error && "code" in error ? error.code : undefined;
				if (code !== "ENOENT") {
					throw new WorkspaceUnsafeDestinationError("inbox");
				}
			}
			cleanInboxArtifacts(executionWs.inboxPath);

			const rows: FileRoomArtifactRowRecord[] =
				pullArtifacts === "latest"
					? await store.latestRoomArtifacts(workspace.deliveryId)
					: (
							await Promise.all(
								pullArtifacts.map((artifactId) =>
									store.roomArtifact(workspace.deliveryId, artifactId),
								),
							)
						).filter(
							(row): row is FileRoomArtifactRowRecord =>
								row !== undefined && isFileRoomArtifactRow(row),
						);

			for (const { artifact: row, stagePath } of resolveArtifactStagingPaths(
				rows,
			)) {
				assertSyncNotAborted(signal);
				const dest = safePathWithin(executionWs.inboxPath, stagePath);
				if (dest === undefined) {
					throw new WorkspaceUnsafeDestinationError(stagePath);
				}
				const bytes = await objectStore.readObject(row.objectKey);
				assertSyncNotAborted(signal);
				if (bytes === undefined) {
					throw new WorkspaceBlobUnavailableError(row.name, "missing");
				}
				if (sha256OfBytes(bytes) !== row.sha256) {
					throw new WorkspaceBlobUnavailableError(row.name, "corrupted");
				}
				writeFileWithinServerWorkspace(
					executionWs,
					executionWs.inboxPath,
					stagePath,
					bytes,
				);
			}
		}
	});

export const publishOutboxAndPushServerWorkspace = async ({
	store,
	objectStore,
	append,
	inTransaction,
	signal,
	assertActive,
	syncId,
	workspace,
	executionWs,
	agentId,
	runId,
	publishOutbox,
	pushDesk: pushRequested,
	forceCommit = false,
	scanOptions,
	nowIso,
}: {
	store: WorkspacesStore;
	objectStore: ObjectStore;
	append: (events: readonly EventBody[]) => Promise<unknown>;
	inTransaction?: RoomTransactionRunner;
	signal?: AbortSignal;
	assertActive?: () => Promise<void>;
	syncId?: WorkspaceSyncId;
	workspace: WorkspaceRecord;
	executionWs: ExecutionWorkspace;
	agentId: MemberId;
	runId: RunId | null;
	publishOutbox: boolean;
	pushDesk: boolean;
	forceCommit?: boolean;
	scanOptions?: WorkspaceScanOptions;
	nowIso: string;
}): Promise<{ published: RoomArtifact[]; workspace: WorkspaceRecord }> =>
	withServerWorkspaceLock(executionWs.rootPath, async () => {
		assertSyncNotAborted(signal);
		await assertActive?.();
		// Guard against pushing an empty, uninitialized, or stale desk cache from
		// a worker that has not pulled the current remote revision — and refuse
		// BEFORE creating an empty root directory or publishing outbox artifacts
		// so stale workers cannot clobber newer revisions.
		const hadLocalRoot = existsSync(executionWs.rootPath);
		// Nothing in a repository syncs. An empty manifest would say its files
		// were deleted.
		const pushDesk = pushRequested && !isGitRepository(executionWs.rootPath);
		const previousSynced = hadLocalRoot
			? readSyncedManifest(executionWs)
			: undefined;
		let recoveredCommittedDesk = false;
		if (workspace.remoteRevision > 0 && pushDesk) {
			const matchesCommittedRemote = (
				allowUninitializedNonEmpty: boolean,
			): boolean => {
				if (!hadLocalRoot) return false;
				const scanned = scanWorkspaceFilesChecked(
					executionWs.rootPath,
					scanOptions,
				);
				if (scanned.truncated !== null) return false;
				const localEntries: WorkspaceFileEntry[] = scanned.files.map(
					({ path, bytes, sha256, mediaType, executable }) => ({
						path,
						bytes,
						sha256,
						mediaType,
						...(executable ? { executable: true } : {}),
					}),
				);
				if (allowUninitializedNonEmpty && localEntries.length === 0) {
					return false;
				}
				return manifestsEqual(workspace.manifest, localEntries);
			};
			if (!hadLocalRoot || previousSynced === undefined) {
				if (matchesCommittedRemote(true)) {
					recoveredCommittedDesk = true;
				} else {
					throw new WorkspaceNotInitializedError(workspace.id);
				}
			} else if (previousSynced.revision !== workspace.remoteRevision) {
				if (matchesCommittedRemote(false)) {
					recoveredCommittedDesk = true;
				} else {
					throw new WorkspaceManifestConflictError(
						workspace.id,
						previousSynced.revision,
						workspace.remoteRevision,
					);
				}
			}
		}
		if (!hadLocalRoot && !pushDesk) {
			return { published: [], workspace };
		}
		ensureExecutionWorkspace(executionWs);
		if (pushRequested && previousSynced !== undefined) {
			writeSyncedManifest(executionWs, { ...previousSynced, unsent: true });
		}

		const published: RoomArtifact[] = [];
		if (publishOutbox) {
			const scannedOutbox = scanOutboxFilesChecked(executionWs.outboxPath);
			if (scannedOutbox.truncated !== null) {
				throw new WorkspaceScanLimitError(scannedOutbox.truncated);
			}
			const outboxFiles = scannedOutbox.files;
			for (const file of outboxFiles) {
				assertSyncNotAborted(signal);
				const before = readFileWithinServerWorkspace(
					executionWs,
					executionWs.outboxPath,
					file.path,
				);
				if (before === undefined) continue;
				const idempotencyKey =
					syncId !== undefined
						? `server-sync:${syncId}:${file.path}:${before.sha256}`
						: runId !== null
							? `server-run:${runId}:${file.path}:${before.sha256}`
							: undefined;
				const artifact = await publishRoomArtifact({
					store,
					objectStore,
					append,
					inTransaction,
					signal,
					assertActive,
					...(idempotencyKey === undefined ? {} : { idempotencyKey }),
					deliveryId: workspace.deliveryId,
					name: file.path,
					mediaType: file.mediaType,
					bytes: before.bytes,
					createdBy: agentId,
					runId,
					workspaceId: workspace.id,
					nowIso,
				});
				published.push(artifact);
				if (!signal?.aborted) {
					deleteFileWithinServerWorkspaceIfUnchanged(
						executionWs,
						executionWs.outboxPath,
						file.path,
						before,
					);
				}
			}
		}

		let current = workspace;
		if (pushDesk) {
			assertSyncNotAborted(signal);
			const scanned = scanWorkspaceFilesChecked(
				executionWs.rootPath,
				scanOptions,
			);
			if (scanned.truncated !== null) {
				throw new WorkspaceScanLimitError(scanned.truncated);
			}
			const localFiles = scanned.files;
			const files: WorkspaceFileEntry[] = localFiles.map(
				({ path, bytes, sha256, mediaType, executable }) => ({
					path,
					bytes,
					sha256,
					mediaType,
					...(executable ? { executable: true } : {}),
				}),
			);
			const knownShas = new Set(current.manifest.map((entry) => entry.sha256));
			await assertActive?.();
			for (const file of localFiles) {
				assertSyncNotAborted(signal);
				if (knownShas.has(file.sha256)) continue;
				const snapshot = readFileWithinServerWorkspace(
					executionWs,
					executionWs.rootPath,
					file.path,
				);
				if (
					snapshot === undefined ||
					snapshot.size !== file.bytes ||
					snapshot.sha256 !== file.sha256
				) {
					throw new WorkspaceFileChangedError(file.path);
				}
				await objectStore.putObject(
					objectStore.workspaceBlobKey(current.id, file.sha256),
					snapshot.bytes,
					file.mediaType,
				);
				assertSyncNotAborted(signal);
				knownShas.add(file.sha256);
			}
			if (
				(forceCommit && !recoveredCommittedDesk) ||
				!manifestsEqual(current.manifest, files)
			) {
				assertSyncNotAborted(signal);
				const runTx: RoomTransactionRunner =
					inTransaction ??
					((work) =>
						store.transaction(workspace.deliveryId, () => work(append)));
				const updatedWorkspace = await runTx(async (txAppend) => {
					assertSyncNotAborted(signal);
					// Commit manifest (locking workspaces) before assertActive (locking
					// workspace_syncs) to maintain global lock order:
					// workspaces -> workspace_syncs -> durable_runs. If assertActive
					// throws, runTx rolls back the workspace manifest update cleanly.
					const committed = await store.commitWorkspaceManifest({
						id: current.id,
						expectedRevision: current.remoteRevision,
						files,
						syncedAt: nowIso,
					});
					await assertActive?.();
					if (!committed.ok) {
						if (committed.kind === "conflict") {
							throw new WorkspaceManifestConflictError(
								current.id,
								current.remoteRevision,
								committed.currentRevision ?? 0,
							);
						}
						return undefined;
					}
					await txAppend([
						{
							kind: "workspace.updated",
							workspaceId: committed.workspace.id,
							memberId: committed.workspace.memberId,
							backing: committed.workspace.backing,
							syncMode: committed.workspace.syncMode,
							remoteRevision: committed.workspace.remoteRevision,
							lastSyncedAt: committed.workspace.lastSyncedAt,
							lastSyncError: null,
						},
					]);
					return committed.workspace;
				});
				if (updatedWorkspace !== undefined) {
					current = updatedWorkspace;
				}
			}
			assertSyncNotAborted(signal);
			await assertActive?.();
			writeSyncedManifest(executionWs, {
				revision: current.remoteRevision,
				paths: current.manifest.map((entry) => entry.path),
			});
		}

		return { published, workspace: current };
	});
