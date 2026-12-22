import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmdirSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { isChatAssetInboxPath } from "../../packages/contract/src/delivery-plan.ts";
import {
	type ArtifactId,
	newId,
	type RunId,
	TraceId,
	type WorkspaceId,
	type WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import {
	type CompleteWorkspaceSyncRequest,
	CreatedWorkspaceArtifactUpload,
	CreatedWorkspaceBlobUpload,
	inlineJobArtifactsLimit,
	type JobArtifactInput,
	JobArtifactList,
	type MachineSyncTask,
	type MachineToken,
	machineIdempotencyKeyHeader,
	machinePaths,
	machineRunEpochHeader,
	PublishedWorkspaceArtifact,
} from "../../packages/contract/src/machine-api.ts";
import {
	traceIdHeader,
	versionHeaders,
} from "../../packages/contract/src/version.ts";
import {
	ArtifactName,
	artifactLimits,
	artifactNameHeader,
	artifactRunHeader,
	MachineMount,
	MountName,
	type RoomArtifact,
	Sha256,
	type WorkspaceBacking,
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
	deleteWorkspaceFileIfUnchanged,
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	executionWorkspace,
	hashWorkspaceFile,
	type LocalWorkspaceFile,
	materializeWorkspaceFile,
	readWorkspaceFileSnapshot,
	resolveArtifactStagingPaths,
	scanOutboxFilesChecked,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
	setWorkspaceFileExecutable,
	WorkspaceMaterializationError,
	WorkspaceScanLimitError,
	type WorkspaceScanOptions,
} from "../runtime/workspace.ts";
import { type MachineDiagnostics, responseTraceId } from "./diagnostics.ts";
import {
	createFetchMachineTransport,
	createPooledMachineTransport,
	isRetryableTransportError,
	type MachineTransport,
	MachineTransportTimeoutError,
} from "./transport.ts";

const defaultWorkspaceTransport = createPooledMachineTransport();

const resolveSyncTransport = (
	transport: MachineTransport | undefined,
	fetchImpl: typeof fetch | undefined,
): MachineTransport => {
	if (transport !== undefined) return transport;
	if (fetchImpl !== undefined && fetchImpl !== fetch) {
		return createFetchMachineTransport(fetchImpl);
	}
	return defaultWorkspaceTransport;
};

export type DeclaredMount = {
	name: MountName;
	label: string;
	rootPath: string;
};

export class WorkspaceSyncHttpError extends Error {
	override name = "WorkspaceSyncHttpError";
	readonly status: number;
	readonly retryable: boolean;
	readonly traceId?: string;

	constructor(message: string, status: number, traceId?: string) {
		super(message);
		this.status = status;
		this.retryable = status === 429 || status >= 500;
		if (traceId !== undefined) {
			this.traceId = traceId;
		}
	}
}

class WorkspaceMountUnavailableError extends Error {
	override name = "WorkspaceMountUnavailableError";
}

export type ClassifiedMachineSyncError = Readonly<{
	errorCode: string;
	httpStatus?: number;
	traceId?: TraceId;
}>;

export const classifyMachineSyncError = (
	error: unknown,
): ClassifiedMachineSyncError => {
	if (error instanceof WorkspaceSyncHttpError) {
		const parsedTrace = TraceId.safeParse(error.traceId);
		const errorCode =
			error.status === 409
				? "manifest_conflict"
				: error.status === 413
					? "scan_limit"
					: error.status === 503
						? "blob_unavailable"
						: `http_${error.status}`;
		return {
			errorCode,
			httpStatus: error.status,
			...(parsedTrace.success ? { traceId: parsedTrace.data } : {}),
		};
	}
	if (error instanceof MachineTransportTimeoutError) {
		return { errorCode: "sync_timeout" };
	}
	if (error instanceof WorkspaceScanLimitError) {
		return { errorCode: "scan_limit", httpStatus: 413 };
	}
	if (error instanceof WorkspaceDeskNotInitializedError) {
		return { errorCode: "not_initialized" };
	}
	if (error instanceof WorkspaceDeskStaleError) {
		return { errorCode: "stale_desk" };
	}
	if (error instanceof WorkspaceMountUnavailableError) {
		return { errorCode: "mount_unavailable" };
	}
	if (
		error instanceof WorkspaceMaterializationError ||
		(error instanceof Error &&
			/symlink|escapes root|unsafe workspace path/i.test(error.message))
	) {
		return { errorCode: "unsafe_destination" };
	}
	return { errorCode: "sync_failed" };
};

// Runs work again after a lost connection. The delays bound how often it may
// fail in a row without progress, not how often it may fail in all: a long
// transfer over a poor connection gets a fresh set each time progress grows.
export async function retrySync<T>(
	work: () => Promise<T>,
	{
		delaysMs,
		signal,
		progress = () => 0,
	}: {
		delaysMs: readonly number[];
		signal?: AbortSignal;
		progress?: () => number;
	},
): Promise<T> {
	let attempt = 0;
	let reached = progress();
	for (;;) {
		try {
			return await work();
		} catch (error) {
			const now = progress();
			if (now > reached) {
				reached = now;
				attempt = 0;
			}
			const delayMs = delaysMs[attempt];
			const retryable =
				error instanceof WorkspaceSyncHttpError
					? error.retryable
					: isRetryableTransportError(error);
			if (signal?.aborted || delayMs === undefined || !retryable) throw error;
			attempt += 1;
			await sleep(delayMs, undefined, { signal }).catch(() => {});
		}
	}
}

const maxDeclaredMounts = 32;
const protectedDeskTopLevel = new Set([
	"node_modules",
	".pupa-scratch",
	"inbox",
	"outbox",
]);

const SyncedManifestState = z.object({
	revision: z.number().int().nonnegative(),
	paths: z.array(ArtifactName),
	// The files here may be newer than that revision.
	unsent: z.boolean().optional(),
});

const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const expandHome = (raw: string): string =>
	raw === "~"
		? homedir()
		: raw.startsWith("~/")
			? join(homedir(), raw.slice(2))
			: raw;

const realExistingDirectory = (path: string): string | undefined => {
	try {
		const real = realpathSync.native(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
};

export const parseMountSpecs = (
	specs: readonly string[],
	cwd: string,
): { ok: true; mounts: DeclaredMount[] } | { ok: false; error: string } => {
	if (specs.length > maxDeclaredMounts) {
		return {
			ok: false,
			error: `At most ${maxDeclaredMounts} --mount entries are allowed.`,
		};
	}
	const mounts: DeclaredMount[] = [];
	const seen = new Set<MountName>();
	for (const rawSpec of specs) {
		const eq = rawSpec.indexOf("=");
		if (eq <= 0 || eq === rawSpec.length - 1) {
			return {
				ok: false,
				error: `Invalid --mount "${rawSpec}". Use <name>=<directory> or <name>:<label>=<directory>.`,
			};
		}
		const left = rawSpec.slice(0, eq);
		const rawPath = rawSpec.slice(eq + 1).trim();
		if (rawPath === "") {
			return {
				ok: false,
				error: `Invalid --mount "${rawSpec}": directory path is empty.`,
			};
		}
		const colon = left.indexOf(":");
		const rawName = colon === -1 ? left : left.slice(0, colon);
		const explicitLabel =
			colon === -1 ? undefined : left.slice(colon + 1).trim();
		if (explicitLabel !== undefined && explicitLabel === "") {
			return {
				ok: false,
				error: `Invalid --mount "${rawSpec}": label after ":" cannot be empty.`,
			};
		}
		const parsedName = MountName.safeParse(rawName);
		if (!parsedName.success) {
			return {
				ok: false,
				error: `Invalid mount name "${rawName}". Use lowercase letters, digits, "-" or "_", starting with a letter or digit (max 48 chars).`,
			};
		}
		const name = parsedName.data;
		if (seen.has(name)) {
			return {
				ok: false,
				error: `Duplicate mount name "${name}". Each --mount name must be unique.`,
			};
		}
		const candidate = resolve(cwd, expandHome(rawPath));
		const rootPath = realExistingDirectory(candidate);
		if (rootPath === undefined) {
			return {
				ok: false,
				error: `Mount "${name}" path "${rawPath}" is not an existing directory.`,
			};
		}
		const defaultLabel = basename(rootPath).trim().slice(0, 80) || name;
		const parsedMount = MachineMount.safeParse({
			name,
			label: explicitLabel ?? defaultLabel,
		});
		if (!parsedMount.success) {
			return {
				ok: false,
				error: `Invalid mount label for "${name}": must be 1 to 80 characters.`,
			};
		}
		seen.add(name);
		mounts.push({
			name: parsedMount.data.name,
			label: parsedMount.data.label,
			rootPath,
		});
	}
	return { ok: true, mounts };
};

export const resolveExecutionWorkspace = ({
	workspaceId,
	backing,
	workspacesRoot,
	mounts,
}: {
	workspaceId: WorkspaceId;
	backing: WorkspaceBacking;
	workspacesRoot: string;
	mounts: readonly DeclaredMount[];
}):
	| { ok: true; workspace: ExecutionWorkspace }
	| { ok: false; detail: string } => {
	const rootBase = resolve(workspacesRoot);
	if (backing.kind === "remote-desk") {
		return {
			ok: true,
			workspace: executionWorkspace({
				id: workspaceId,
				rootPath: join(rootBase, workspaceId),
				redactRoots: [rootBase],
			}),
		};
	}
	const mount = mounts.find(
		(candidate) => candidate.name === backing.mountName,
	);
	const canonicalMountRoot =
		mount === undefined ? undefined : realExistingDirectory(mount.rootPath);
	if (mount === undefined || canonicalMountRoot === undefined) {
		return {
			ok: false,
			detail: `本机挂载 ${backing.mountName} 不可用，请检查启动参数 --mount。`,
		};
	}
	return {
		ok: true,
		workspace: executionWorkspace({
			id: workspaceId,
			rootPath: canonicalMountRoot,
			redactRoots: [canonicalMountRoot, mount.rootPath, rootBase],
		}),
	};
};

// Serializes concurrent machine runs and standalone sync tasks by the
// canonical resolved workspace directory so distinct agents (and mount aliases)
// pointing at the same host-mount directory never clobber each other's inbox or
// outbox.
export const workspaceLockKey = ({
	workspaceId,
	backing,
	workspacesRoot,
	mounts,
}: {
	workspaceId: WorkspaceId;
	backing: WorkspaceBacking;
	workspacesRoot: string;
	mounts: readonly DeclaredMount[];
}): string => {
	const resolved = resolveExecutionWorkspace({
		workspaceId,
		backing,
		workspacesRoot,
		mounts,
	});
	if (!resolved.ok) return `workspace:${workspaceId}`;
	const canonical = realExistingDirectory(resolved.workspace.rootPath);
	return canonical ?? resolve(resolved.workspace.rootPath);
};

const machineHeaders = (
	token: MachineToken,
	traceId: TraceId,
	extra?: Record<string, string>,
): Record<string, string> => ({
	...versionHeaders("machine"),
	authorization: `Bearer ${token}`,
	[traceIdHeader]: traceId,
	...extra,
});

const sha256Of = (bytes: Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(bytes).digest("hex"));

const withinStrict = (rootDir: string, candidate: string): boolean => {
	const rel = relative(rootDir, candidate);
	return (
		rel !== "" &&
		rel !== ".." &&
		!rel.startsWith(`..${sep}`) &&
		!isAbsolute(rel)
	);
};

const isSafeDeskPath = (relPath: string): relPath is ArtifactName => {
	const parsed = ArtifactName.safeParse(relPath);
	if (!parsed.success || parsed.data !== relPath) return false;
	const top = relPath.split("/")[0] ?? "";
	return !protectedDeskTopLevel.has(top) && !namesGitInternals(relPath);
};

const assertSafeDirectory = (dirPath: string): void => {
	const resolved = resolve(dirPath);
	try {
		const stat = lstatSync(resolved);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`Refusing to traverse symlinked directory: ${resolved}`);
		}
		return;
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code !== "ENOENT") throw error;
	}
	mkdirSync(resolved, { recursive: true });
};

