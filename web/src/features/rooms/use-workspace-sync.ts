import type { DeliveryId, WorkspaceId } from "@pupa/contract/ids.ts";
import type { RoomWorkspaceState } from "@pupa/contract/room.ts";
import type { SyncDirection, SyncMode } from "@pupa/contract/workspaces.ts";
import { useEffect } from "react";
import { api, type ClientError, type Result } from "../../api.ts";
import { keyedStore } from "../../store.ts";
import { currentAccount, latestWorkspace } from "./room-feed.ts";

const doneShownMs = 3500;

type Direction = Extract<SyncDirection, "pull" | "push">;

/** What a person last asked of a workspace. An answer keeps what the room said at the time. */
export type WorkspaceSync =
	| { kind: "idle" }
	| { kind: "saving" }
	| { kind: "syncing"; direction: Direction }
	| { kind: "queued"; direction: Direction; since: RoomWorkspaceState }
	| { kind: "done"; direction: Direction; since: RoomWorkspaceState }
	| { kind: "failed"; error: ClientError; since: RoomWorkspaceState };

const idle = { kind: "idle" } as const;

// A request can finish while the member list is closed.
const syncs = keyedStore<WorkspaceSync>(idle);

export function isBusy(sync: WorkspaceSync) {
	return sync.kind === "saving" || sync.kind === "syncing";
}

/** Whether the room has said something newer than the answer. */
export function isSuperseded(
	sync: WorkspaceSync,
	workspace: RoomWorkspaceState,
) {
	switch (sync.kind) {
		case "queued":
			// Even an identical sync error arrives as a new workspace snapshot.
			return workspace !== sync.since;
		case "done":
		case "failed":
			return workspace.lastSyncError === null
				? workspace.lastSyncedAt !== null &&
						workspace.lastSyncedAt !== sync.since.lastSyncedAt
				: workspace.lastSyncError !== sync.since.lastSyncError;
		default:
			return false;
	}
}

export function useWorkspaceSync(
	deliveryId: DeliveryId,
	workspace: RoomWorkspaceState | undefined,
) {
	const key = `${currentAccount()}:${deliveryId}:${workspace?.id}`;
	const stored = syncs.useValue(key);
	const over = workspace !== undefined && isSuperseded(stored, workspace);

	useEffect(() => {
		function clear() {
			if (syncs.read(key) === stored) syncs.write(key, idle);
		}
		if (over) {
			clear();
			return;
		}
		if (stored.kind !== "done") return;
		const timer = setTimeout(clear, doneShownMs);
		return () => clearTimeout(timer);
	}, [key, stored, over]);

	/** Sends one request at a time, and resolves to whether it went through. */
	async function request<T>(
		busy: WorkspaceSync,
		send: (id: WorkspaceId) => Promise<Result<T>>,
		answered: (value: T, since: RoomWorkspaceState) => WorkspaceSync,
	) {
		if (workspace === undefined || isBusy(syncs.read(key))) return false;
		syncs.write(key, busy);
		const result = await send(workspace.id);
		const since = latestWorkspace(deliveryId, workspace.id) ?? workspace;
		syncs.write(
			key,
			result.ok
				? answered(result.value, since)
				: { kind: "failed", error: result.error, since },
		);
		return result.ok;
	}

	return {
		state: over ? idle : stored,
		setMode: (syncMode: SyncMode) =>
			request(
				{ kind: "saving" },
				(id) => api.updateWorkspacePolicy(deliveryId, id, { syncMode }),
				() => idle,
			),
		sync: (direction: Direction) =>
			request(
				{ kind: "syncing", direction },
				(id) => api.syncWorkspace(deliveryId, id, { direction }),
				({ status }, since) =>
					status === "completed"
						? { kind: "done", direction, since }
						: // The computer may have finished before this answer came.
							{ kind: "queued", direction, since: workspace ?? since },
			),
	};
}
