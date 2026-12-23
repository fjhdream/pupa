import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import {
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { isCheckPayload } from "../../packages/contract/src/checks.ts";
import {
	chatAssetsSubdir,
	isChatAssetInboxPath,
} from "../../packages/contract/src/delivery-plan.ts";
import { isHandoffPayload } from "../../packages/contract/src/handoff.ts";
import {
	type ArtifactId,
	newId,
	type WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	artifactLimits,
	DeliverableDirective,
	Sha256,
	WorkspaceSyncDirective,
} from "../../packages/contract/src/workspaces.ts";
import { isGitRepository, namesGitInternals } from "./git-repositories.ts";

export type ExecutionWorkspace = {
	id: WorkspaceId;
	rootPath: string;
	inboxPath: string;
	outboxPath: string;
	scratchDir: string;
	redactRoots: readonly string[];
};

export const executionWorkspace = (input: {
	id?: WorkspaceId;
	rootPath: string;
	scratchDir?: string;
	redactRoots?: readonly string[];
}): ExecutionWorkspace => {
	const root = resolve(input.rootPath);
	const seen = new Set<string>();
	const redactRoots: string[] = [];
	for (const candidate of [root, ...(input.redactRoots ?? [])]) {
		if (candidate === "" || seen.has(candidate)) continue;
		seen.add(candidate);
		redactRoots.push(candidate);
	}
	return {
		id: input.id ?? newId.workspace(),
		rootPath: root,
		inboxPath: join(root, "inbox"),
		outboxPath: join(root, "outbox"),
		scratchDir: resolve(input.scratchDir ?? join(root, ".pupa-scratch")),
		redactRoots,
	};
};

const ensureSafeDir = (dirPath: string): boolean => {
	try {
		const stat = lstatSync(dirPath);
		return !stat.isSymbolicLink() && stat.isDirectory();
	} catch {
		mkdirSync(dirPath, { recursive: true });
		return true;
	}
};

export const ensureExecutionWorkspace = (
	ws: ExecutionWorkspace,
): ExecutionWorkspace => {
	if (!ensureSafeDir(ws.rootPath)) return ws;
	ensureSafeDir(ws.inboxPath);
	ensureSafeDir(ws.outboxPath);
	ensureSafeDir(ws.scratchDir);
	return ws;
};

const stripCr = (line: string) =>
	line.endsWith("\r") ? line.slice(0, -1) : line;

const openFence = (line: string) => {
	const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(stripCr(line));
	if (match === null) return undefined;
	const marker = match[2] ?? "";
	const info = match[3] ?? "";
	if (marker.startsWith("`") && info.includes("`")) return undefined;
	return marker;
};

const fenceInfo = (line: string, marker: string) => {
	const plain = stripCr(line);
	return plain.slice(plain.indexOf(marker) + marker.length).trim();
};

const closesFence = (line: string, marker: string) => {
	const char = marker[0] ?? "";
	return new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`).test(
		stripCr(line),
	);
};

const readFence = (lines: readonly string[], start: number, marker: string) => {
	let index = start + 1;
	while (index < lines.length && !closesFence(lines[index] ?? "", marker)) {
		index += 1;
	}
	const closed = index < lines.length;
	return { closed, end: closed ? index + 1 : lines.length };
};

const deliverableDirectiveKeys = new Set(
	Object.keys(DeliverableDirective.shape),
);

function isDeliverableDirective(json: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return false;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return false;
	}
	const keys = Object.keys(parsed);
	if (
		keys.length === 0 ||
		!keys.every((key) => deliverableDirectiveKeys.has(key))
	) {
		return false;
	}
	return DeliverableDirective.safeParse(parsed).success;
}

const isTrailingControl = (
	lines: readonly string[],
	start: number,
): boolean => {
	let index = start;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		if (line.trim() === "") {
			index += 1;
			continue;
		}
		const marker = openFence(line);
		if (marker !== "```") return false;
		const info = fenceInfo(line, marker);
		const block = readFence(lines, index, marker);
		if (!block.closed) return false;
		if (info.startsWith("pupa-context")) {
			index = block.end;
			continue;
		}
		if (
			info === "pupa-deliverable" &&
			isDeliverableDirective(lines.slice(index + 1, block.end - 1).join("\n"))
		) {
			index = block.end;
			continue;
		}
		if (
			info === "pupa-handoff" &&
			isHandoffPayload(lines.slice(index + 1, block.end - 1).join("\n"))
		) {
			index = block.end;
			continue;
		}
		if (
			info === "pupa-check" &&
			isCheckPayload(lines.slice(index + 1, block.end - 1).join("\n"))
		) {
			index = block.end;
			continue;
		}
		return false;
	}
	return true;
};

