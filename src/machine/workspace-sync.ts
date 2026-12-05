import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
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
import { z } from "zod";
import type {
	ArtifactId,
	RunId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import {
	type CompleteWorkspaceSyncRequest,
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
import { versionHeaders } from "../../packages/contract/src/version.ts";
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
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	executionWorkspace,
	type LocalWorkspaceFile,
	resolveArtifactStagingPaths,
	scanOutboxFilesChecked,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
	WorkspaceScanLimitError,
	type WorkspaceScanOptions,
} from "../runtime/workspace.ts";

export type DeclaredMount = {
	name: MountName;
	label: string;
	rootPath: string;
};

export class WorkspaceSyncHttpError extends Error {
	override name = "WorkspaceSyncHttpError";
	readonly status: number;
	readonly retryable: boolean;

	constructor(message: string, status: number) {
		super(message);
		this.status = status;
		this.retryable = status === 429 || status >= 500;
	}
}

const maxDeclaredMounts = 32;
const protectedDeskTopLevel = new Set([
	".git",
	"node_modules",
	".pupa-scratch",
	"inbox",
	"outbox",
]);

const SyncedManifestState = z.object({
	revision: z.number().int().nonnegative(),
	paths: z.array(ArtifactName),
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
	extra?: Record<string, string>,
): Record<string, string> => ({
	...versionHeaders("machine"),
	authorization: `Bearer ${token}`,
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
	return !protectedDeskTopLevel.has(top);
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

const writeFileAtomically = (
	targetPath: string,
	bytes: Uint8Array,
	executable = false,
) => {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	const temp = join(
		dir,
		`.pupa-sync-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
	);
	try {
		writeFileSync(temp, bytes, { mode: executable ? 0o755 : 0o644 });
		if (process.platform !== "win32") {
			const mode = lstatSync(temp).mode & 0o777;
			const nextMode = executable
				? mode | ((mode & 0o444) >> 2) | 0o100
				: mode & ~0o111;
			if (nextMode !== mode) {
				chmodSync(temp, nextMode);
			}
		}
		renameSync(temp, targetPath);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {}
		throw error;
	}
};

const applyExecutableBit = (targetPath: string, executable: boolean) => {
	if (process.platform === "win32") return;
	const fd = openSync(
		targetPath,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
	);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			throw new Error(`Workspace target is not a regular file: ${targetPath}`);
		}
		const mode = stat.mode & 0o777;
		const nextMode = executable
			? mode | ((mode & 0o444) >> 2) | 0o100
			: mode & ~0o111;
		if (nextMode !== mode) {
			fchmodSync(fd, nextMode);
		}
	} finally {
		closeSync(fd);
	}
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

type RegularFileSnapshot = {
	bytes: Uint8Array;
	sha256: Sha256;
	dev: number;
	ino: number;
	mtimeMs: number;
	size: number;
};

const readRegularFileSnapshot = (
	absPath: string,
	maxBytes: number,
): RegularFileSnapshot | undefined => {
	let fd: number;
	try {
		fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch {
		return undefined;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) return undefined;
		const chunks: Buffer[] = [];
		const buf = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		for (;;) {
			const read = readSync(fd, buf, 0, buf.length, null);
			if (read === 0) break;
			total += read;
			if (total > maxBytes) return undefined;
			chunks.push(Buffer.from(buf.subarray(0, read)));
		}
		const bytes = Uint8Array.from(Buffer.concat(chunks, total));
		return {
			bytes,
			sha256: sha256Of(bytes),
			dev: stat.dev,
			ino: stat.ino,
			mtimeMs: stat.mtimeMs,
			size: bytes.byteLength,
		};
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
};

const sameFileSnapshot = (
	before: RegularFileSnapshot,
	after: RegularFileSnapshot | undefined,
): boolean =>
	after !== undefined &&
	after.dev === before.dev &&
	after.ino === before.ino &&
	after.mtimeMs === before.mtimeMs &&
	after.size === before.size &&
	after.sha256 === before.sha256;

const readRegularFileBytes = (
	absPath: string,
	maxBytes: number,
): Uint8Array | undefined => readRegularFileSnapshot(absPath, maxBytes)?.bytes;

const hashRegularFileIfPresent = (absPath: string): Sha256 | undefined => {
	let fd: number;
	try {
		fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch {
		return undefined;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > artifactLimits.maxBytes) return undefined;
		const hash = createHash("sha256");
		const buf = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		for (;;) {
			const read = readSync(fd, buf, 0, buf.length, null);
			if (read === 0) break;
			total += read;
			if (total > artifactLimits.maxBytes) return undefined;
			hash.update(buf.subarray(0, read));
		}
		return Sha256.parse(hash.digest("hex"));
	} finally {
		closeSync(fd);
	}
};

const syncedManifestPath = (executionWs: ExecutionWorkspace) =>
	join(executionWs.scratchDir, "synced-manifest.json");

const readSyncedManifest = (
	executionWs: ExecutionWorkspace,
): z.infer<typeof SyncedManifestState> | undefined => {
	try {
		const dirStat = lstatSync(resolve(executionWs.scratchDir));
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
		const manifestFile = syncedManifestPath(executionWs);
		const fileStat = lstatSync(manifestFile);
		if (fileStat.isSymbolicLink() || !fileStat.isFile()) return undefined;
		const raw = readFileSync(manifestFile, "utf8");
		const parsed = SyncedManifestState.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
};

const writeSyncedManifest = (
	executionWs: ExecutionWorkspace,
	state: { revision: number; paths: readonly ArtifactName[] },
) => {
	assertSafeDirectory(executionWs.scratchDir);
	const target = safeTargetPath(executionWs.scratchDir, "synced-manifest.json");
	const sorted = [...new Set(state.paths)].sort(compareStrings);
	const payload = `${JSON.stringify({ revision: state.revision, paths: sorted })}\n`;
	writeFileAtomically(target, new TextEncoder().encode(payload));
};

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
	signal,
	fetchImpl,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	signal?: AbortSignal;
	fetchImpl: typeof fetch;
}): Promise<WorkspaceManifest> => {
	const response = await fetchImpl(
		new URL(machinePaths.workspaceManifest(workspaceId), serverUrl),
		{
			method: "GET",
			headers: machineHeaders(token),
			redirect: "error",
			signal,
		},
	);
	if (!response.ok) {
		await response.body?.cancel();
		throw new WorkspaceSyncHttpError(
			`Failed to fetch workspace manifest (HTTP ${response.status}).`,
			response.status,
		);
	}
	return WorkspaceManifest.parse(await response.json());
};

export const pullRemoteDesk = async ({
	serverUrl,
	token,
	workspaceId,
	executionWs,
	signal,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	executionWs: ExecutionWorkspace;
	signal?: AbortSignal;
	fetch?: typeof fetch;
}): Promise<{ revision: number; downloaded: number }> => {
	ensureExecutionWorkspace(executionWs);
	assertSafeDirectory(executionWs.rootPath);
	const manifest = await fetchManifest({
		serverUrl,
		token,
		workspaceId,
		signal,
		fetchImpl,
	});
	const remoteEntries = manifest.files.filter((entry) =>
		isSafeDeskPath(entry.path),
	);
	const remotePaths = new Set<ArtifactName>(
		remoteEntries.map((entry) => entry.path),
	);

	// Remove obsolete tracked files and prune their empty parent directories
	// before materializing replacements so file<->directory transitions
	// (e.g. "foo" -> "foo/bar" and "foo/bar" -> "foo") succeed cleanly.
	const previous = readSyncedManifest(executionWs);
	if (previous !== undefined) {
		for (const stalePath of previous.paths) {
			if (remotePaths.has(stalePath) || !isSafeDeskPath(stalePath)) continue;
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

	for (const entry of remoteEntries) {
		const existing = localByPath.get(entry.path);
		const wantExecutable = entry.executable === true;
		if (existing !== undefined && existing.sha256 === entry.sha256) {
			if (existing.executable !== wantExecutable) {
				const targetPath = safeTargetPath(executionWs.rootPath, entry.path);
				applyExecutableBit(targetPath, wantExecutable);
			}
			continue;
		}
		const targetPath = safeTargetPath(executionWs.rootPath, entry.path);
		const response = await fetchImpl(
			new URL(
				machinePaths.downloadWorkspaceBlob(workspaceId, entry.sha256),
				serverUrl,
			),
			{
				method: "GET",
				headers: machineHeaders(token),
				redirect: "error",
				signal,
			},
		);
		if (!response.ok) {
			await response.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to download workspace file "${entry.path}" (HTTP ${response.status}).`,
				response.status,
			);
		}
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (sha256Of(bytes) !== entry.sha256) {
			throw new Error(`SHA-256 mismatch while downloading "${entry.path}".`);
		}
		writeFileAtomically(targetPath, bytes, wantExecutable);
		downloaded += 1;
	}

	writeSyncedManifest(executionWs, {
		revision: manifest.revision,
		paths: [...remotePaths],
	});

	return { revision: manifest.revision, downloaded };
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
	scanOptions,
	signal,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	executionWs: ExecutionWorkspace;
	runId?: RunId;
	runEpoch?: number;
	expectedRevision?: number;
	scanOptions?: WorkspaceScanOptions;
	signal?: AbortSignal;
	fetch?: typeof fetch;
}): Promise<{ revision: number; uploaded: number }> => {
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
		signal,
		fetchImpl,
	});
	if (remote.revision > 0) {
		if (!hadLocalRoot || previousSynced === undefined) {
			throw new WorkspaceDeskNotInitializedError(workspaceId);
		}
		if (previousSynced.revision !== remote.revision) {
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

	const knownShas = new Set<string>(remote.files.map((file) => file.sha256));
	let uploaded = 0;

	for (const file of localFiles) {
		if (knownShas.has(file.sha256)) continue;
		const bytes = readRegularFileBytes(file.absPath, artifactLimits.maxBytes);
		if (
			bytes === undefined ||
			bytes.byteLength !== file.bytes ||
			sha256Of(bytes) !== file.sha256
		) {
			throw new Error(`Workspace file "${file.path}" changed during push.`);
		}
		const response = await fetchImpl(
			new URL(
				machinePaths.uploadWorkspaceBlob(workspaceId, file.sha256),
				serverUrl,
			),
			{
				method: "PUT",
				headers: machineHeaders(token, {
					"content-type": "application/octet-stream",
				}),
				body: Uint8Array.from(bytes),
				redirect: "error",
				signal,
			},
		);
		if (!response.ok) {
			await response.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to upload workspace file "${file.path}" (HTTP ${response.status}).`,
				response.status,
			);
		}
		await response.body?.cancel();
		knownShas.add(file.sha256);
		uploaded += 1;
	}

	const commitRes = await fetchImpl(
		new URL(machinePaths.commitWorkspaceManifest(workspaceId), serverUrl),
		{
			method: "POST",
			headers: machineHeaders(token, {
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
			signal,
		},
	);
	if (!commitRes.ok) {
		await commitRes.body?.cancel();
		throw new WorkspaceSyncHttpError(
			`Failed to commit workspace manifest (HTTP ${commitRes.status}).`,
			commitRes.status,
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
	signal,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	artifacts: readonly JobArtifactInput[];
	executionWs: ExecutionWorkspace;
	signal?: AbortSignal;
	fetch?: typeof fetch;
}): Promise<{ staged: number; downloaded: number; removed: number }> => {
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
		if (desiredPaths.has(existing)) continue;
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
		const targetPath = safeTargetPath(executionWs.inboxPath, stagePath);
		if (hashRegularFileIfPresent(targetPath) === artifact.sha256) continue;
		const downloadTarget = new URL(
			artifact.downloadUrl ??
				machinePaths.downloadWorkspaceArtifact(workspaceId, artifact.id),
			serverUrl,
		);
		const headers =
			downloadTarget.origin === serverOrigin
				? machineHeaders(token)
				: undefined;
		const response = await fetchImpl(downloadTarget, {
			method: "GET",
			...(headers === undefined ? {} : { headers }),
			redirect: "error",
			signal,
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to download artifact "${artifact.name}" (HTTP ${response.status}).`,
				response.status,
			);
		}
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (sha256Of(bytes) !== artifact.sha256) {
			throw new Error(
				`SHA-256 mismatch while downloading artifact "${artifact.name}".`,
			);
		}
		writeFileAtomically(targetPath, bytes);
		downloaded += 1;
	}

	return { staged: desiredPaths.size, downloaded, removed };
};

