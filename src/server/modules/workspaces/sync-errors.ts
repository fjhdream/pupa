import type { Context } from "hono";
import type { ApiErrorCode } from "../../../../packages/contract/src/errors.ts";
import type {
	TraceId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import { currentTraceContext } from "../../../runtime/diagnostics/index.ts";
import type { Logger } from "../../../runtime/log.ts";
import { WorkspaceScanLimitError } from "../../../runtime/workspace.ts";
import { fail } from "../../http.ts";
import {
	WorkspaceBlobUnavailableError,
	WorkspaceFileChangedError,
	WorkspaceIdempotencyConflictError,
	WorkspaceManifestConflictError,
	WorkspaceNotInitializedError,
	WorkspaceSyncAbortedError,
	WorkspaceUnsafeDestinationError,
} from "./server-workspace.ts";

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

export const createWorkspaceSyncErrorResponder = (
	hooks: WorkspaceSyncErrorHooks,
) => {
	const respond = (
		c: Context,
		workspaceId: WorkspaceId,
		reason: WorkspaceSyncErrorReason,
		status: WorkspaceSyncFailureStatus,
		code: ApiErrorCode,
		message: string,
		syncId?: WorkspaceSyncId,
	): Response => {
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

	const handleInline = async (
		c: Context,
		error: unknown,
		workspaceId: WorkspaceId,
		syncId: WorkspaceSyncId,
		signalAborted: boolean,
		settleFailed: (message: string) => Promise<void>,
	): Promise<Response> => {
		const classified = classifyWorkspaceSyncError(error, signalAborted);
		if (classified?.superseded === true) {
			return respond(
				c,
				workspaceId,
				classified.reason,
				classified.status,
				classified.code,
				classified.message,
				syncId,
			);
		}
		const message =
			error instanceof Error ? error.message.slice(0, 400) : String(error);
		await settleFailed(message);
		if (classified !== undefined) {
			return respond(
				c,
				workspaceId,
				classified.reason,
				classified.status,
				classified.code,
				classified.message,
				syncId,
			);
		}
		throw error;
	};

	const handleConflict = (
		c: Context,
		error: unknown,
		workspaceId: WorkspaceId,
	): Response => {
		if (error instanceof WorkspaceSyncAbortedError) {
			return respond(
				c,
				workspaceId,
				"sync_superseded",
				409,
				"invalid_request",
				error.message,
			);
		}
		if (error instanceof WorkspaceIdempotencyConflictError) {
			return respond(
				c,
				workspaceId,
				"idempotency_conflict",
				409,
				"invalid_request",
				error.message,
			);
		}
		throw error;
	};

	return { fail: respond, handleInline, handleConflict };
};