const syncDirectiveKeys = new Set(Object.keys(WorkspaceSyncDirective.shape));

const syncDirectiveOf = (json: string): WorkspaceSyncDirective | undefined => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return undefined;
	}
	if (!Object.keys(parsed).every((key) => syncDirectiveKeys.has(key))) {
		return undefined;
	}
	const result = WorkspaceSyncDirective.safeParse(parsed);
	return result.success ? result.data : undefined;
};

export const parseSyncDirective = (
	reply: string,
): { text: string; directive: WorkspaceSyncDirective | null } => {
	const lines = reply.split("\n");
	const kept: string[] = [];
	let directive: WorkspaceSyncDirective | null = null;
	let removed = false;
	let index = 0;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const marker = openFence(line);
		if (marker === undefined) {
			kept.push(line);
			index += 1;
			continue;
		}
		const block = readFence(lines, index, marker);
		const info = fenceInfo(line, marker);
		const found =
			marker === "```" && info === "pupa-sync" && block.closed
				? syncDirectiveOf(lines.slice(index + 1, block.end - 1).join("\n"))
				: undefined;
		if (found !== undefined && isTrailingControl(lines, block.end)) {
			directive = found;
			removed = true;
			index = block.end;
			if (
				kept.at(-1)?.trim() === "" &&
				index < lines.length &&
				(lines[index] ?? "").trim() === ""
			) {
				index += 1;
			}
			continue;
		}
		kept.push(...lines.slice(index, block.end));
		index = block.end;
	}
	return {
		text: removed ? kept.join("\n").trim() : reply,
		directive,
	};
};

export type LocalWorkspaceFile = {
	path: ArtifactName;
	absPath: string;
	bytes: number;
	sha256: Sha256;
	mediaType: string;
	executable: boolean;
};

export type WorkspaceScanTruncation = {
	reason:
		| "file-too-large"
		| "too-many-files"
		| "total-bytes-exceeded"
		| "unreadable"
		| "invalid-path";
	path: string;
};

export type WorkspaceScanOptions = {
	ignoreTopLevel?: readonly string[];
	maxBytes?: number;
	maxFiles?: number;
	maxTotalBytes?: number;
};

export class WorkspaceScanLimitError extends Error {
	override name = "WorkspaceScanLimitError";
	readonly truncation: WorkspaceScanTruncation;

	constructor(truncation: WorkspaceScanTruncation) {
		super(
			`Cannot sync workspace: "${truncation.path}" exceeds workspace sync limits (${truncation.reason}). Remote manifest was not replaced.`,
		);
		this.truncation = truncation;
	}
}

const mediaTypes: Readonly<Record<string, string>> = {
	".pptx":
		"application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".docx":
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pdf": "application/pdf",
	".txt": "text/plain",
	".md": "text/markdown",
	".csv": "text/csv",
	".json": "application/json",
	".html": "text/html",
	".xml": "application/xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".zip": "application/zip",
	".tar": "application/x-tar",
	".gz": "application/gzip",
	".ts": "text/typescript",
	".tsx": "text/typescript",
	".js": "text/javascript",
	".jsx": "text/javascript",
	".py": "text/x-python",
	".go": "text/x-go",
	".rs": "text/x-rust",
	".sql": "application/sql",
	".css": "text/css",
};

export const guessMediaType = (filePath: string): string =>
	mediaTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";

const defaultIgnoreTopLevel = [
	"node_modules",
	".pupa-scratch",
	"inbox",
	"outbox",
] as const;

const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type HashRegularFileResult =
	| { kind: "ok"; bytes: number; sha256: Sha256; executable: boolean }
	| { kind: "skip" }
	| { kind: "too-large" }
	| { kind: "unreadable" };

const hashContents = (fd: number, maxBytes: number, chunks?: Buffer[]) => {
	const hash = createHash("sha256");
	const chunk = Buffer.allocUnsafe(64 * 1024);
	let size = 0;
	for (;;) {
		const read = readSync(fd, chunk, 0, chunk.length, null);
		if (read === 0) break;
		size += read;
		if (size > maxBytes) return undefined;
		const data = chunk.subarray(0, read);
		hash.update(data);
		chunks?.push(Buffer.from(data));
	}
	return { size, sha256: Sha256.parse(hash.digest("hex")) };
};