export const fetchLatestArtifacts = async ({
	serverUrl,
	token,
	workspaceId,
	artifactIds,
	signal,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	workspaceId: WorkspaceId;
	artifactIds?: readonly ArtifactId[];
	signal?: AbortSignal;
	fetch?: typeof fetch;
}): Promise<JobArtifactInput[]> => {
	const url = new URL(machinePaths.workspaceArtifacts(workspaceId), serverUrl);
	if (artifactIds !== undefined) {
		url.searchParams.set("ids", artifactIds.join(","));
	}
	const response = await fetchImpl(url, {
		method: "GET",
		headers: machineHeaders(token),
		redirect: "error",
		signal,
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new WorkspaceSyncHttpError(
			`Failed to fetch workspace artifacts (HTTP ${response.status}).`,
			response.status,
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
	signal,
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
	signal?: AbortSignal;
	fetch?: typeof fetch;
}): Promise<RoomArtifact[]> => {
	const scannedOutbox = scanOutboxFilesChecked(executionWs.outboxPath);
	if (scannedOutbox.truncated !== null) {
		throw new WorkspaceScanLimitError(scannedOutbox.truncated);
	}
	const files = scannedOutbox.files;
	const published: RoomArtifact[] = [];

	for (const file of files) {
		const before = readRegularFileSnapshot(
			file.absPath,
			artifactLimits.maxBytes,
		);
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
		const response = await fetchImpl(
			new URL(machinePaths.publishWorkspaceArtifact(workspaceId), serverUrl),
			{
				method: "POST",
				headers: machineHeaders(token, {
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
				signal,
			},
		);
		if (response.status !== 201) {
			await response.body?.cancel();
			throw new WorkspaceSyncHttpError(
				`Failed to publish outbox artifact "${file.path}" (HTTP ${response.status}).`,
				response.status,
			);
		}
		const parsed = PublishedWorkspaceArtifact.parse(await response.json());
		published.push(parsed.artifact);
		const after = readRegularFileSnapshot(
			file.absPath,
			artifactLimits.maxBytes,
		);
		if (sameFileSnapshot(before, after)) {
			try {
				unlinkSync(file.absPath);
				pruneEmptyParents(file.absPath, executionWs.outboxPath);
			} catch {
				// Already gone.
			}
		}
	}

	return published;
};

const completeSync = async ({
	serverUrl,
	token,
	task,
	body,
	signal,
	fetchImpl,
}: {
	serverUrl: string;
	token: MachineToken;
	task: MachineSyncTask;
	body: CompleteWorkspaceSyncRequest;
	signal?: AbortSignal;
	fetchImpl: typeof fetch;
}) => {
	const response = await fetchImpl(
		new URL(machinePaths.completeWorkspaceSync(task.syncId), serverUrl),
		{
			method: "POST",
			headers: machineHeaders(token, {
				"content-type": "application/json",
			}),
			body: JSON.stringify(body),
			redirect: "error",
			signal,
		},
	);
	await response.body?.cancel();
	if (!response.ok) {
		throw new WorkspaceSyncHttpError(
			`Failed to complete workspace sync ${task.syncId} (HTTP ${response.status}).`,
			response.status,
		);
	}
};

export const executeSyncTask = async ({
	serverUrl,
	token,
	task,
	workspacesRoot,
	mounts,
	signal,
	fetch: fetchImpl = fetch,
}: {
	serverUrl: string;
	token: MachineToken;
	task: MachineSyncTask;
	workspacesRoot: string;
	mounts: readonly DeclaredMount[];
	signal?: AbortSignal;
	fetch?: typeof fetch;
}): Promise<
	{ ok: true; remoteRevision?: number } | { ok: false; error: string }
> => {
	try {
		const resolved = resolveExecutionWorkspace({
			workspaceId: task.workspaceId,
			backing: task.backing,
			workspacesRoot,
			mounts,
		});
		if (!resolved.ok) {
			throw new Error(resolved.detail);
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
				const pulled = await pullRemoteDesk({
					serverUrl,
					token,
					workspaceId: task.workspaceId,
					executionWs,
					signal,
					fetch: fetchImpl,
				});
				remoteRevision = pulled.revision;
			}
			const artifactsToStage =
				task.artifacts.length >= inlineJobArtifactsLimit
					? await fetchLatestArtifacts({
							serverUrl,
							token,
							workspaceId: task.workspaceId,
							signal,
							fetch: fetchImpl,
						})
					: task.artifacts;
			await stageRoomArtifacts({
				serverUrl,
				token,
				workspaceId: task.workspaceId,
				artifacts: artifactsToStage,
				executionWs,
				signal,
				fetch: fetchImpl,
			});
		}

		if (task.direction === "push" || task.direction === "both") {
			await publishOutboxArtifacts({
				serverUrl,
				token,
				workspaceId: task.workspaceId,
				syncId: task.syncId,
				executionWs,
				signal,
				fetch: fetchImpl,
			});
			if (task.backing.kind === "remote-desk") {
				const pushed = await pushRemoteDesk({
					serverUrl,
					token,
					workspaceId: task.workspaceId,
					executionWs,
					expectedRevision: remoteRevision ?? task.remoteRevision,
					signal,
					fetch: fetchImpl,
				});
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
			signal,
			fetchImpl,
		});
		return {
			ok: true,
			...(remoteRevision === undefined ? {} : { remoteRevision }),
		};
	} catch (error) {
		const raw = error instanceof Error ? error.message : String(error);
		const message = raw.trim().slice(0, 400) || "Workspace sync failed.";
		if (!signal?.aborted) {
			await completeSync({
				serverUrl,
				token,
				task,
				body: { ok: false, error: message },
				signal,
				fetchImpl,
			}).catch(() => {});
		}
		return { ok: false, error: message };
	}
};
