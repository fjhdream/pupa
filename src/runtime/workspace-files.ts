import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	ArtifactName,
	artifactLimits,
	type Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { hashContents } from "./hash-contents.ts";
import { unfinishedWriteName } from "./workspace-scan.ts";

function withinStrictPath(base: string, target: string): boolean {
	const rel = relative(base, target);
	return (
		rel !== "" &&
		rel !== ".." &&
		!rel.startsWith(`..${sep}`) &&
		!isAbsolute(rel)
	);
}

type FsStats = NonNullable<ReturnType<typeof lstatSync>>;

function lstatIfExists(path: string): FsStats | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") return undefined;
		throw error;
	}
}

export class WorkspaceMaterializationError extends Error {
	override name = "WorkspaceMaterializationError";
	readonly relPath: string;

	constructor(relPath: string, message: string) {
		super(message);
		this.relPath = relPath;
	}
}

function inspect(
	path: string,
	relPath: string,
	what: string,
): FsStats | undefined {
	try {
		return lstatIfExists(path);
	} catch {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unable to inspect ${what}`,
		);
	}
}

function isRealDirectory(stat: FsStats | undefined): stat is FsStats {
	return stat !== undefined && !stat.isSymbolicLink() && stat.isDirectory();
}

interface WorkspacePath {
	boundaryRoot: string;
	targetRoot: string;
	relPath: string;
}

// The directories that lead to a workspace file, as they were when checked.
interface DirectoryChain {
	resolvedBoundary: string;
	boundaryStat: FsStats;
	canonicalBoundary: string;
	resolvedTarget: string;
	targetStat: FsStats;
	canonicalTarget: string;
	currentDir: string;
	currentDirStat: FsStats;
	finalPath: string;
}

// Checks the boundary root, the target root and every parent directory of the
// file, and refuses any that is a link or lies outside its root. With "create",
// missing parents are made one non-recursive segment at a time and a missing
// root is refused. With "stop", anything missing gives undefined.
function walkDirectoryChain(
	path: WorkspacePath,
	missing: "create",
): DirectoryChain;
function walkDirectoryChain(
	path: WorkspacePath,
	missing: "stop",
): DirectoryChain | undefined;
function walkDirectoryChain(
	{ boundaryRoot, targetRoot, relPath }: WorkspacePath,
	missing: "create" | "stop",
): DirectoryChain | undefined {
	const parsed = ArtifactName.safeParse(relPath);
	if (!parsed.success || parsed.data !== relPath) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unsafe workspace path: ${relPath}`,
		);
	}

	const resolvedBoundary = resolve(boundaryRoot);
	const boundaryStat = inspect(
		resolvedBoundary,
		relPath,
		`workspace root: ${resolvedBoundary}`,
	);
	if (boundaryStat === undefined && missing === "stop") return undefined;
	if (!isRealDirectory(boundaryStat)) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to traverse unsafe workspace root: ${resolvedBoundary}`,
		);
	}
	const canonicalBoundary = realpathSync(resolvedBoundary);

	const resolvedTarget = resolve(targetRoot);
	let targetStat = boundaryStat;
	let canonicalTarget = canonicalBoundary;
	if (withinStrictPath(resolvedBoundary, resolvedTarget)) {
		const relTarget = relative(resolvedBoundary, resolvedTarget)
			.split(sep)
			.filter((seg) => seg !== "");
		let cursor = resolvedBoundary;
		for (const seg of relTarget) {
			cursor = join(cursor, seg);
			const segStat = inspect(
				cursor,
				relPath,
				`workspace directory: ${cursor}`,
			);
			if (segStat === undefined && missing === "stop") return undefined;
			if (!isRealDirectory(segStat)) {
				throw new WorkspaceMaterializationError(
					relPath,
					`Refusing to traverse symlink or non-directory root: ${cursor}`,
				);
			}
			targetStat = segStat;
		}
		canonicalTarget = realpathSync(resolvedTarget);
		if (!withinStrictPath(canonicalBoundary, canonicalTarget)) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace target directory escaped root: ${resolvedTarget}`,
			);
		}
	} else if (resolvedTarget !== resolvedBoundary) {
		const extStat = inspect(
			resolvedTarget,
			relPath,
			`target directory: ${resolvedTarget}`,
		);
		if (extStat === undefined && missing === "stop") return undefined;
		if (!isRealDirectory(extStat)) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Refusing to traverse unsafe target directory: ${resolvedTarget}`,
			);
		}
		targetStat = extStat;
		canonicalTarget = realpathSync(resolvedTarget);
	}

	const segments = parsed.data.split("/");
	const leaf = segments[segments.length - 1];
	if (leaf === undefined || leaf === "") {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unsafe workspace path: ${relPath}`,
		);
	}
	const parents = segments.slice(0, -1);
	let currentDir = canonicalTarget;
	let currentDirStat = targetStat;
	for (const segment of parents) {
		const nextDir = join(currentDir, segment);
		let stat = inspect(
			nextDir,
			relPath,
			`workspace directory along "${relPath}".`,
		);
		if (stat === undefined) {
			if (missing === "stop") return undefined;
			try {
				mkdirSync(nextDir);
			} catch (error) {
				const code =
					error instanceof Error && "code" in error ? error.code : undefined;
				if (code !== "EEXIST") {
					throw new WorkspaceMaterializationError(
						relPath,
						`Failed to create workspace directory along "${relPath}".`,
					);
				}
			}
			stat = inspect(
				nextDir,
				relPath,
				`created workspace directory along "${relPath}".`,
			);
		}
		if (!isRealDirectory(stat)) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Refusing to traverse symlink or non-directory along "${relPath}".`,
			);
		}
		const canonicalNext = realpathSync(nextDir);
		if (!withinStrictPath(canonicalTarget, canonicalNext)) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace directory escaped root along "${relPath}".`,
			);
		}
		currentDir = canonicalNext;
		currentDirStat = stat;
	}
	return {
		resolvedBoundary,
		boundaryStat,
		canonicalBoundary,
		resolvedTarget,
		targetStat,
		canonicalTarget,
		currentDir,
		currentDirStat,
		finalPath: join(currentDir, leaf),
	};
}