const hashRegularFile = (
	absPath: string,
	maxBytes: number,
): HashRegularFileResult => {
	let fd: number;
	try {
		fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		const code =
			error instanceof Error && "code" in error
				? String((error as NodeJS.ErrnoException).code)
				: "";
		if (code === "ENOENT" || code === "ELOOP") return { kind: "skip" };
		return { kind: "unreadable" };
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { kind: "skip" };
		if (stat.size > maxBytes) return { kind: "too-large" };
		const executable =
			process.platform !== "win32" && (stat.mode & 0o111) !== 0;
		const digest = hashContents(fd, maxBytes);
		if (digest === undefined) return { kind: "too-large" };
		return {
			kind: "ok",
			bytes: digest.size,
			sha256: digest.sha256,
			executable,
		};
	} catch {
		return { kind: "unreadable" };
	} finally {
		closeSync(fd);
	}
};

export const scanWorkspaceFilesChecked = (
	rootPath: string,
	options?: WorkspaceScanOptions,
): {
	files: LocalWorkspaceFile[];
	truncated: WorkspaceScanTruncation | null;
} => {
	const root = resolve(rootPath);
	try {
		const rootStat = lstatSync(root);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			return { files: [], truncated: null };
		}
	} catch {
		return { files: [], truncated: null };
	}
	const ignored = new Set(options?.ignoreTopLevel ?? defaultIgnoreTopLevel);
	const maxBytes = options?.maxBytes ?? artifactLimits.maxBytes;
	const maxFiles = options?.maxFiles ?? artifactLimits.maxWorkspaceFiles;
	const maxTotalBytes =
		options?.maxTotalBytes ?? artifactLimits.maxWorkspaceTotalBytes;
	const found: LocalWorkspaceFile[] = [];
	let totalBytes = 0;
	let truncated: WorkspaceScanTruncation | null = null;

	const walk = (dir: string, prefix: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir).sort(compareStrings);
		} catch {
			truncated ??= { reason: "unreadable", path: prefix || "." };
			return;
		}
		if (isGitRepository(dir)) return;
		for (const entry of entries) {
			if (entry === ".DS_Store" || namesGitInternals(entry)) continue;
			if (prefix === "" && ignored.has(entry)) continue;
			const absPath = join(dir, entry);
			let stat: ReturnType<typeof lstatSync>;
			try {
				stat = lstatSync(absPath);
			} catch {
				continue;
			}
			if (stat.isSymbolicLink()) continue;
			const relPath = prefix === "" ? entry : `${prefix}/${entry}`;
			if (stat.isDirectory()) {
				walk(absPath, relPath);
				continue;
			}
			if (!stat.isFile()) continue;
			if (found.length >= maxFiles) {
				truncated ??= { reason: "too-many-files", path: relPath };
				return;
			}
			if (stat.size > maxBytes) {
				truncated ??= { reason: "file-too-large", path: relPath };
				continue;
			}
			if (totalBytes + stat.size > maxTotalBytes) {
				truncated ??= { reason: "total-bytes-exceeded", path: relPath };
				continue;
			}
			const parsedName = ArtifactName.safeParse(relPath);
			if (!parsedName.success || parsedName.data !== relPath) {
				truncated ??= { reason: "invalid-path", path: relPath };
				continue;
			}
			const remaining = Math.min(maxBytes, maxTotalBytes - totalBytes);
			const hashed = hashRegularFile(absPath, remaining);
			if (hashed.kind === "skip") continue;
			if (hashed.kind === "unreadable") {
				truncated ??= { reason: "unreadable", path: relPath };
				continue;
			}
			if (hashed.kind === "too-large") {
				truncated ??= {
					reason:
						maxBytes <= maxTotalBytes - totalBytes
							? "file-too-large"
							: "total-bytes-exceeded",
					path: relPath,
				};
				continue;
			}
			totalBytes += hashed.bytes;
			found.push({
				path: parsedName.data,
				absPath,
				bytes: hashed.bytes,
				sha256: hashed.sha256,
				mediaType: guessMediaType(absPath),
				executable: hashed.executable,
			});
		}
	};

	walk(root, "");
	return {
		files: found.sort((a, b) => compareStrings(a.path, b.path)),
		truncated,
	};
};

export const scanWorkspaceFiles = (
	rootPath: string,
	options?: WorkspaceScanOptions,
): LocalWorkspaceFile[] => scanWorkspaceFilesChecked(rootPath, options).files;

export const scanOutboxFilesChecked = (
	outboxPath: string,
): { files: LocalWorkspaceFile[]; truncated: WorkspaceScanTruncation | null } =>
	scanWorkspaceFilesChecked(outboxPath, { ignoreTopLevel: [] });

export const scanOutboxFiles = (outboxPath: string): LocalWorkspaceFile[] =>
	scanOutboxFilesChecked(outboxPath).files;

const maxPathSegmentBytes = 255;
const maxDisambiguatedExtChars = 24;
const maxDisambiguatedExtBytes = 48;

const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8");

