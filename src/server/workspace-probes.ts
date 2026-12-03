import { setTimeout as sleep } from "node:timers/promises";
import { newId, type UserId } from "../../packages/contract/src/ids.ts";
import {
	compareVersions,
	version,
} from "../../packages/contract/src/version.ts";
import { acceptReportedDirectory } from "../runtime/workspace-path.ts";
import type { DurableRunCoordinator } from "./durable-runs.ts";
import type { Store } from "./store.ts";

// Machine programs from 1.11.0 answer workspace probes. Older ones stay
// connected and are not asked, so a path only they could see is still refused.
const probeSince = version("1.11.0");
const waitMs = 2_500;
const pollMs = 40;
const expireMs = 60_000;

export const resolveWorkspaceElsewhere = async ({
	store,
	coordinator,
	ownerId,
	requested,
	signal,
}: {
	store: Store;
	coordinator: Pick<DurableRunCoordinator, "machineContract">;
	ownerId: UserId;
	requested: string;
	signal: AbortSignal;
}): Promise<string | undefined> => {
	const capable = [];
	for (const machine of await store.machinesOf(ownerId)) {
		const contract = await coordinator.machineContract(machine.id);
		if (contract !== undefined && compareVersions(contract, probeSince) >= 0) {
			capable.push(machine.id);
		}
	}
	if (capable.length === 0 || signal.aborted) return undefined;

	const id = newId.workspaceProbe();
	await store.deleteExpiredWorkspaceProbes(
		new Date(Date.now() - expireMs).toISOString(),
	);
	await store.insertWorkspaceProbe({
		id,
		ownerId,
		requested,
		createdAt: new Date().toISOString(),
	});
	const pending = new Set(capable);
	const deadline = Date.now() + waitMs;
	try {
		while (Date.now() < deadline && !signal.aborted) {
			const probe = await store.workspaceProbe(id);
			if (probe?.realPath != null) {
				return acceptReportedDirectory(probe.realPath);
			}
			for (const report of await store.workspaceProbeReports(id)) {
				pending.delete(report.machineId);
			}
			if (pending.size === 0) return undefined;
			await sleep(pollMs);
		}
		return undefined;
	} finally {
		await store.deleteWorkspaceProbe(id);
	}
};