function recheckDirectoryChain(
	chain: DirectoryChain,
	relPath: string,
	doing: "accessing" | "materializing",
) {
	const recheckBoundary = lstatIfExists(chain.resolvedBoundary);
	if (
		!isRealDirectory(recheckBoundary) ||
		recheckBoundary.dev !== chain.boundaryStat.dev ||
		recheckBoundary.ino !== chain.boundaryStat.ino ||
		realpathSync(chain.resolvedBoundary) !== chain.canonicalBoundary
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace root changed while ${doing} "${relPath}".`,
		);
	}
	const recheckTarget = lstatIfExists(chain.resolvedTarget);
	if (
		!isRealDirectory(recheckTarget) ||
		recheckTarget.dev !== chain.targetStat.dev ||
		recheckTarget.ino !== chain.targetStat.ino ||
		realpathSync(chain.resolvedTarget) !== chain.canonicalTarget
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace target root changed while ${doing} "${relPath}".`,
		);
	}
	const recheckDir = lstatIfExists(chain.currentDir);
	if (
		!isRealDirectory(recheckDir) ||
		recheckDir.dev !== chain.currentDirStat.dev ||
		recheckDir.ino !== chain.currentDirStat.ino ||
		(chain.currentDir !== chain.canonicalTarget &&
			!withinStrictPath(chain.canonicalTarget, realpathSync(chain.currentDir)))
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace parent directory changed while ${doing} "${relPath}".`,
		);
	}
}

function permissionsFor(
	mode: number,
	modePolicy: "private" | "user",
	executable: boolean,
): number {
	if (modePolicy === "private") return executable ? 0o700 : 0o600;
	return executable ? mode | ((mode & 0o444) >> 2) | 0o100 : mode & ~0o111;
}

// Synchronously revalidates boundary root, target root, every parent directory
// segment (creating missing directories one non-recursive segment at a time),
// and leaf destination immediately before writing a temp file via
// O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW and re-verifying directory inodes/realpaths
// right before atomic rename. Prevents symlink-swap escapes across awaited downloads.
export function materializeWorkspaceFile({
	boundaryRoot,
	targetRoot,
	relPath,
	bytes,
	modePolicy,
	executable = false,
}: WorkspacePath & {
	bytes: Uint8Array;
	modePolicy: "private" | "user";
	executable?: boolean;
}): void {
	const chain = walkDirectoryChain(
		{ boundaryRoot, targetRoot, relPath },
		"create",
	);
	const { currentDir, finalPath } = chain;
	const leafStat = inspect(finalPath, relPath, `destination "${relPath}".`);
	if (
		leafStat !== undefined &&
		(leafStat.isSymbolicLink() || leafStat.isDirectory())
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to overwrite symlink or directory at "${relPath}".`,
		);
	}

	const tempPath = join(currentDir, unfinishedWriteName());
	const createMode =
		modePolicy === "private"
			? executable
				? 0o700
				: 0o600
			: executable
				? 0o755
				: 0o644;
	const openFlags =
		constants.O_CREAT |
		constants.O_EXCL |
		constants.O_WRONLY |
		(constants.O_NOFOLLOW ?? 0);
	let created = false;
	try {
		const fd = openSync(tempPath, openFlags, createMode);
		created = true;
		try {
			let offset = 0;
			while (offset < bytes.byteLength) {
				const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
				if (written <= 0) {
					throw new Error(`Short write while materializing "${relPath}".`);
				}
				offset += written;
			}
			if (process.platform !== "win32") {
				const fdStat = fstatSync(fd);
				const mode = fdStat.mode & 0o777;
				const nextMode = permissionsFor(mode, modePolicy, executable);
				if (nextMode !== mode) {
					fchmodSync(fd, nextMode);
				}
			}
		} finally {
			closeSync(fd);
		}

		// Re-verify boundary root, target root, parent directory inode + realpath,
		// and leaf path immediately before renameSync.
		recheckDirectoryChain(chain, relPath, "materializing");
		const recheckLeaf = lstatIfExists(finalPath);
		if (
			recheckLeaf !== undefined &&
			(recheckLeaf.isSymbolicLink() || recheckLeaf.isDirectory())
		) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Refusing to overwrite symlink or directory at "${relPath}".`,
			);
		}
		renameSync(tempPath, finalPath);
		created = false;
	} catch (error) {
		if (created) {
			try {
				unlinkSync(tempPath);
			} catch {
				// The write already failed. That error is the one to report.
			}
		}
		throw error;
	}
}

export interface RegularFileSnapshot {
	bytes: Uint8Array;
	sha256: Sha256;
	dev: number;
	ino: number;
	mtimeMs: number;
	size: number;
}

type FileFingerprint = Omit<RegularFileSnapshot, "bytes">;

export function sameRegularFileSnapshot(
	before: RegularFileSnapshot,
	after: FileFingerprint | undefined,
): boolean {
	return (
		after !== undefined &&
		after.dev === before.dev &&
		after.ino === before.ino &&
		after.mtimeMs === before.mtimeMs &&
		after.size === before.size &&
		after.sha256 === before.sha256
	);
}

// Undefined when the file or a directory that leads to it is missing.
function findExistingFile(path: WorkspacePath): DirectoryChain | undefined {
	const chain = walkDirectoryChain(path, "stop");
	if (chain === undefined) return undefined;
	const { relPath } = path;
	const leafStat = inspect(
		chain.finalPath,
		relPath,
		`workspace file "${relPath}".`,
	);
	if (leafStat === undefined) return undefined;
	if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to access symlink or non-file at "${relPath}".`,
		);
	}
	return chain;
}

