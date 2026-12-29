import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import {
	ArtifactName,
	artifactLimits,
	type Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { isGitRepository, namesGitInternals } from "./git-repositories.ts";
import { hashContents } from "./hash-contents.ts";

export interface LocalWorkspaceFile {
	path: ArtifactName;
	absPath: string;
	bytes: number;
	sha256: Sha256;
	mediaType: string;
	executable: boolean;
}

export interface WorkspaceScanTruncation {
	reason:
		| "file-too-large"
		| "too-many-files"
		| "total-bytes-exceeded"
		| "unreadable"
		| "invalid-path";
	path: string;
}

export interface WorkspaceScanOptions {
	ignoreTopLevel?: readonly string[];
	maxBytes?: number;
	maxFiles?: number;
	maxTotalBytes?: number;
}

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

export function guessMediaType(filePath: string): string {
	return (
		mediaTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream"
	);
}

const defaultIgnoreTopLevel = [
	"node_modules",
	".pupa-scratch",
	"inbox",
	"outbox",
] as const;

/** Names the file that holds a write until it is complete. */
export function unfinishedWriteName(): string {
	return `.pupa-sync-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
}

// A program that ends in the middle of a write leaves this file behind.
const unfinishedWrite = /^\.pupa-sync-\d+-[0-9a-f]{12}\.tmp$/;

function compareStrings(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

type HashRegularFileResult =
	| { kind: "ok"; bytes: number; sha256: Sha256; executable: boolean }
	| { kind: "skip" }
	| { kind: "too-large" }
	| { kind: "unreadable" };

function hashRegularFile(
	absPath: string,
	maxBytes: number,
): HashRegularFileResult {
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
}

export function scanWorkspaceFilesChecked(
	rootPath: string,
	options?: WorkspaceScanOptions,
): {
	files: LocalWorkspaceFile[];
	truncated: WorkspaceScanTruncation | null;
} {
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

	function walk(dir: string, prefix: string) {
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
			if (unfinishedWrite.test(entry)) continue;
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
	}

	walk(root, "");
	return {
		files: found.sort((a, b) => compareStrings(a.path, b.path)),
		truncated,
	};
}

export function scanWorkspaceFiles(
	rootPath: string,
	options?: WorkspaceScanOptions,
): LocalWorkspaceFile[] {
	return scanWorkspaceFilesChecked(rootPath, options).files;
}

export function scanOutboxFilesChecked(outboxPath: string): {
	files: LocalWorkspaceFile[];
	truncated: WorkspaceScanTruncation | null;
} {
	return scanWorkspaceFilesChecked(outboxPath, { ignoreTopLevel: [] });
}

export function scanOutboxFiles(outboxPath: string): LocalWorkspaceFile[] {
	return scanOutboxFilesChecked(outboxPath).files;
}
