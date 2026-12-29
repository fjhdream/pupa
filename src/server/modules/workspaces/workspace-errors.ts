import type { WorkspaceId } from "../../../../packages/contract/src/ids.ts";

export class ServerWorkspaceNotFoundError extends Error {
	override name = "ServerWorkspaceNotFoundError";

	constructor() {
		super("Server workspace not found.");
	}
}

export class WorkspaceNotInitializedError extends Error {
	override name = "WorkspaceNotInitializedError";

	constructor(workspaceId: WorkspaceId) {
		super(
			`Server workspace "${workspaceId}" has not been pulled onto this worker yet; pull before pushing.`,
		);
	}
}

export class WorkspaceFileChangedError extends Error {
	override name = "WorkspaceFileChangedError";

	constructor(path: string) {
		super(`Workspace file "${path}" changed during push.`);
	}
}

export class WorkspaceSyncAbortedError extends Error {
	override name = "WorkspaceSyncAbortedError";

	constructor() {
		super("Workspace sync was aborted.");
	}
}

export class WorkspaceManifestConflictError extends Error {
	override name = "WorkspaceManifestConflictError";
	readonly expectedRevision: number;
	readonly currentRevision: number;

	constructor(
		workspaceId: WorkspaceId,
		expectedRevision: number,
		currentRevision: number,
	) {
		super(
			`Workspace "${workspaceId}" manifest conflict: expected revision ${expectedRevision}, current revision is ${currentRevision}.`,
		);
		this.expectedRevision = expectedRevision;
		this.currentRevision = currentRevision;
	}
}

export class WorkspaceBlobUnavailableError extends Error {
	override name = "WorkspaceBlobUnavailableError";

	constructor(path: string, reason: "missing" | "corrupted") {
		super(
			reason === "missing"
				? `Workspace file "${path}" could not be restored from storage.`
				: `Workspace file "${path}" failed SHA-256 verification when restoring from storage.`,
		);
	}
}

export class WorkspaceIdempotencyConflictError extends Error {
	override name = "WorkspaceIdempotencyConflictError";

	constructor() {
		super(
			"Artifact idempotency key was already committed with different content or path.",
		);
	}
}

export class WorkspaceUnsafeDestinationError extends Error {
	override name = "WorkspaceUnsafeDestinationError";

	constructor(path: string) {
		super(
			`Cannot restore workspace path "${path}": destination is a symlink, directory conflict, or outside workspace.`,
		);
	}
}