const safeTargetPath = (rootDir: string, relPath: string): string => {
	const parsed = ArtifactName.safeParse(relPath);
	if (!parsed.success || parsed.data !== relPath) {
		throw new Error(`Unsafe workspace path: ${relPath}`);
	}
	const root = resolve(rootDir);
	try {
		const rootStat = lstatSync(root);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			throw new Error(`Refusing to traverse symlinked root: ${root}`);
		}
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code !== "ENOENT") throw error;
	}
	const target = resolve(root, relPath);
	if (!withinStrict(root, target)) {
		throw new Error(`Workspace path escapes root: ${relPath}`);
	}
	const segments = relPath.split("/");
	let current = root;
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index] ?? "";
		current = join(current, segment);
		let stat: ReturnType<typeof lstatSync> | undefined;
		try {
			stat = lstatSync(current);
		} catch (error) {
			const code =
				error instanceof Error && "code" in error ? error.code : undefined;
			if (code === "ENOENT") continue;
			throw error;
		}
		if (stat.isSymbolicLink()) {
			throw new Error(
				`Refusing to traverse symlink inside workspace: ${relPath}`,
			);
		}
		const isLast = index === segments.length - 1;
		if (!isLast && !stat.isDirectory()) {
			throw new Error(`Expected directory along workspace path: ${relPath}`);
		}
		if (isLast && stat.isDirectory()) {
			throw new Error(`Workspace target is a directory: ${relPath}`);
		}
	}
	return target;
};

