import { lstatSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { newId, type WorkspaceId } from "../../packages/contract/src/ids.ts";

export { resolveArtifactStagingPaths } from "./staging-paths.ts";
export { parseSyncDirective } from "./sync-directive.ts";
export {
	deleteWorkspaceFileIfUnchanged,
	hashWorkspaceFile,
	materializeWorkspaceFile,
	type RegularFileSnapshot,
	readWorkspaceFileSnapshot,
	sameRegularFileSnapshot,
	setWorkspaceFileExecutable,
	WorkspaceMaterializationError,
} from "./workspace-files.ts";
export {
	guessMediaType,
	type LocalWorkspaceFile,
	scanOutboxFiles,
	scanOutboxFilesChecked,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
	WorkspaceScanLimitError,
	type WorkspaceScanOptions,
} from "./workspace-scan.ts";

export interface ExecutionWorkspace {
	id: WorkspaceId;
	rootPath: string;
	inboxPath: string;
	outboxPath: string;
	scratchDir: string;
	redactRoots: readonly string[];
}

export function executionWorkspace(input: {
	id?: WorkspaceId;
	rootPath: string;
	scratchDir?: string;
	redactRoots?: readonly string[];
}): ExecutionWorkspace {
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
}

function ensureSafeDir(dirPath: string): boolean {
	try {
		const stat = lstatSync(dirPath);
		return !stat.isSymbolicLink() && stat.isDirectory();
	} catch {
		mkdirSync(dirPath, { recursive: true });
		return true;
	}
}

export function ensureExecutionWorkspace(
	ws: ExecutionWorkspace,
): ExecutionWorkspace {
	if (!ensureSafeDir(ws.rootPath)) return ws;
	ensureSafeDir(ws.inboxPath);
	ensureSafeDir(ws.outboxPath);
	ensureSafeDir(ws.scratchDir);
	return ws;
}