const hasOversizedSegment = (relPath: string): boolean =>
	relPath
		.split("/")
		.some((segment) => utf8Bytes(segment) > maxPathSegmentBytes);

const sliceUtf8Safe = (
	value: string,
	maxUnits: number,
	maxBytes: number,
): string => {
	if (maxUnits <= 0 || maxBytes <= 0) return "";
	let out = "";
	let bytes = 0;
	for (const char of value) {
		const charBytes = utf8Bytes(char);
		if (out.length + char.length > maxUnits || bytes + charBytes > maxBytes) {
			break;
		}
		out += char;
		bytes += charBytes;
	}
	return out;
};

const disambiguateArtifactPath = (
	name: ArtifactName,
	suffix: string,
): ArtifactName => {
	const slash = name.lastIndexOf("/");
	const dir = slash === -1 ? "" : name.slice(0, slash + 1);
	const base = slash === -1 ? name : name.slice(slash + 1);
	const dot = base.lastIndexOf(".");
	const rawExt = dot > 0 ? base.slice(dot) : "";
	const ext =
		rawExt.length <= maxDisambiguatedExtChars &&
		utf8Bytes(rawExt) <= maxDisambiguatedExtBytes
			? rawExt
			: "";
	const stem = ext !== "" ? base.slice(0, dot) : base;

	const tryFormat = (
		prefix: string,
		stemSource: string,
		tag: string,
		extension: string,
	): ArtifactName | undefined => {
		if (prefix !== "" && hasOversizedSegment(prefix.slice(0, -1))) {
			return undefined;
		}
		const charBudget =
			artifactLimits.maxNameChars -
			prefix.length -
			tag.length -
			extension.length;
		const byteBudget =
			maxPathSegmentBytes - utf8Bytes(tag) - utf8Bytes(extension);
		if (charBudget < 1 || byteBudget < 1) return undefined;
		const trimmed = sliceUtf8Safe(stemSource, charBudget, byteBudget);
		const safeStem =
			(prefix === "" ? trimmed.trimStart() : trimmed).trim() === ""
				? "f"
				: prefix === ""
					? trimmed.trimStart()
					: trimmed;
		const candidate = `${prefix}${safeStem}${tag}${extension}`;
		if (
			candidate.length > artifactLimits.maxNameChars ||
			hasOversizedSegment(candidate)
		) {
			return undefined;
		}
		const parsed = ArtifactName.safeParse(candidate);
		return parsed.success && parsed.data === candidate
			? parsed.data
			: undefined;
	};

	// 1. Preserve directory and bounded extension when they fit within char and byte limits.
	const withDirAndExt = tryFormat(dir, stem, suffix, ext);
	if (withDirAndExt !== undefined) return withDirAndExt;

	// 2. Preserve directory without extension if extension pushed it over.
	if (ext !== "") {
		const withDirOnly = tryFormat(dir, base, suffix, "");
		if (withDirOnly !== undefined) return withDirOnly;
	}

	// 3. Fall back to a flat root path when the directory prefix consumes the budget.
	const flatWithExt = tryFormat("", stem, suffix, ext);
	if (flatWithExt !== undefined) return flatWithExt;
	const flatNoExt = tryFormat("", base, suffix, "");
	if (flatNoExt !== undefined) return flatNoExt;

	// 4. Last-resort bounded hash tag if the suffix itself exceeds limits.
	const shortHash = createHash("sha256")
		.update(`${name}\0${suffix}`)
		.digest("hex")
		.slice(0, 16);
	return ArtifactName.parse(`artifact__${shortHash}`);
};

// Resolves inbox staging paths for a set of artifacts so simultaneous
// prefix conflicts (e.g. "foo" alongside "foo/bar"), multi-version pulls of
// the same lineage, or >255-byte UTF-8 segments never block room synchronization.
const reserveArtifactInboxPath = (name: ArtifactName): string =>
	isChatAssetInboxPath(name) ? `artifacts/${name}` : name;

export const resolveArtifactStagingPaths = <
	T extends { id: ArtifactId; name: ArtifactName; version: number },