const pruneEmptyParents = (filePath: string, stopAtDir: string) => {
	const root = resolve(stopAtDir);
	let current = dirname(resolve(filePath));
	while (current !== root && withinStrict(root, current)) {
		try {
			rmdirSync(current);
		} catch {
			break;
		}
		current = dirname(current);
	}
};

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
		const raw = new TextDecoder().decode(snapshot.bytes);
		const parsed = SyncedManifestState.safeParse(JSON.parse(raw));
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
	assertSafeDirectory(executionWs.rootPath);
	assertSafeDirectory(executionWs.scratchDir);
	const sorted = [...new Set(state.paths)].sort(compareStrings);
	const payload = `${JSON.stringify({ ...state, paths: sorted })}\n`;
	materializeWorkspaceFile({
		boundaryRoot: executionWs.rootPath,
		targetRoot: executionWs.scratchDir,
		relPath: "synced-manifest.json",
		bytes: new TextEncoder().encode(payload),
		modePolicy: "user",
	});
};

// Goes on the disk before the push starts, so it holds when the push fails or
// the program ends halfway. A finished push or pull takes it off again.
export function markDeskUnsent(executionWs: ExecutionWorkspace): void {
	const synced = readSyncedManifest(executionWs);
	if (synced === undefined) return;
	writeSyncedManifest(executionWs, { ...synced, unsent: true });
}

const toManifestEntries = (
	files: readonly LocalWorkspaceFile[],
): WorkspaceFileEntry[] =>
	files
		.map(({ path, bytes, sha256, mediaType, executable }) => ({
			path,
			bytes,
			sha256,
			mediaType,
			...(executable ? { executable: true } : {}),
		}))
		.sort((a, b) => compareStrings(a.path, b.path));