function fingerprintFromPath(
	finalPath: string,
	maxBytes: number,
	relPath: string,
	chunks?: Buffer[],
): FileFingerprint | undefined {
	let fd: number;
	try {
		fd = openSync(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") {
			throw new WorkspaceMaterializationError(
				relPath,
				`Refusing to follow symlink at "${relPath}".`,
			);
		}
		return undefined;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) return undefined;
		const digest = hashContents(fd, maxBytes, chunks);
		if (digest === undefined) return undefined;
		return {
			...digest,
			dev: stat.dev,
			ino: stat.ino,
			mtimeMs: stat.mtimeMs,
		};
	} finally {
		closeSync(fd);
	}
}

interface WorkspaceFile extends WorkspacePath {
	maxBytes?: number;
}

function fingerprintWorkspaceFile(file: WorkspaceFile, chunks?: Buffer[]) {
	const chain = findExistingFile(file);
	if (chain === undefined) return undefined;
	const fingerprint = fingerprintFromPath(
		chain.finalPath,
		file.maxBytes ?? artifactLimits.maxBytes,
		file.relPath,
		chunks,
	);
	recheckDirectoryChain(chain, file.relPath, "accessing");
	return fingerprint;
}

export function hashWorkspaceFile(file: WorkspaceFile) {
	return fingerprintWorkspaceFile(file)?.sha256;
}