>(
	artifacts: readonly T[],
): Array<{ artifact: T; stagePath: ArtifactName }> => {
	const dirPrefixes = new Set<string>();
	const nameCounts = new Map<string, number>();
	const baseNames = artifacts.map((artifact) =>
		reserveArtifactInboxPath(artifact.name),
	);
	for (const baseName of baseNames) {
		nameCounts.set(baseName, (nameCounts.get(baseName) ?? 0) + 1);
		const parts = baseName.split("/");
		for (let i = 1; i < parts.length; i += 1) {
			dirPrefixes.add(parts.slice(0, i).join("/"));
		}
	}
	const used = new Set<string>();
	const resolved: Array<{ artifact: T; stagePath: ArtifactName }> = [];
	for (let index = 0; index < artifacts.length; index += 1) {
		const artifact = artifacts[index];
		const baseName = baseNames[index];
		if (artifact === undefined || baseName === undefined) continue;
		const parsedBase = ArtifactName.safeParse(baseName);
		const validBase = parsedBase.success && parsedBase.data === baseName;
		const conflicts =
			!validBase ||
			(nameCounts.get(baseName) ?? 0) > 1 ||
			dirPrefixes.has(baseName) ||
			used.has(baseName) ||
			hasOversizedSegment(baseName);
		let stagePath: ArtifactName;
		if (conflicts) {
			let sourceName: ArtifactName;
			if (validBase) {
				sourceName = parsedBase.data;
			} else if (isChatAssetInboxPath(artifact.name)) {
				const tail = artifact.name
					.slice(chatAssetsSubdir.length)
					.replace(/^\/+/, "");
				const baseTail = tail.split("/").filter(Boolean).at(-1) ?? "file";
				const trimmed =
					sliceUtf8Safe(baseTail, 80, 120)
						.replace(/^\.+|\.+$/g, "")
						.trim() || "file";
				const safe = ArtifactName.safeParse(`artifacts/${trimmed}`);
				sourceName = safe.success
					? safe.data
					: ArtifactName.parse("artifacts/file");
			} else {
				sourceName = artifact.name;
			}
			let attempt = 0;
			for (;;) {
				const tag =
					attempt === 0
						? `__v${artifact.version}_${artifact.id}`
						: `__v${artifact.version}_${artifact.id}_${attempt}`;
				const candidate = disambiguateArtifactPath(sourceName, tag);
				if (
					!isChatAssetInboxPath(candidate) &&
					!used.has(candidate) &&
					!dirPrefixes.has(candidate)
				) {
					stagePath = candidate;
					break;
				}
				attempt += 1;
			}
		} else {
			stagePath = parsedBase.data;
		}
		used.add(stagePath);
		resolved.push({ artifact, stagePath });
	}
	return resolved;
};

const withinStrictPath = (base: string, target: string): boolean => {
	const rel = relative(base, target);
	return (
		rel !== "" &&
		rel !== ".." &&
		!rel.startsWith(`..${sep}`) &&
		!isAbsolute(rel)
	);
};

type FsStats = NonNullable<ReturnType<typeof lstatSync>>;

const lstatIfExists = (path: string): FsStats | undefined => {
	try {
		return lstatSync(path);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") return undefined;
		throw error;
	}
};

export class WorkspaceMaterializationError extends Error {
	override name = "WorkspaceMaterializationError";
	readonly relPath: string;

	constructor(relPath: string, message: string) {
		super(message);
		this.relPath = relPath;
	}
}

