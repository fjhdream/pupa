import { setTimeout as sleep } from "node:timers/promises";
import { newId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	type CompleteWorkspaceSyncRequest,
	inlineJobArtifactsLimit,
	type MachineSyncTask,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import type { Sha256 } from "../../packages/contract/src/workspaces.ts";
import { workspaceScrubber } from "../runtime/runners/scrub.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	WorkspaceMaterializationError,
	WorkspaceScanLimitError,
} from "../runtime/workspace.ts";
import {
	fetchLatestArtifacts,
	publishOutboxArtifacts,
	stageRoomArtifacts,
} from "./artifact-sync.ts";
import {
	markDeskUnsent,
	pullRemoteDesk,
	pushRemoteDesk,
	WorkspaceDeskNotInitializedError,
	WorkspaceDeskStaleError,
} from "./desk-sync.ts";
import type { MachineDiagnostics } from "./diagnostics.ts";
import {
	createSyncClient,
	type SyncLink,
	WorkspaceSyncHttpError,
} from "./sync-requests.ts";
import {
	isRetryableTransportError,
	MachineTransportTimeoutError,
} from "./transport.ts";
import {
	type DeclaredMount,
	resolveExecutionWorkspace,
} from "./workspace-mounts.ts";

export {
	fetchLatestArtifacts,
	publishOutboxArtifacts,
	stageRoomArtifacts,
} from "./artifact-sync.ts";
export {
	markDeskUnsent,
	pullRemoteDesk,
	pushRemoteDesk,
	sameLocalFiles,
	WorkspaceDeskNotInitializedError,
	WorkspaceDeskStaleError,
} from "./desk-sync.ts";
export { WorkspaceSyncHttpError } from "./sync-requests.ts";
export {
	type DeclaredMount,
	parseMountSpecs,
	resolveExecutionWorkspace,
	workspaceLockKey,
} from "./workspace-mounts.ts";

class WorkspaceMountUnavailableError extends Error {
	override name = "WorkspaceMountUnavailableError";
}

export interface ClassifiedMachineSyncError {
	readonly errorCode: string;
	readonly httpStatus?: number;
	readonly traceId?: TraceId;
}

function httpErrorCode(status: number): string {
	switch (status) {
		case 409:
			return "manifest_conflict";
		case 413:
			return "scan_limit";
		case 503:
			return "blob_unavailable";
		default:
			return `http_${status}`;
	}
}

export function classifyMachineSyncError(
	error: unknown,
): ClassifiedMachineSyncError {
	if (error instanceof WorkspaceSyncHttpError) {
		const traceId = TraceId.safeParse(error.traceId).data;
		return {
			errorCode: httpErrorCode(error.status),
			httpStatus: error.status,
			...(traceId === undefined ? {} : { traceId }),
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
	if (error instanceof WorkspaceMaterializationError) {
		return { errorCode: "unsafe_destination" };
	}
	return { errorCode: "sync_failed" };
}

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

interface SyncTaskInput extends SyncLink {
	task: MachineSyncTask;
	retryDelaysMs?: readonly number[];
}

// Brings the workspace and the server in line, and resolves to the revision
// both are at.
async function runSyncTask(
	{ task, retryDelaysMs = [], ...link }: SyncTaskInput,
	executionWs: ExecutionWorkspace,
): Promise<number | undefined> {
	function retried<T>(work: () => Promise<T>, progress?: () => number) {
		return retrySync(work, {
			delaysMs: retryDelaysMs,
			signal: link.signal,
			progress,
		});
	}
	const { workspaceId, direction } = task;
	const target = { ...link, workspaceId, executionWs };
	const isDesk = task.backing.kind === "remote-desk";
	if (direction !== "push" || !isDesk) ensureExecutionWorkspace(executionWs);
	let remoteRevision = isDesk ? task.remoteRevision : undefined;

	if (direction !== "push") {
		if (isDesk) {
			const pulled = await retried(() =>
				pullRemoteDesk({ ...target, keepUnsent: direction === "both" }),
			);
			remoteRevision = pulled.revision;
		}
		const artifacts =
			task.artifacts.length >= inlineJobArtifactsLimit
				? await retried(() => fetchLatestArtifacts({ ...link, workspaceId }))
				: task.artifacts;
		await retried(() => stageRoomArtifacts({ ...target, artifacts }));
	}

	if (direction !== "pull") {
		if (isDesk) markDeskUnsent(executionWs);
		await retried(() =>
			publishOutboxArtifacts({ ...target, syncId: task.syncId }),
		);
		if (isDesk) {
			const storedShas = new Set<Sha256>();
			const pushed = await retried(
				() => pushRemoteDesk({ ...target, storedShas }),
				() => storedShas.size,
			);
			remoteRevision = pushed.revision;
		}
	}
	return remoteRevision;
}

async function completeSync(
	link: SyncLink,
	{ syncId }: MachineSyncTask,
	outcome: CompleteWorkspaceSyncRequest,
): Promise<void> {
	const response = await createSyncClient(link).postJson(
		machinePaths.completeWorkspaceSync(syncId),
		`Failed to complete workspace sync ${syncId}`,
		outcome,
	);
	await response.body?.cancel();
}

export async function executeSyncTask({
	workspacesRoot,
	mounts,
	diagnostics,
	...input
}: SyncTaskInput & {
	workspacesRoot: string;
	mounts: readonly DeclaredMount[];
	diagnostics?: MachineDiagnostics;
}): Promise<CompleteWorkspaceSyncRequest> {
	const { task, retryDelaysMs = [], signal } = input;
	const link = { ...input, traceId: input.traceId ?? newId.trace() };
	const record = { workspaceId: task.workspaceId, syncId: task.syncId };
	const resolved = resolveExecutionWorkspace({
		workspaceId: task.workspaceId,
		backing: task.backing,
		workspacesRoot,
		mounts,
	});
	let outcome: CompleteWorkspaceSyncRequest;
	let reportTraceId = link.traceId;
	try {
		if (!resolved.ok) throw new WorkspaceMountUnavailableError(resolved.detail);
		const remoteRevision = await runSyncTask(link, resolved.workspace);
		outcome = {
			ok: true,
			...(remoteRevision === undefined ? {} : { remoteRevision }),
		};
		diagnostics?.recordWorkspaceSync({
			...record,
			status: "ok",
			traceId: reportTraceId,
		});
	} catch (error) {
		const failure = {
			traceId: link.traceId,
			...classifyMachineSyncError(error),
		};
		reportTraceId = failure.traceId;
		diagnostics?.recordWorkspaceSync({
			...record,
			...failure,
			status: "failed",
		});
		// Everyone in the room reads this message.
		const scrub = workspaceScrubber(
			resolved.ok ? resolved.workspace.redactRoots : [],
		);
		const message = scrub(
			error instanceof Error ? error.message : String(error),
		);
		outcome = {
			ok: false,
			error: message.trim().slice(0, 400) || "Workspace sync failed.",
		};
	}
	if (signal?.aborted) return outcome;
	// The server refuses a second report of the same sync, so a retry after a
	// lost answer changes nothing.
	await retrySync(
		() => completeSync({ ...link, traceId: reportTraceId }, task, outcome),
		{ delaysMs: retryDelaysMs, signal },
	).catch(() => {
		// The server hands out a sync again when no report of it arrives.
	});
	return outcome;
}
