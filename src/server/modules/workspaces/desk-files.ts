import { lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import {
	ArtifactName,
	artifactLimits,
} from "../../../../packages/contract/src/workspaces.ts";
import { namesGitInternals } from "../../../runtime/git-repositories.ts";
import {
	deleteWorkspaceFileIfUnchanged,
	type ExecutionWorkspace,
	materializeWorkspaceFile,
	type RegularFileSnapshot,
	readWorkspaceFileSnapshot,
	setWorkspaceFileExecutable,
	WorkspaceMaterializationError,
} from "../../../runtime/workspace.ts";
import { WorkspaceUnsafeDestinationError } from "./workspace-errors.ts";

const protectedDeskTopLevel = new Set([
	"node_modules",
	".pupa-scratch",
	"inbox",
	"outbox",
]);

export function isSafeDeskPath(relPath: ArtifactName): boolean {
	const top = relPath.split("/")[0] ?? "";
	return !protectedDeskTopLevel.has(top) && !namesGitInternals(relPath);
}

// Says what a path is without following a link.
export function entryAt(
	path: string,
): "directory" | "link" | "file" | "missing" | "unreadable" {
	try {
		const stat = lstatSync(path);
		if (stat.isDirectory()) return "directory";
		return stat.isSymbolicLink() ? "link" : "file";
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ENOENT"
			? "missing"
			: "unreadable";
	}
}

export function safePathWithin(
	rootDir: string,
	relPath: ArtifactName,
): string | undefined {
	const base = resolve(rootDir);
	if (entryAt(base) !== "directory") return undefined;
	const target = resolve(base, relPath);
	if (!target.startsWith(`${base}${sep}`)) return undefined;
	const segments = relPath.split("/");
	let current = base;
	for (const [index, segment] of segments.entries()) {
		current = join(current, segment);
		const entry = entryAt(current);
		if (entry === "missing") break;
		const isLast = index === segments.length - 1;
		if (entry !== (isLast ? "file" : "directory")) return undefined;
	}
	return target;
}

const SyncedManifestState = z.object({
	revision: z.number().int().nonnegative(),
	paths: z.array(ArtifactName).readonly(),
	// The files here may be newer than that revision.
	unsent: z.boolean().optional(),
});
export type SyncedManifestState = z.infer<typeof SyncedManifestState>;

const syncedManifestName = "synced-manifest.json";

export function readSyncedManifest(
	executionWs: ExecutionWorkspace,
): SyncedManifestState | undefined {
	try {
		const snapshot = readWorkspaceFileSnapshot({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.scratchDir,
			relPath: syncedManifestName,
		});
		if (snapshot === undefined) return undefined;
		const parsed = SyncedManifestState.safeParse(
			JSON.parse(new TextDecoder().decode(snapshot.bytes)),
		);
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

export function writeSyncedManifest(
	executionWs: ExecutionWorkspace,
	state: SyncedManifestState,
): void {
	const scratchRoot = resolve(executionWs.scratchDir);
	const entry = entryAt(scratchRoot);
	if (entry === "link" || entry === "file") return;
	if (entry !== "directory") mkdirSync(scratchRoot, { recursive: true });
	const uniquePaths = [...new Set(state.paths)].sort();
	try {
		materializeWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot: scratchRoot,
			relPath: syncedManifestName,
			bytes: new TextEncoder().encode(
				`${JSON.stringify({ ...state, paths: uniquePaths })}\n`,
			),
			modePolicy: "private",
		});
	} catch (error) {
		if (error instanceof WorkspaceMaterializationError) return;
		throw error;
	}
}

function refusingUnsafePath<T>(relPath: ArtifactName, work: () => T): T {
	try {
		return work();
	} catch (error) {
		if (error instanceof WorkspaceMaterializationError) {
			throw new WorkspaceUnsafeDestinationError(relPath);
		}
		throw error;
	}
}

export function writeDeskFile(
	executionWs: ExecutionWorkspace,
	targetRoot: string,
	relPath: ArtifactName,
	bytes: Uint8Array,
	executable = false,
): void {
	refusingUnsafePath(relPath, () =>
		materializeWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot,
			relPath,
			bytes,
			modePolicy: "private",
			executable,
		}),
	);
}

export function readDeskFile(
	executionWs: ExecutionWorkspace,
	targetRoot: string,
	relPath: ArtifactName,
): RegularFileSnapshot | undefined {
	return refusingUnsafePath(relPath, () =>
		readWorkspaceFileSnapshot({
			boundaryRoot: executionWs.rootPath,
			targetRoot,
			relPath,
			maxBytes: artifactLimits.maxBytes,
		}),
	);
}

export function deleteDeskFileIfUnchanged(
	executionWs: ExecutionWorkspace,
	targetRoot: string,
	relPath: ArtifactName,
	expected: RegularFileSnapshot,
): boolean {
	return refusingUnsafePath(relPath, () =>
		deleteWorkspaceFileIfUnchanged({
			boundaryRoot: executionWs.rootPath,
			targetRoot,
			relPath,
			expected,
			maxBytes: artifactLimits.maxBytes,
		}),
	);
}

export function setDeskFileExecutable(
	executionWs: ExecutionWorkspace,
	relPath: ArtifactName,
	executable: boolean,
): void {
	refusingUnsafePath(relPath, () =>
		setWorkspaceFileExecutable({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.rootPath,
			relPath,
			executable,
			modePolicy: "private",
		}),
	);
}

// Deletes a file that an earlier pull brought, and the folders it leaves empty.
export function deletePulledFile(
	rootPath: string,
	relPath: ArtifactName,
): void {
	const target = safePathWithin(rootPath, relPath);
	if (target === undefined) return;
	try {
		if (!lstatSync(target).isFile()) return;
		rmSync(target, { force: true });
	} catch {
		// It is gone already, or this process may not delete it.
		return;
	}
	pruneEmptyParents(rootPath, dirname(target));
}

function pruneEmptyParents(stopAt: string, startDir: string): void {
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
}