const manifestsEqual = (
	left: readonly WorkspaceFileEntry[],
	right: readonly WorkspaceFileEntry[],
): boolean => {
	if (left.length !== right.length) return false;
	const sortedLeft = [...left].sort((a, b) => compareStrings(a.path, b.path));
	const sortedRight = [...right].sort((a, b) => compareStrings(a.path, b.path));
	for (let index = 0; index < sortedLeft.length; index += 1) {
		const a = sortedLeft[index];
		const b = sortedRight[index];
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

export const sameLocalFiles = (
	left: readonly LocalWorkspaceFile[],
	right: readonly LocalWorkspaceFile[],
): boolean => manifestsEqual(toManifestEntries(left), toManifestEntries(right));

const fetchManifest = async ({
	serverUrl,
	token,
	workspaceId,
	traceId,
	signal,
	transport,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	traceId: TraceId;
	signal?: AbortSignal;
	transport: MachineTransport;
}): Promise<WorkspaceManifest> => {
	const response = await transport.fetch(
		new URL(machinePaths.workspaceManifest(workspaceId), serverUrl),
		{
			method: "GET",
			headers: machineHeaders(token, traceId),
			redirect: "error",
			requestClass: "sync-meta",
			signal,
		},
	);
	if (!response.ok) {
		await response.body?.cancel();
		throw new WorkspaceSyncHttpError(
			`Failed to fetch workspace manifest (HTTP ${response.status}).`,
			response.status,
			responseTraceId(response, traceId),
		);
	}
	return WorkspaceManifest.parse(await response.json());
};

export const pullRemoteDesk = async ({
	serverUrl,
	token,
	workspaceId,
	executionWs,
	keepUnsent = false,
	traceId,
	signal,
	transport,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	executionWs: ExecutionWorkspace;
	// Leaves files alone that a push still has to bring to the server. Without
	// it, the server's files replace them.
	keepUnsent?: boolean;
	traceId?: TraceId;
	signal?: AbortSignal;
	transport?: MachineTransport;
	fetch?: typeof fetch;
}): Promise<{ revision: number; downloaded: number; unsent: boolean }> => {
	const activeTraceId = traceId ?? newId.trace();
	const resolvedTransport = resolveSyncTransport(transport, fetchImpl);
	ensureExecutionWorkspace(executionWs);
	assertSafeDirectory(executionWs.rootPath);
	const manifest = await fetchManifest({
		serverUrl,
		token,
		workspaceId,
		traceId: activeTraceId,
		signal,
		transport: resolvedTransport,
	});
	// Nothing in a repository syncs. What changes here meanwhile still has to
	// reach the server once this directory is no longer one.
	if (isGitRepository(executionWs.rootPath)) {
		markDeskUnsent(executionWs);
		return { revision: manifest.revision, downloaded: 0, unsent: true };
	}
	const previous = readSyncedManifest(executionWs);
	if (
		keepUnsent &&
		previous?.unsent === true &&
		previous.revision === manifest.revision
	) {
		return { revision: manifest.revision, downloaded: 0, unsent: true };
	}
	const remoteEntries = outsideGitRepositories(
		executionWs.rootPath,
		manifest.files,
	).filter((entry) => isSafeDeskPath(entry.path));
	const remotePaths = new Set<ArtifactName>(
		remoteEntries.map((entry) => entry.path),
	);

	// Remove obsolete tracked files and prune their empty parent directories
	// before materializing replacements so file<->directory transitions
	// (e.g. "foo" -> "foo/bar" and "foo/bar" -> "foo") succeed cleanly.
	if (previous !== undefined) {
		for (const stalePath of previous.paths) {
			if (
				remotePaths.has(stalePath) ||
				!isSafeDeskPath(stalePath) ||
				isInGitRepository(executionWs.rootPath, stalePath)
			) {
				continue;
			}
			try {
				const target = safeTargetPath(executionWs.rootPath, stalePath);
				const stat = lstatSync(target);
				if (stat.isFile()) {
					unlinkSync(target);
					pruneEmptyParents(target, executionWs.rootPath);
				}
			} catch {
				// Already absent, symlinked, or inaccessible.
			}
		}
	}

	const localByPath = new Map(
		scanWorkspaceFiles(executionWs.rootPath).map((file) => [file.path, file]),
	);
	let downloaded = 0;

	const serverOrigin = new URL(serverUrl).origin;
	for (const entry of remoteEntries) {
		const existing = localByPath.get(entry.path);
		const wantExecutable = entry.executable === true;
		if (existing !== undefined && existing.sha256 === entry.sha256) {
			if (existing.executable !== wantExecutable) {
				setWorkspaceFileExecutable({
					boundaryRoot: executionWs.rootPath,
					targetRoot: executionWs.rootPath,
					relPath: entry.path,
					executable: wantExecutable,
					modePolicy: "user",
				});
			}
			continue;
		}
		safeTargetPath(executionWs.rootPath, entry.path);
		const directUrl = manifest.blobDownloadUrls?.[entry.sha256];
		const downloadTarget = new URL(
			directUrl ??
				machinePaths.downloadWorkspaceBlob(workspaceId, entry.sha256),
			serverUrl,
		);
		const downloadHeaders =
			downloadTarget.origin === serverOrigin
				? machineHeaders(token, activeTraceId)
				: undefined;
		const response = await resolvedTransport.fetch(downloadTarget, {
			method: "GET",
			...(downloadHeaders === undefined ? {} : { headers: downloadHeaders }),
			redirect: "error",
			requestClass: "blob-transfer",
			signal,
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to download workspace file "${entry.path}" (HTTP ${response.status}).`,
				response.status,
				responseTraceId(response, activeTraceId),
			);
		}
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (sha256Of(bytes) !== entry.sha256) {
			throw new Error(`SHA-256 mismatch while downloading "${entry.path}".`);
		}
		materializeWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.rootPath,
			relPath: entry.path,
			bytes,
			modePolicy: "user",
			executable: wantExecutable,
		});
		downloaded += 1;
	}

	writeSyncedManifest(executionWs, {
		revision: manifest.revision,
		paths: [...remotePaths],
	});

	return { revision: manifest.revision, downloaded, unsent: false };
};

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

export const pushRemoteDesk = async ({
	serverUrl,
	token,
	workspaceId,
	executionWs,
	runId,
	runEpoch,
	expectedRevision: _expectedRevision,
	storedShas = new Set(),
	scanOptions,
	traceId,
	signal,
	transport,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	executionWs: ExecutionWorkspace;
	runId?: RunId;
	runEpoch?: number;
	expectedRevision?: number;
	// Blobs the server is known to hold. The push adds to it as it goes, so a
	// caller that retries with the same set resumes where the last one stopped.
	storedShas?: Set<Sha256>;
	scanOptions?: WorkspaceScanOptions;
	traceId?: TraceId;
	signal?: AbortSignal;
	transport?: MachineTransport;
	fetch?: typeof fetch;
}): Promise<{ revision: number; uploaded: number }> => {
	const activeTraceId = traceId ?? newId.trace();
	const resolvedTransport = resolveSyncTransport(transport, fetchImpl);
	const hadLocalRoot = existsSync(executionWs.rootPath);
	const previousSynced = hadLocalRoot
		? readSyncedManifest(executionWs)
		: undefined;
	let localFiles: LocalWorkspaceFile[] | undefined;
	if (hadLocalRoot) {
		assertSafeDirectory(executionWs.rootPath);
		const scanned = scanWorkspaceFilesChecked(
			executionWs.rootPath,
			scanOptions,
		);
		if (scanned.truncated !== null) {
			throw new WorkspaceScanLimitError(scanned.truncated);
		}
		localFiles = scanned.files;
	}
	const remote = await fetchManifest({
		serverUrl,
		token,
		workspaceId,
		traceId: activeTraceId,
		signal,
		transport: resolvedTransport,
	});
	// Nothing in a repository syncs. An empty manifest would say its files were
	// deleted, and every other computer would delete them too.
	if (isGitRepository(executionWs.rootPath)) {
		return { revision: remote.revision, uploaded: 0 };
	}
	if (remote.revision > 0) {
		const localEntries =
			localFiles === undefined ? undefined : toManifestEntries(localFiles);
		if (!hadLocalRoot || previousSynced === undefined) {
			// Recover if an initial rev-0 push committed on the server before its
			// response was lost (local non-empty desk matches remote byte-for-byte).
			if (
				hadLocalRoot &&
				localEntries !== undefined &&
				localEntries.length > 0 &&
				manifestsEqual(localEntries, remote.files)
			) {
				writeSyncedManifest(executionWs, {
					revision: remote.revision,
					paths: localEntries.map((file) => file.path),
				});
				return { revision: remote.revision, uploaded: 0 };
			}
			throw new WorkspaceDeskNotInitializedError(workspaceId);
		}
		if (previousSynced.revision !== remote.revision) {
			// Recover if a previous commit succeeded on the server but its response
			// was lost before synced-manifest.json could be advanced.
			if (
				localEntries !== undefined &&
				manifestsEqual(localEntries, remote.files)
			) {
				writeSyncedManifest(executionWs, {
					revision: remote.revision,
					paths: localEntries.map((file) => file.path),
				});
				return { revision: remote.revision, uploaded: 0 };
			}
			throw new WorkspaceDeskStaleError(
				workspaceId,
				previousSynced.revision,
				remote.revision,
			);
		}
	}
	ensureExecutionWorkspace(executionWs);
	assertSafeDirectory(executionWs.rootPath);
	if (localFiles === undefined) {
		const scanned = scanWorkspaceFilesChecked(
			executionWs.rootPath,
			scanOptions,
		);
		if (scanned.truncated !== null) {
			throw new WorkspaceScanLimitError(scanned.truncated);
		}
		localFiles = scanned.files;
	}
	const files = toManifestEntries(localFiles);

	if (manifestsEqual(files, remote.files)) {
		writeSyncedManifest(executionWs, {
			revision: remote.revision,
			paths: files.map((file) => file.path),
		});
		return { revision: remote.revision, uploaded: 0 };
	}

	const remoteShas = new Set(remote.files.map((file) => file.sha256));
	let uploaded = 0;

	for (const file of localFiles) {
		if (remoteShas.has(file.sha256) || storedShas.has(file.sha256)) continue;
		const snapshot = readWorkspaceFileSnapshot({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.rootPath,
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
		const bytes = snapshot.bytes;
		let uploadedDirectly = false;
		const initBlobRes = await resolvedTransport.fetch(
			new URL(
				machinePaths.createWorkspaceBlobUpload(workspaceId, file.sha256),
				serverUrl,
			),
			{
				method: "POST",
				headers: machineHeaders(token, activeTraceId, {
					"content-type": "application/json",
				}),
				body: JSON.stringify({ bytes: bytes.byteLength }),
				redirect: "error",
				requestClass: "sync-meta",
				signal,
			},
		);
		if (initBlobRes.ok) {
			const parsed = CreatedWorkspaceBlobUpload.safeParse(
				await initBlobRes.json().catch(() => undefined),
			);
			const created = parsed.success ? parsed.data : undefined;
			if (created?.stored === true) {
				storedShas.add(file.sha256);
				continue;
			}
			if (created !== undefined && created.upload !== null) {
				const putTarget = new URL(created.upload.url, serverUrl);
				const putRes = await resolvedTransport.fetch(putTarget, {
					method: created.upload.method,
					headers: created.upload.headers,
					body: Uint8Array.from(bytes),
					redirect: "error",
					requestClass: "blob-transfer",
					signal,
				});
				if (!putRes.ok) {
					await putRes.body?.cancel();
					throw new WorkspaceSyncHttpError(
						`Failed to upload workspace file "${file.path}" (HTTP ${putRes.status}).`,
						putRes.status,
						responseTraceId(putRes, activeTraceId),
					);
				}
				await putRes.body?.cancel();
				const completeRes = await resolvedTransport.fetch(
					new URL(
						machinePaths.completeWorkspaceBlobUpload(workspaceId, file.sha256),
						serverUrl,
					),
					{
						method: "POST",
						headers: machineHeaders(token, activeTraceId, {
							"content-type": "application/json",
						}),
						body: "{}",
						redirect: "error",
						requestClass: "sync-meta",
						signal,
					},
				);
				if (!completeRes.ok) {
					await completeRes.body?.cancel();
					throw new WorkspaceSyncHttpError(
						`Failed to complete workspace file upload "${file.path}" (HTTP ${completeRes.status}).`,
						completeRes.status,
						responseTraceId(completeRes, activeTraceId),
					);
				}
				await completeRes.body?.cancel();
				uploadedDirectly = true;
			}
		} else if (initBlobRes.status === 404) {
			await initBlobRes.body?.cancel();
		} else {
			await initBlobRes.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to initiate workspace file upload "${file.path}" (HTTP ${initBlobRes.status}).`,
				initBlobRes.status,
				responseTraceId(initBlobRes, activeTraceId),
			);
		}
		if (!uploadedDirectly) {
			const response = await resolvedTransport.fetch(
				new URL(
					machinePaths.uploadWorkspaceBlob(workspaceId, file.sha256),
					serverUrl,
				),
				{
					method: "PUT",
					headers: machineHeaders(token, activeTraceId, {
						"content-type": "application/octet-stream",
					}),
					body: Uint8Array.from(bytes),
					redirect: "error",
					requestClass: "blob-transfer",
					signal,
				},
			);
			if (!response.ok) {
				await response.body?.cancel();
				throw new WorkspaceSyncHttpError(
					`Failed to upload workspace file "${file.path}" (HTTP ${response.status}).`,
					response.status,
					responseTraceId(response, activeTraceId),
				);
			}
			await response.body?.cancel();
		}
		storedShas.add(file.sha256);
		uploaded += 1;
	}

	const commitRes = await resolvedTransport.fetch(
		new URL(machinePaths.commitWorkspaceManifest(workspaceId), serverUrl),
		{
			method: "POST",
			headers: machineHeaders(token, activeTraceId, {
				"content-type": "application/json",
				...(runId === undefined ? {} : { [artifactRunHeader]: runId }),
				...(runId !== undefined && runEpoch !== undefined
					? { [machineRunEpochHeader]: String(runEpoch) }
					: {}),
			}),
			body: JSON.stringify({
				expectedRevision: remote.revision,
				files,
			}),
			redirect: "error",
			requestClass: "sync-meta",
			signal,
		},
	);
	if (!commitRes.ok) {
		await commitRes.body?.cancel();
		throw new WorkspaceSyncHttpError(
			`Failed to commit workspace manifest (HTTP ${commitRes.status}).`,
			commitRes.status,
			responseTraceId(commitRes, activeTraceId),
		);
	}
	const committed = WorkspaceManifest.parse(await commitRes.json());
	writeSyncedManifest(executionWs, {
		revision: committed.revision,
		paths: committed.files.map((file) => file.path),
	});
	return { revision: committed.revision, uploaded };
};

const listRelativeFiles = (rootDir: string): string[] => {
	const root = resolve(rootDir);
	try {
		const rootStat = lstatSync(root);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
	} catch {
		return [];
	}
	const found: string[] = [];
	const walk = (dir: string, prefix: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir).sort(compareStrings);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry === ".DS_Store") continue;
			const abs = join(dir, entry);
			let stat: ReturnType<typeof lstatSync>;
			try {
				stat = lstatSync(abs);
			} catch {
				continue;
			}
			const rel = prefix === "" ? entry : `${prefix}/${entry}`;
			if (stat.isDirectory() && !stat.isSymbolicLink()) {
				walk(abs, rel);
				continue;
			}
			if (stat.isFile() || stat.isSymbolicLink()) {
				found.push(rel);
			}
		}
	};
	walk(root, "");
	return found;
};

