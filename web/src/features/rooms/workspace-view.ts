import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";
import type { RoomState, RoomWorkspaceState } from "@pupa/contract/room.ts";
import { listDate } from "../../format.ts";
import { t } from "../../i18n.ts";

export type WorkspaceStatus =
	| { kind: "auto-ok" }
	| { kind: "manual" }
	| { kind: "error"; message: string };

export function workspaceStatus(
	workspace: RoomWorkspaceState,
	localError: string | null,
): WorkspaceStatus {
	if (localError !== null) {
		return { kind: "error", message: localError };
	}
	if (workspace.lastSyncError !== null) {
		return { kind: "error", message: workspace.lastSyncError };
	}
	if (workspace.syncMode === "manual") {
		return { kind: "manual" };
	}
	return { kind: "auto-ok" };
}

export function defaultWorkspaceOpen(status: WorkspaceStatus): boolean {
	return status.kind === "error";
}

export function hasWorkspaceSyncError(state: RoomState): boolean {
	for (const workspace of state.workspaces.values()) {
		if (workspace.lastSyncError !== null) {
			return true;
		}
	}
	return false;
}

export function formatLastSynced(
	lastSyncedAt: string | null,
	now?: Date,
): string {
	if (lastSyncedAt === null) {
		return t("尚未同步", "Never synced");
	}
	const date = listDate(lastSyncedAt, now ?? new Date());
	return t(`上次同步 ${date}`, `Last synced ${date}`);
}

export function workspaceSyncFault(message: string): DiagnosticFault {
	return {
		kind: "workspace_sync",
		visibility: "ui-visible",
		faultClass: "system",
		code: "sync_failed",
		surfaceMessage: message,
		uiMessageShown: message,
		primarySlice: "workspaces",
	};
}
