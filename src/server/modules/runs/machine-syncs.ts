import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import {
	inlineJobArtifactsLimit,
	type MachineSyncTask,
} from "../../../../packages/contract/src/machine-api.ts";
import type { WorkspaceSyncRecord } from "../../store.ts";
import type { ObjectStore } from "../images/index.ts";
import { resolveJobArtifactsWithUrls } from "../workspaces/index.ts";
import { isoAt, type RunContext } from "./run-context.ts";

export interface MachineSyncs {
	/** A claim older than this may be taken by another pull. */
	readonly staleMs: number;
	claim(machineId: MachineId): Promise<MachineSyncTask[]>;
	/** Gives claimed tasks back that the machine will not hear of. */
	release(
		machineId: MachineId,
		tasks: ReadonlyArray<Pick<MachineSyncTask, "syncId">>,
	): Promise<void>;
}

/** The workspace syncs that a machine does between its runs. */
export function createMachineSyncs(
	{ store, graceMs, now }: Pick<RunContext, "store" | "graceMs" | "now">,
	objectStore: ObjectStore,
): MachineSyncs {
	const staleMs = Math.max(30_000, graceMs);

	async function taskFor(
		machineId: MachineId,
		sync: WorkspaceSyncRecord,
	): Promise<MachineSyncTask | undefined> {
		const workspace = await store.workspace(sync.workspaceId);
		if (workspace === undefined || workspace.machineId !== machineId) {
			await store.completeWorkspaceSync({
				syncId: sync.id,
				machineId,
				ok: false,
				error: "Workspace no longer belongs to this machine.",
				updatedAt: isoAt(now()),
			});
			return undefined;
		}
		const artifacts = await store.latestRoomArtifacts(sync.deliveryId);
		return {
			syncId: sync.id,
			workspaceId: workspace.id,
			deliveryId: sync.deliveryId,
			backing: workspace.backing,
			direction: sync.direction,
			remoteRevision: workspace.remoteRevision,
			artifacts: await resolveJobArtifactsWithUrls(
				objectStore,
				artifacts.slice(0, inlineJobArtifactsLimit),
			),
		};
	}

	async function release(
		machineId: MachineId,
		tasks: ReadonlyArray<Pick<MachineSyncTask, "syncId">>,
	): Promise<void> {
		if (tasks.length === 0) return;
		await store.releaseWorkspaceSyncs(
			machineId,
			tasks.map((task) => task.syncId),
			isoAt(now()),
		);
	}

	return {
		staleMs,
		claim: async (machineId) => {
			const atMs = now();
			const claimed = await store.claimPendingWorkspaceSyncs(
				machineId,
				isoAt(atMs),
				isoAt(atMs - staleMs),
			);
			const tasks: MachineSyncTask[] = [];
			try {
				for (const sync of claimed) {
					const task = await taskFor(machineId, sync);
					if (task !== undefined) tasks.push(task);
				}
			} catch (error) {
				// Otherwise nobody could take them until the claims are stale.
				await release(
					machineId,
					claimed.map(({ id }) => ({ syncId: id })),
				).catch(() => undefined);
				throw error;
			}
			return tasks;
		},
		release,
	};
}