export const stageRoomArtifacts = async ({
	serverUrl,
	token,
	workspaceId,
	artifacts,
	executionWs,
	traceId,
	signal,
	transport,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	artifacts: readonly JobArtifactInput[];
	executionWs: ExecutionWorkspace;
	traceId?: TraceId;
	signal?: AbortSignal;
	transport?: MachineTransport;
	fetch?: typeof fetch;
}): Promise<{ staged: number; downloaded: number; removed: number }> => {
	const activeTraceId = traceId ?? newId.trace();
	const resolvedTransport = resolveSyncTransport(transport, fetchImpl);
	assertSafeDirectory(executionWs.rootPath);
	assertSafeDirectory(executionWs.inboxPath);
	const serverOrigin = new URL(serverUrl).origin;
	const stagedPlan = resolveArtifactStagingPaths(artifacts);
	const desiredPaths = new Set<string>(
		stagedPlan.map((entry) => entry.stagePath),
	);

	// Remove stale regular inbox files before writing replacements so path
	// shape changes (e.g. "foo" -> "foo/bar" or "foo/bar" -> "foo") do not
	// collide, while leaving any planted symlinks intact for safeTargetPath to
	// reject loudly.
	let removed = 0;
	for (const existing of listRelativeFiles(executionWs.inboxPath)) {
		if (desiredPaths.has(existing) || isChatAssetInboxPath(existing)) continue;
		const abs = resolve(executionWs.inboxPath, existing);
		if (!withinStrict(resolve(executionWs.inboxPath), abs)) continue;
		try {
			const stat = lstatSync(abs);
			if (!stat.isFile()) continue;
			unlinkSync(abs);
			pruneEmptyParents(abs, executionWs.inboxPath);
			removed += 1;
		} catch {
			// Ignore if already removed.
		}
	}

	let downloaded = 0;

	for (const { artifact, stagePath } of stagedPlan) {
		safeTargetPath(executionWs.inboxPath, stagePath);
		const existingHash = hashWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.inboxPath,
			relPath: stagePath,
			maxBytes: artifactLimits.maxBytes,
		});
		if (existingHash === artifact.sha256) continue;
		const downloadTarget = new URL(
			artifact.downloadUrl ??
				machinePaths.downloadWorkspaceArtifact(workspaceId, artifact.id),
			serverUrl,
		);
		const headers =
			downloadTarget.origin === serverOrigin
				? machineHeaders(token, activeTraceId)
				: undefined;
		const response = await resolvedTransport.fetch(downloadTarget, {
			method: "GET",
			...(headers === undefined ? {} : { headers }),
			redirect: "error",
			requestClass: "blob-transfer",
			signal,
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to download artifact "${artifact.name}" (HTTP ${response.status}).`,
				response.status,
				responseTraceId(response, activeTraceId),
			);
		}
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (sha256Of(bytes) !== artifact.sha256) {
			throw new Error(
				`SHA-256 mismatch while downloading artifact "${artifact.name}".`,
			);
		}
		materializeWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.inboxPath,
			relPath: stagePath,
			bytes,
			modePolicy: "user",
		});
		downloaded += 1;
	}

	return { staged: desiredPaths.size, downloaded, removed };
};

export const fetchLatestArtifacts = async ({
	serverUrl,
	token,
	workspaceId,
	artifactIds,
	traceId,
	signal,
	transport,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	artifactIds?: readonly ArtifactId[];
	traceId?: TraceId;
	signal?: AbortSignal;
	transport?: MachineTransport;
	fetch?: typeof fetch;
}): Promise<JobArtifactInput[]> => {
	const activeTraceId = traceId ?? newId.trace();
	const resolvedTransport = resolveSyncTransport(transport, fetchImpl);
	const url = new URL(machinePaths.workspaceArtifacts(workspaceId), serverUrl);
	if (artifactIds !== undefined) {
		url.searchParams.set("ids", artifactIds.join(","));
	}
	const response = await resolvedTransport.fetch(url, {
		method: "GET",
		headers: machineHeaders(token, activeTraceId),
		redirect: "error",
		requestClass: "sync-meta",
		signal,
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new WorkspaceSyncHttpError(
			`Failed to fetch workspace artifacts (HTTP ${response.status}).`,
			response.status,
			responseTraceId(response, activeTraceId),
		);
	}
	return JobArtifactList.parse(await response.json()).artifacts;
};

export const publishOutboxArtifacts = async ({
	serverUrl,
	token,
	workspaceId,
	runId,
	runEpoch,
	syncId,
	idempotencyKeys,
	executionWs,
	traceId,
	signal,
	transport,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	runId?: RunId;
	runEpoch?: number;
	syncId?: WorkspaceSyncId;
	idempotencyKeys?: Map<string, string>;
	executionWs: ExecutionWorkspace;
	traceId?: TraceId;
	signal?: AbortSignal;
	transport?: MachineTransport;
	fetch?: typeof fetch;
}): Promise<RoomArtifact[]> => {
	const activeTraceId = traceId ?? newId.trace();
	const resolvedTransport = resolveSyncTransport(transport, fetchImpl);
	const scannedOutbox = scanOutboxFilesChecked(executionWs.outboxPath);
	if (scannedOutbox.truncated !== null) {
		throw new WorkspaceScanLimitError(scannedOutbox.truncated);
	}
	const files = scannedOutbox.files;
	const published: RoomArtifact[] = [];

	for (const file of files) {
		const before = readWorkspaceFileSnapshot({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.outboxPath,
			relPath: file.path,
			maxBytes: artifactLimits.maxBytes,
		});
		if (before === undefined) continue;
		const keySlot = `${file.path}\0${before.sha256}`;
		let idempotencyKey = idempotencyKeys?.get(keySlot);
		if (idempotencyKey === undefined) {
			const scope =
				runId !== undefined
					? `run:${runId}:${runEpoch ?? 0}`
					: syncId !== undefined
						? `sync:${syncId}`
						: `ad-hoc:${randomBytes(12).toString("hex")}`;
			idempotencyKey = createHash("sha256")
				.update(`${scope}\0${keySlot}`)
				.digest("hex");
			idempotencyKeys?.set(keySlot, idempotencyKey);
		}
		let publishedArtifact: RoomArtifact | undefined;
		const artifactPayload = {
			name: file.path,
			mediaType: file.mediaType,
			bytes: before.bytes.byteLength,
		};
		const initArtifactRes = await resolvedTransport.fetch(
			new URL(
				machinePaths.createWorkspaceArtifactUpload(workspaceId),
				serverUrl,
			),
			{
				method: "POST",
				headers: machineHeaders(token, activeTraceId, {
					"content-type": "application/json",
				}),
				body: JSON.stringify(artifactPayload),
				redirect: "error",
				requestClass: "sync-meta",
				signal,
			},
		);
		if (initArtifactRes.ok) {
			const parsed = CreatedWorkspaceArtifactUpload.safeParse(
				await initArtifactRes.json().catch(() => undefined),
			);
			const created = parsed.success ? parsed.data : undefined;
			if (created !== undefined && created.upload !== null) {
				const putTarget = new URL(created.upload.url, serverUrl);
				const putRes = await resolvedTransport.fetch(putTarget, {
					method: created.upload.method,
					headers: created.upload.headers,
					body: Uint8Array.from(before.bytes),
					redirect: "error",
					requestClass: "blob-transfer",
					signal,
				});
				if (!putRes.ok) {
					await putRes.body?.cancel();
					throw new WorkspaceSyncHttpError(
						`Failed to upload outbox artifact "${file.path}" (HTTP ${putRes.status}).`,
						putRes.status,
						responseTraceId(putRes, activeTraceId),
					);
				}
				await putRes.body?.cancel();
				const completeRes = await resolvedTransport.fetch(
					new URL(
						machinePaths.completeWorkspaceArtifactUpload(
							workspaceId,
							created.artifactId,
						),
						serverUrl,
					),
					{
						method: "POST",
						headers: machineHeaders(token, activeTraceId, {
							"content-type": "application/json",
							[machineIdempotencyKeyHeader]: idempotencyKey,
							...(runId === undefined ? {} : { [artifactRunHeader]: runId }),
							...(runId !== undefined && runEpoch !== undefined
								? { [machineRunEpochHeader]: String(runEpoch) }
								: {}),
						}),
						body: JSON.stringify(artifactPayload),
						redirect: "error",
						requestClass: "sync-meta",
						signal,
					},
				);
				if (completeRes.status !== 201) {
					await completeRes.body?.cancel();
					throw new WorkspaceSyncHttpError(
						`Failed to complete outbox artifact "${file.path}" (HTTP ${completeRes.status}).`,
						completeRes.status,
						responseTraceId(completeRes, activeTraceId),
					);
				}
				publishedArtifact = PublishedWorkspaceArtifact.parse(
					await completeRes.json(),
				).artifact;
			}
		} else if (initArtifactRes.status === 404) {
			await initArtifactRes.body?.cancel();
		} else {
			await initArtifactRes.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to initiate outbox artifact upload "${file.path}" (HTTP ${initArtifactRes.status}).`,
				initArtifactRes.status,
				responseTraceId(initArtifactRes, activeTraceId),
			);
		}
		if (publishedArtifact === undefined) {
			const response = await resolvedTransport.fetch(
				new URL(machinePaths.publishWorkspaceArtifact(workspaceId), serverUrl),
				{
					method: "POST",
					headers: machineHeaders(token, activeTraceId, {
						"content-type": file.mediaType,
						[artifactNameHeader]: encodeURIComponent(file.path),
						[machineIdempotencyKeyHeader]: idempotencyKey,
						...(runId === undefined ? {} : { [artifactRunHeader]: runId }),
						...(runId !== undefined && runEpoch !== undefined
							? { [machineRunEpochHeader]: String(runEpoch) }
							: {}),
					}),
					body: Uint8Array.from(before.bytes),
					redirect: "error",
					requestClass: "blob-transfer",
					signal,
				},
			);
			if (response.status !== 201) {
				await response.body?.cancel();
				throw new WorkspaceSyncHttpError(
					`Failed to publish outbox artifact "${file.path}" (HTTP ${response.status}).`,
					response.status,
					responseTraceId(response, activeTraceId),
				);
			}
			publishedArtifact = PublishedWorkspaceArtifact.parse(
				await response.json(),
			).artifact;
		}
		published.push(publishedArtifact);
		deleteWorkspaceFileIfUnchanged({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.outboxPath,
			relPath: file.path,
			expected: before,
			maxBytes: artifactLimits.maxBytes,
		});
	}

	return published;
};

