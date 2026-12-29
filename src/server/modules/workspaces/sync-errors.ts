import type { Context } from "hono";
import type { ApiErrorCode } from "../../../../packages/contract/src/errors.ts";
import type { EventBody } from "../../../../packages/contract/src/events.ts";
import type {
	MemberId,
	TraceId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import type { MachineJob } from "../../../../packages/contract/src/machine-api.ts";
import {
	type RoomState,
	workspaceOfMember,
} from "../../../../packages/contract/src/room.ts";
import { workspaceSyncFailurePrefix } from "../../../../packages/contract/src/workspaces.ts";
import { currentTraceContext } from "../../../runtime/diagnostics/index.ts";
import type { Logger } from "../../../runtime/log.ts";
import {
	parseSyncDirective,
	WorkspaceScanLimitError,
} from "../../../runtime/workspace.ts";
import { fail } from "../../http.ts";
import type { WorkspaceRecord } from "./rows.ts";
import {
	WorkspaceBlobUnavailableError,
	WorkspaceFileChangedError,
	WorkspaceIdempotencyConflictError,
	WorkspaceManifestConflictError,
	WorkspaceNotInitializedError,
	WorkspaceSyncAbortedError,
	WorkspaceUnsafeDestinationError,
} from "./workspace-errors.ts";

export type WorkspaceSyncErrorReason =
	| "sync_superseded"
	| "blob_unavailable"
	| "scan_limit"
	| "unsafe_destination"
	| "not_initialized"
	| "file_changed"
	| "manifest_conflict"
	| "idempotency_conflict";

export type WorkspaceSyncFailureStatus = 409 | 413 | 503;

export type WorkspaceSyncFailureRecord = Readonly<{
	workspaceId: WorkspaceId;
	syncId?: WorkspaceSyncId;
	reason: WorkspaceSyncErrorReason;
	status: WorkspaceSyncFailureStatus;
	traceId?: TraceId;
}>;

export type WorkspaceSyncErrorHooks = Readonly<{
	log?: Logger;
	onSyncFailure?: (record: WorkspaceSyncFailureRecord) => void;
}>;

export type ClassifiedWorkspaceSyncError = Readonly<{
	reason: WorkspaceSyncErrorReason;
	status: WorkspaceSyncFailureStatus;
	code: ApiErrorCode;
	message: string;
	superseded: boolean;
}>;

export const classifyWorkspaceSyncError = (
	error: unknown,
	signalAborted = false,
): ClassifiedWorkspaceSyncError | undefined => {
	if (error instanceof WorkspaceSyncAbortedError || signalAborted) {
		return {
			reason: "sync_superseded",
			status: 409,
			code: "invalid_request",
			message: "Workspace sync was superseded; please retry.",
			superseded: true,
		};
	}
	if (error instanceof WorkspaceBlobUnavailableError) {
		return {
			reason: "blob_unavailable",
			status: 503,
			code: "internal",
			message: error.message,
			superseded: false,
		};
	}
	if (error instanceof WorkspaceScanLimitError) {
		return {
			reason: "scan_limit",
			status: 413,
			code: "invalid_request",
			message: error.message,
			superseded: false,
		};
	}
	if (error instanceof WorkspaceUnsafeDestinationError) {
		return {
			reason: "unsafe_destination",
			status: 409,
			code: "invalid_request",
			message: error.message,
			superseded: false,
		};
	}
	if (error instanceof WorkspaceNotInitializedError) {
		return {
			reason: "not_initialized",
			status: 409,
			code: "invalid_request",
			message: error.message,
			superseded: false,
		};
	}
	if (error instanceof WorkspaceFileChangedError) {
		return {
			reason: "file_changed",
			status: 409,
			code: "invalid_request",
			message: error.message,
			superseded: false,
		};
	}
	if (error instanceof WorkspaceManifestConflictError) {
		return {
			reason: "manifest_conflict",
			status: 409,
			code: "invalid_request",
			message: error.message,
			superseded: false,
		};
	}
	return undefined;
};

export function formatSyncError(error: unknown): string {
	return (
		(error instanceof Error ? error.message : String(error))
			.trim()
			.slice(0, 400) || "工作区同步失败"
	);
}

export function didMachineRunSyncWorkspace(
	job: MachineJob | undefined,
	reply: string,
): boolean {
	const ws = job?.workspace;
	if (ws === undefined || !ws.pullBeforeRun) return false;
	const { directive } = parseSyncDirective(reply);
	const didPublish = directive?.publishOutbox ?? ws.pushAfterRun;
	const didPush =
		ws.backing.kind !== "remote-desk" ||
		(directive?.pushDesk ?? ws.pushAfterRun);
	return didPublish && didPush;
}

// Adds what a replied run's sync did to the workspace: a failed sync records
// its error beside the reply, and a full sync clears an earlier error.
export function withRunSyncOutcome(
	state: RoomState,
	agentId: MemberId,
	events: readonly EventBody[],
	{ syncError, synced }: { syncError: string | undefined; synced: boolean },
): EventBody[] {
	const workspace = workspaceOfMember(state, agentId);
	if (workspace === undefined) return [...events];
	if (syncError !== undefined) {
		const lastSyncError = `${workspaceSyncFailurePrefix}${syncError}`;
		return [
			...events,
			workspaceUpdatedEvent(workspace, {
				lastSyncError: lastSyncError.slice(0, 400),
			}),
		];
	}
	const succeeded = events.some(
		(e) => e.kind === "run.finished" && e.outcome.kind === "succeeded",
	);
	if (!synced || !succeeded || workspace.lastSyncError === null) {
		return [...events];
	}
	return [...events, workspaceUpdatedEvent(workspace, { lastSyncError: null })];
}

export function workspaceUpdatedEvent(
	workspace: Pick<
		WorkspaceRecord,
		"id" | "memberId" | "backing" | "syncMode" | "remoteRevision"
	>,
	fields: {
		lastSyncedAt?: string | null;
		lastSyncError?: string | null;
	},
): Extract<EventBody, { kind: "workspace.updated" }> {
	return {
		kind: "workspace.updated",
		workspaceId: workspace.id,
		memberId: workspace.memberId,
		backing: workspace.backing,
		syncMode: workspace.syncMode,
		remoteRevision: workspace.remoteRevision,
		...(fields.lastSyncedAt === undefined
			? {}
			: { lastSyncedAt: fields.lastSyncedAt }),
		...(fields.lastSyncError === undefined
			? {}
			: { lastSyncError: fields.lastSyncError }),
	};
}

export interface WorkspaceSyncErrorResponder {
	fail(
		c: Context,
		workspaceId: WorkspaceId,
		reason: WorkspaceSyncErrorReason,
		status: WorkspaceSyncFailureStatus,
		code: ApiErrorCode,
		message: string,
		syncId?: WorkspaceSyncId,
	): Response;
	// Answers for a sync that the request itself ran.
	handleInline(
		c: Context,
		error: unknown,
		workspaceId: WorkspaceId,
		syncId: WorkspaceSyncId,
	): Response;
	handleConflict(
		c: Context,
		error: unknown,
		workspaceId: WorkspaceId,
	): Response;
}

export function createWorkspaceSyncErrorResponder(
	hooks: WorkspaceSyncErrorHooks,
): WorkspaceSyncErrorResponder {
	const respond: WorkspaceSyncErrorResponder["fail"] = (
		c,
		workspaceId,
		reason,
		status,
		code,
		message,
		syncId,
	) => {
		const traceId = currentTraceContext(c.req.raw)?.traceId;
		hooks.log?.warn("workspace.sync_failed", {
			workspaceId,
			...(syncId === undefined ? {} : { syncId }),
			reason,
			status,
		});
		hooks.onSyncFailure?.({
			workspaceId,
			...(syncId === undefined ? {} : { syncId }),
			reason,
			status,
			...(traceId === undefined ? {} : { traceId }),
		});
		return fail(c, status, code, message);
	};

	return {
		fail: respond,
		handleInline: (c, error, workspaceId, syncId) => {
			const classified = classifyWorkspaceSyncError(error);
			if (classified === undefined) throw error;
			const { reason, status, code, message } = classified;
			return respond(c, workspaceId, reason, status, code, message, syncId);
		},
		handleConflict: (c, error, workspaceId) => {
			const isAborted = error instanceof WorkspaceSyncAbortedError;
			if (!isAborted && !(error instanceof WorkspaceIdempotencyConflictError)) {
				throw error;
			}
			return respond(
				c,
				workspaceId,
				isAborted ? "sync_superseded" : "idempotency_conflict",
				409,
				"invalid_request",
				error.message,
			);
		},
	};
}
