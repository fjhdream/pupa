import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	rmdirSync,
	unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	ArtifactName,
	type Sha256,
} from "../../packages/contract/src/workspaces.ts";
import {
	materializeWorkspaceFile,
	WorkspaceMaterializationError,
} from "../runtime/workspace.ts";
import type { SyncClient } from "./sync-requests.ts";

function lstatIfExists(path: string) {
	try {
		return lstatSync(path);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") return undefined;
		throw error;
	}
}

function withinStrict(rootDir: string, candidate: string): boolean {
	const rel = relative(rootDir, candidate);
	return (
		rel !== "" &&
		rel !== ".." &&
		!rel.startsWith(`..${sep}`) &&
		!isAbsolute(rel)
	);
}

export function assertSafeDirectory(dirPath: string): void {
	const resolved = resolve(dirPath);
	const stat = lstatIfExists(resolved);
	if (stat === undefined) {
		mkdirSync(resolved, { recursive: true });
		return;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkspaceMaterializationError(
			resolved,
			`Refusing to traverse symlinked directory: ${resolved}`,
		);
	}
}

// Removes a directory that has no file anywhere in it. Such a directory does
// not sync, so a file from the server may take its place.
function removeEmpty(dirPath: string): boolean {
	const entries = readdirSync(dirPath, {
		recursive: true,
		withFileTypes: true,
	});
	if (!entries.every((entry) => entry.isDirectory())) return false;
	for (const entry of entries.reverse()) {
		rmdirSync(join(entry.parentPath, entry.name));
	}
	rmdirSync(dirPath);
	return true;
}

// Checks where a synced file goes, and clears an empty directory out of its way.
export function safeTargetPath(rootDir: string, relPath: string): string {
	const parsed = ArtifactName.safeParse(relPath);
	if (!parsed.success || parsed.data !== relPath) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Unsafe workspace path: ${relPath}`,
		);
	}
	const root = resolve(rootDir);
	const rootStat = lstatIfExists(root);
	if (
		rootStat !== undefined &&
		(rootStat.isSymbolicLink() || !rootStat.isDirectory())
	) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Refusing to traverse symlinked root: ${root}`,
		);
	}
	const target = resolve(root, relPath);
	if (!withinStrict(root, target)) {
		throw new WorkspaceMaterializationError(
			relPath,
			`Workspace path escapes root: ${relPath}`,
		);
	}
	let current = root;
	for (const segment of relPath.split("/")) {
		current = join(current, segment);
		const stat = lstatIfExists(current);
		if (stat === undefined) break;
		if (stat.isSymbolicLink()) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Refusing to traverse symlink inside workspace: ${relPath}`,
			);
		}
		if (current !== target && !stat.isDirectory()) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Expected directory along workspace path: ${relPath}`,
			);
		}
		if (current === target && stat.isDirectory() && !removeEmpty(current)) {
			throw new WorkspaceMaterializationError(
				relPath,
				`Workspace target is a directory: ${relPath}`,
			);
		}
	}
	return target;
}

// Removes a file and the directories that leaves empty. False when no regular
// file is there.
export function removeFile(target: string, rootDir: string): boolean {
	if (lstatIfExists(target)?.isFile() !== true) return false;
	unlinkSync(target);
	const root = resolve(rootDir);
	let current = dirname(resolve(target));
	while (withinStrict(root, current)) {
		try {
			rmdirSync(current);
		} catch {
			// Something else is still in it.
			break;
		}
		current = dirname(current);
	}
	return true;
}

export async function downloadFile(
	client: SyncClient,
	{
		url,
		sha256,
		failure,
		mismatch,
		boundaryRoot,
		targetRoot,
		relPath,
		executable,
	}: {
		url: string;
		sha256: Sha256;
		failure: string;
		mismatch: string;
		boundaryRoot: string;
		targetRoot: string;
		relPath: string;
		executable?: boolean;
	},
): Promise<void> {
	safeTargetPath(targetRoot, relPath);
	const bytes = await client.download(url, failure);
	if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
		throw new Error(mismatch);
	}
	materializeWorkspaceFile({
		boundaryRoot,
		targetRoot,
		relPath,
		bytes,
		modePolicy: "user",
		executable,
	});
}