const completeSync = async ({
	serverUrl,
	token,
	task,
	body,
	traceId,
	signal,
	transport,
}: {
	serverUrl: string;
	token: MachineToken;
	task: MachineSyncTask;
	body: CompleteWorkspaceSyncRequest;
	traceId: TraceId;
	signal?: AbortSignal;
	transport: MachineTransport;
}) => {
	const response = await transport.fetch(
		new URL(machinePaths.completeWorkspaceSync(task.syncId), serverUrl),
		{
			method: "POST",
			headers: machineHeaders(token, traceId, {
				"content-type": "application/json",
			}),
			body: JSON.stringify(body),
			redirect: "error",
			requestClass: "sync-meta",
			signal,
		},
	);
	await response.body?.cancel();
	if (!response.ok) {
		throw new WorkspaceSyncHttpError(
			`Failed to complete workspace sync ${task.syncId} (HTTP ${response.status}).`,
			response.status,
			responseTraceId(response, traceId),
		);
	}
};

export const executeSyncTask = async ({
	serverUrl,
	token,
	task,
	workspacesRoot,
	mounts,
	traceId,
	diagnostics,
	retryDelaysMs = [],
	signal,
	transport,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	task: MachineSyncTask;
	workspacesRoot: string;
	mounts: readonly DeclaredMount[];
	traceId?: TraceId;
	diagnostics?: MachineDiagnostics;
	retryDelaysMs?: readonly number[];
	signal?: AbortSignal;
	transport?: MachineTransport;
	fetch?: typeof fetch;
}): Promise<
	{ ok: true; remoteRevision?: number } | { ok: false; error: string }