export function readWorkspaceFileSnapshot(
	file: WorkspaceFile,
): RegularFileSnapshot | undefined {
	const chunks: Buffer[] = [];
	const fingerprint = fingerprintWorkspaceFile(file, chunks);
	if (fingerprint === undefined) return undefined;
	return { ...fingerprint, bytes: Buffer.concat(chunks, fingerprint.size) };
}

export function deleteWorkspaceFileIfUnchanged({
	boundaryRoot,
	targetRoot,
	relPath,
	expected,
	maxBytes = artifactLimits.maxBytes,
}: WorkspaceFile & { expected: RegularFileSnapshot }): boolean {
	const chain = findExistingFile({ boundaryRoot, targetRoot, relPath });
	if (chain === undefined) return false;
	const after = fingerprintFromPath(chain.finalPath, maxBytes, relPath);
	if (!sameRegularFileSnapshot(expected, after)) return false;
	recheckDirectoryChain(chain, relPath, "accessing");
	const recheckLeaf = lstatIfExists(chain.finalPath);
	if (recheckLeaf === undefined) return false;
	if (recheckLeaf.isSymbolicLink() || !recheckLeaf.isFile()) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to delete symlink or non-file at "${relPath}".`,
		);
	}
	if (recheckLeaf.dev !== expected.dev || recheckLeaf.ino !== expected.ino) {
		return false;
	}
	try {
		unlinkSync(chain.finalPath);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") return false;
		throw error;
	}
	// Safely prune empty parent directories strictly inside canonicalTarget.
	let dir = chain.currentDir;
	while (withinStrictPath(chain.canonicalTarget, dir)) {
		try {
			if (!isRealDirectory(lstatIfExists(dir))) break;
			if (!withinStrictPath(chain.canonicalTarget, realpathSync(dir))) {
				break;
			}
			if (readdirSync(dir).length > 0) break;
			rmdirSync(dir);
		} catch {
			break;
		}
		dir = dirname(dir);
	}
	return true;
}

export function setWorkspaceFileExecutable({
	boundaryRoot,
	targetRoot,
	relPath,
	executable,
	modePolicy,
}: WorkspacePath & {
	executable: boolean;
	modePolicy: "private" | "user";
}): void {
	if (process.platform === "win32") return;
	const chain = findExistingFile({ boundaryRoot, targetRoot, relPath });
	if (chain === undefined) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace target not found: ${relPath}`,
		);
	}
	let fd: number;
	try {
		fd = openSync(
			chain.finalPath,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
		);
	} catch {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to follow symlink at "${relPath}".`,
		);
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace target is not a regular file: ${relPath}`,
			);
		}
		recheckDirectoryChain(chain, relPath, "accessing");
		const mode = stat.mode & 0o777;
		const nextMode = permissionsFor(mode, modePolicy, executable);
		if (nextMode !== mode) {
			fchmodSync(fd, nextMode);
		}
	} finally {
		closeSync(fd);
	}
}