// Synchronously revalidates boundary root, target root, every parent directory
// segment (creating missing directories one non-recursive segment at a time),
// and leaf destination immediately before writing a temp file via
// O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW and re-verifying directory inodes/realpaths
// right before atomic rename. Prevents symlink-swap escapes across awaited downloads.
export const materializeWorkspaceFile = ({
	boundaryRoot,
	targetRoot,
	relPath,
	bytes,
	modePolicy,
	executable = false,
}: {
	boundaryRoot: string;
	targetRoot: string;
	relPath: string;
	bytes: Uint8Array;
	modePolicy: "private" | "user";
	executable?: boolean;
}): void => {
	const parsed = ArtifactName.safeParse(relPath);
	if (!parsed.success || parsed.data !== relPath) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unsafe workspace path: ${relPath}`,
		);
	}

	const resolvedBoundary = resolve(boundaryRoot);
	let boundaryStat: ReturnType<typeof lstatSync> | undefined;
	try {
		boundaryStat = lstatIfExists(resolvedBoundary);
	} catch {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unable to inspect workspace root: ${resolvedBoundary}`,
		);
	}
	if (
		boundaryStat === undefined ||
		boundaryStat.isSymbolicLink() ||
		!boundaryStat.isDirectory()
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to traverse unsafe workspace root: ${resolvedBoundary}`,
		);
	}
	const canonicalBoundary = realpathSync(resolvedBoundary);

	const resolvedTarget = resolve(targetRoot);
	let targetStat: ReturnType<typeof lstatSync>;
	let canonicalTarget: string;
	if (resolvedTarget === resolvedBoundary) {
		targetStat = boundaryStat;
		canonicalTarget = canonicalBoundary;
	} else if (withinStrictPath(resolvedBoundary, resolvedTarget)) {
		const relTarget = relative(resolvedBoundary, resolvedTarget)
			.split(sep)
			.filter((seg) => seg !== "");
		let cursor = resolvedBoundary;
		let lastStat: ReturnType<typeof lstatSync> = boundaryStat;
		for (const seg of relTarget) {
			cursor = join(cursor, seg);
			let segStat: ReturnType<typeof lstatSync> | undefined;
			try {
				segStat = lstatIfExists(cursor);
			} catch {
				throw new WorkspaceMaterializationError(
					relPath,
					`Unable to inspect workspace directory: ${cursor}`,
				);
			}
			if (
				segStat === undefined ||
				segStat.isSymbolicLink() ||
				!segStat.isDirectory()
			) {
				throw new WorkspaceMaterializationError(
					relPath,
					`Refusing to traverse symlink or non-directory root: ${cursor}`,
				);
			}
			lastStat = segStat;
		}
		targetStat = lastStat;
		canonicalTarget = realpathSync(resolvedTarget);
		if (!withinStrictPath(canonicalBoundary, canonicalTarget)) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace target directory escaped root: ${resolvedTarget}`,
			);
		}
	} else {
		let extStat: ReturnType<typeof lstatSync> | undefined;
		try {
			extStat = lstatIfExists(resolvedTarget);
		} catch {
			throw new WorkspaceMaterializationError(
				relPath,
				`Unable to inspect target directory: ${resolvedTarget}`,
			);
		}
		if (
			extStat === undefined ||
			extStat.isSymbolicLink() ||
			!extStat.isDirectory()
		) {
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
		let stat: ReturnType<typeof lstatSync> | undefined;
		try {
			stat = lstatIfExists(nextDir);
		} catch {
			throw new WorkspaceMaterializationError(
				relPath,
				`Unable to inspect workspace directory along "${relPath}".`,
			);
		}
		if (stat === undefined) {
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
			try {
				stat = lstatIfExists(nextDir);
			} catch {
				throw new WorkspaceMaterializationError(
					relPath,
					`Unable to inspect created workspace directory along "${relPath}".`,
				);
			}
		}
		if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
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

	const finalPath = join(currentDir, leaf);
	let leafStat: ReturnType<typeof lstatSync> | undefined;
	try {
		leafStat = lstatIfExists(finalPath);
	} catch {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unable to inspect destination "${relPath}".`,
		);
	}
	if (
		leafStat !== undefined &&
		(leafStat.isSymbolicLink() || leafStat.isDirectory())
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to overwrite symlink or directory at "${relPath}".`,
		);
	}

	const tempPath = join(
		currentDir,
		`.pupa-sync-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
	);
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
				const nextMode =
					modePolicy === "private"
						? executable
							? 0o700
							: 0o600
						: executable
							? mode | ((mode & 0o444) >> 2) | 0o100
							: mode & ~0o111;
				if (nextMode !== mode) {
					fchmodSync(fd, nextMode);
				}
			}
		} finally {
			closeSync(fd);
		}

		// Re-verify boundary root, target root, parent directory inode + realpath,
		// and leaf path immediately before renameSync.
		const recheckBoundary = lstatIfExists(resolvedBoundary);
		if (
			recheckBoundary === undefined ||
			recheckBoundary.isSymbolicLink() ||
			!recheckBoundary.isDirectory() ||
			recheckBoundary.dev !== boundaryStat.dev ||
			recheckBoundary.ino !== boundaryStat.ino ||
			realpathSync(resolvedBoundary) !== canonicalBoundary
		) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace root changed while materializing "${relPath}".`,
			);
		}
		const recheckTarget = lstatIfExists(resolvedTarget);
		if (
			recheckTarget === undefined ||
			recheckTarget.isSymbolicLink() ||
			!recheckTarget.isDirectory() ||
			recheckTarget.dev !== targetStat.dev ||
			recheckTarget.ino !== targetStat.ino ||
			realpathSync(resolvedTarget) !== canonicalTarget
		) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace target root changed while materializing "${relPath}".`,
			);
		}
		const recheckDir = lstatIfExists(currentDir);
		if (
			recheckDir === undefined ||
			recheckDir.isSymbolicLink() ||
			!recheckDir.isDirectory() ||
			recheckDir.dev !== currentDirStat.dev ||
			recheckDir.ino !== currentDirStat.ino ||
			(currentDir !== canonicalTarget &&
				!withinStrictPath(canonicalTarget, realpathSync(currentDir)))
		) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace parent directory changed while materializing "${relPath}".`,
			);
		}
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
			} catch {}
		}
		throw error;
	}
};

export type RegularFileSnapshot = {
	bytes: Uint8Array;
	sha256: Sha256;
	dev: number;
	ino: number;
	mtimeMs: number;
	size: number;
};