> => {
	const activeTraceId = traceId ?? newId.trace();
	const resolvedTransport = resolveSyncTransport(transport, fetchImpl);
	function retried<T>(work: () => Promise<T>, progress?: () => number) {
		return retrySync(work, { delaysMs: retryDelaysMs, signal, progress });
	}
	try {
		const resolved = resolveExecutionWorkspace({
			workspaceId: task.workspaceId,
			backing: task.backing,
			workspacesRoot,
			mounts,
		});
		if (!resolved.ok) {
			throw new WorkspaceMountUnavailableError(resolved.detail);
		}
		const executionWs = resolved.workspace;
		if (
			task.direction === "pull" ||
			task.direction === "both" ||
			task.backing.kind === "host-mount"
		) {
			ensureExecutionWorkspace(executionWs);
		}
		let remoteRevision: number | undefined =
			task.backing.kind === "remote-desk" ? task.remoteRevision : undefined;

		if (task.direction === "pull" || task.direction === "both") {
			if (task.backing.kind === "remote-desk") {
				const pulled = await retried(() =>
					pullRemoteDesk({
						serverUrl,
						token,
						workspaceId: task.workspaceId,
						executionWs,
						keepUnsent: task.direction === "both",
						traceId: activeTraceId,
						signal,
						transport: resolvedTransport,
					}),
				);
				remoteRevision = pulled.revision;
			}
			const artifactsToStage =
				task.artifacts.length >= inlineJobArtifactsLimit
					? await retried(() =>
							fetchLatestArtifacts({
								serverUrl,
								token,
								workspaceId: task.workspaceId,
								traceId: activeTraceId,
								signal,
								transport: resolvedTransport,
							}),
						)
					: task.artifacts;
			await retried(() =>
				stageRoomArtifacts({
					serverUrl,
					token,
					workspaceId: task.workspaceId,
					artifacts: artifactsToStage,
					executionWs,
					traceId: activeTraceId,
					signal,
					transport: resolvedTransport,
				}),
			);
		}

		if (task.direction === "push" || task.direction === "both") {
			await retried(() =>
				publishOutboxArtifacts({
					serverUrl,
					token,
					workspaceId: task.workspaceId,
					syncId: task.syncId,
					executionWs,
					traceId: activeTraceId,
					signal,
					transport: resolvedTransport,
				}),
			);
			if (task.backing.kind === "remote-desk") {
				const storedShas = new Set<Sha256>();
				const pushed = await retried(
					() =>
						pushRemoteDesk({
							serverUrl,
							token,
							workspaceId: task.workspaceId,
							executionWs,
							expectedRevision: remoteRevision ?? task.remoteRevision,
							storedShas,
							traceId: activeTraceId,
							signal,
							transport: resolvedTransport,
						}),
					() => storedShas.size,
				);
				remoteRevision = pushed.revision;
			}
		}

		await completeSync({
			serverUrl,
			token,
			task,
			body: {
				ok: true,
				...(remoteRevision === undefined ? {} : { remoteRevision }),
			},
			traceId: activeTraceId,
			signal,
			transport: resolvedTransport,
		});
		diagnostics?.recordWorkspaceSync({
			workspaceId: task.workspaceId,
			syncId: task.syncId,
			status: "ok",
			traceId: activeTraceId,
		});
		return {
			ok: true,
			...(remoteRevision === undefined ? {} : { remoteRevision }),
		};
	} catch (error) {
		const classified = classifyMachineSyncError(error);
		const resolvedTraceId = classified.traceId ?? activeTraceId;
		diagnostics?.recordWorkspaceSync({
			workspaceId: task.workspaceId,
			syncId: task.syncId,
			status: "failed",
			...(classified.httpStatus === undefined
				? {}
				: { httpStatus: classified.httpStatus }),
			errorCode: classified.errorCode,
			traceId: resolvedTraceId,
		});
		const raw = error instanceof Error ? error.message : String(error);
		const message = raw.trim().slice(0, 400) || "Workspace sync failed.";
		if (!signal?.aborted) {
			await completeSync({
				serverUrl,
				token,
				task,
				body: { ok: false, error: message },
				traceId: resolvedTraceId,
				signal,
				transport: resolvedTransport,
			}).catch(() => {});
		}
		return { ok: false, error: message };
	}
};