type FileFingerprint = Omit<RegularFileSnapshot, "bytes">;

export const sameRegularFileSnapshot = (
	before: RegularFileSnapshot,
	after: FileFingerprint | undefined,
): boolean =>
	after !== undefined &&
	after.dev === before.dev &&
	after.ino === before.ino &&
	after.mtimeMs === before.mtimeMs &&
	after.size === before.size &&
	after.sha256 === before.sha256;

type ExistingTargetChain =
	| { kind: "missing" }
	| {
			kind: "ok";
			resolvedBoundary: string;
			boundaryStat: FsStats;
			canonicalBoundary: string;
			resolvedTarget: string;
			targetStat: FsStats;
			canonicalTarget: string;
			currentDir: string;
			currentDirStat: FsStats;
			finalPath: string;
			leafStat: FsStats;
	  };

const validateExistingTargetChain = ({
	boundaryRoot,
	targetRoot,
	relPath,
}: {
	boundaryRoot: string;
	targetRoot: string;
	relPath: string;
}): ExistingTargetChain => {
	const parsed = ArtifactName.safeParse(relPath);
	if (!parsed.success || parsed.data !== relPath) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unsafe workspace path: ${relPath}`,
		);
	}

	const resolvedBoundary = resolve(boundaryRoot);
	let boundaryStat: ReturnType<typeof lstatSync> | undefined;
	try {
		boundaryStat = lstatIfExists(resolvedBoundary);
	} catch {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unable to inspect workspace root: ${resolvedBoundary}`,
		);
	}
	if (boundaryStat === undefined) return { kind: "missing" };
	if (boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory()) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to traverse unsafe workspace root: ${resolvedBoundary}`,
		);
	}
	const canonicalBoundary = realpathSync(resolvedBoundary);

	const resolvedTarget = resolve(targetRoot);
	let targetStat: ReturnType<typeof lstatSync>;
	let canonicalTarget: string;
	if (resolvedTarget === resolvedBoundary) {
		targetStat = boundaryStat;
		canonicalTarget = canonicalBoundary;
	} else if (withinStrictPath(resolvedBoundary, resolvedTarget)) {
		const relTarget = relative(resolvedBoundary, resolvedTarget)
			.split(sep)
			.filter((seg) => seg !== "");
		let cursor = resolvedBoundary;
		let lastStat: ReturnType<typeof lstatSync> = boundaryStat;
		for (const seg of relTarget) {
			cursor = join(cursor, seg);
			let segStat: ReturnType<typeof lstatSync> | undefined;
			try {
				segStat = lstatIfExists(cursor);
			} catch {
				throw new WorkspaceMaterializationError(
					relPath,
					`Unable to inspect workspace directory: ${cursor}`,
				);
			}
			if (segStat === undefined) return { kind: "missing" };
			if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
				throw new WorkspaceMaterializationError(
					relPath,
					`Refusing to traverse symlink or non-directory root: ${cursor}`,
				);
			}
			lastStat = segStat;
		}
		targetStat = lastStat;
		canonicalTarget = realpathSync(resolvedTarget);
		if (!withinStrictPath(canonicalBoundary, canonicalTarget)) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace target directory escaped root: ${resolvedTarget}`,
			);
		}
	} else {
		let extStat: ReturnType<typeof lstatSync> | undefined;
		try {
			extStat = lstatIfExists(resolvedTarget);
		} catch {
			throw new WorkspaceMaterializationError(
				relPath,
				`Unable to inspect target directory: ${resolvedTarget}`,
			);
		}
		if (extStat === undefined) return { kind: "missing" };
		if (extStat.isSymbolicLink() || !extStat.isDirectory()) {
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
		let stat: ReturnType<typeof lstatSync> | undefined;
		try {
			stat = lstatIfExists(nextDir);
		} catch {
			throw new WorkspaceMaterializationError(
				relPath,
				`Unable to inspect workspace directory along "${relPath}".`,
			);
		}
		if (stat === undefined) return { kind: "missing" };
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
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

	const finalPath = join(currentDir, leaf);
	let leafStat: ReturnType<typeof lstatSync> | undefined;
	try {
		leafStat = lstatIfExists(finalPath);
	} catch {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unable to inspect workspace file "${relPath}".`,
		);
	}
	if (leafStat === undefined) return { kind: "missing" };
	if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to access symlink or non-file at "${relPath}".`,
		);
	}
	return {
		kind: "ok",
		resolvedBoundary,
		boundaryStat,
		canonicalBoundary,
		resolvedTarget,
		targetStat,
		canonicalTarget,
		currentDir,
		currentDirStat,
		finalPath,
		leafStat,
	};
};

const recheckDirectoryChain = (
	chain: Extract<ExistingTargetChain, { kind: "ok" }>,
	relPath: string,
) => {
	const recheckBoundary = lstatIfExists(chain.resolvedBoundary);
	if (
		recheckBoundary === undefined ||
		recheckBoundary.isSymbolicLink() ||
		!recheckBoundary.isDirectory() ||
		recheckBoundary.dev !== chain.boundaryStat.dev ||
		recheckBoundary.ino !== chain.boundaryStat.ino ||
		realpathSync(chain.resolvedBoundary) !== chain.canonicalBoundary
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace root changed while accessing "${relPath}".`,
		);
	}
	const recheckTarget = lstatIfExists(chain.resolvedTarget);
	if (
		recheckTarget === undefined ||
		recheckTarget.isSymbolicLink() ||
		!recheckTarget.isDirectory() ||
		recheckTarget.dev !== chain.targetStat.dev ||
		recheckTarget.ino !== chain.targetStat.ino ||
		realpathSync(chain.resolvedTarget) !== chain.canonicalTarget
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace target root changed while accessing "${relPath}".`,
		);
	}
	const recheckDir = lstatIfExists(chain.currentDir);
	if (
		recheckDir === undefined ||
		recheckDir.isSymbolicLink() ||
		!recheckDir.isDirectory() ||
		recheckDir.dev !== chain.currentDirStat.dev ||
		recheckDir.ino !== chain.currentDirStat.ino ||
		(chain.currentDir !== chain.canonicalTarget &&
			!withinStrictPath(chain.canonicalTarget, realpathSync(chain.currentDir)))
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace parent directory changed while accessing "${relPath}".`,
		);
	}
};

const fingerprintFromPath = (
	finalPath: string,
	maxBytes: number,
	relPath: string,
	chunks?: Buffer[],
): FileFingerprint | undefined => {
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
};

type WorkspaceFile = {
	boundaryRoot: string;
	targetRoot: string;
	relPath: string;
	maxBytes?: number;
};

const fingerprintWorkspaceFile = (file: WorkspaceFile, chunks?: Buffer[]) => {
	const chain = validateExistingTargetChain(file);
	if (chain.kind === "missing") return undefined;
	const fingerprint = fingerprintFromPath(
		chain.finalPath,
		file.maxBytes ?? artifactLimits.maxBytes,
		file.relPath,
		chunks,
	);
	recheckDirectoryChain(chain, file.relPath);
	return fingerprint;
};

export const hashWorkspaceFile = (file: WorkspaceFile) =>
	fingerprintWorkspaceFile(file)?.sha256;

export const readWorkspaceFileSnapshot = (
	file: WorkspaceFile,
): RegularFileSnapshot | undefined => {
	const chunks: Buffer[] = [];
	const fingerprint = fingerprintWorkspaceFile(file, chunks);
	if (fingerprint === undefined) return undefined;
	return { ...fingerprint, bytes: Buffer.concat(chunks, fingerprint.size) };
};

export const deleteWorkspaceFileIfUnchanged = ({
	boundaryRoot,
	targetRoot,
	relPath,
	expected,
	maxBytes = artifactLimits.maxBytes,
}: {
	boundaryRoot: string;
	targetRoot: string;
	relPath: string;
	expected: RegularFileSnapshot;
	maxBytes?: number;
}): boolean => {
	const chain = validateExistingTargetChain({
		boundaryRoot,
		targetRoot,
		relPath,
	});
	if (chain.kind === "missing") return false;
	const after = fingerprintFromPath(chain.finalPath, maxBytes, relPath);
	if (!sameRegularFileSnapshot(expected, after)) return false;
	recheckDirectoryChain(chain, relPath);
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
			const stat = lstatIfExists(dir);
			if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
				break;
			}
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
};

export const setWorkspaceFileExecutable = ({
	boundaryRoot,
	targetRoot,
	relPath,
	executable,
	modePolicy,
}: {
	boundaryRoot: string;
	targetRoot: string;
	relPath: string;
	executable: boolean;
	modePolicy: "private" | "user";
}): void => {
	if (process.platform === "win32") return;
	const chain = validateExistingTargetChain({
		boundaryRoot,
		targetRoot,
		relPath,
	});
	if (chain.kind === "missing") {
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
		recheckDirectoryChain(chain, relPath);
		const mode = stat.mode & 0o777;
		const nextMode =
			modePolicy === "private"
				? executable
					? 0o700
					: 0o600
				: executable
					? mode | ((mode & 0o444) >> 2) | 0o100
					: mode & ~0o111;
		if (nextMode !== mode) {
			fchmodSync(fd, nextMode);
		}
	} finally {
		closeSync(fd);
	}
};
