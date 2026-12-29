import { join } from "node:path";
import type { AgentMember } from "../../../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	newId,
	type WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import type { WorkspaceRecord } from "./rows.ts";
import type { WorkspacesStore } from "./store.ts";

export function serverWorkspaceRoot(
	dataDir: string,
	workspaceId: WorkspaceId,
): string {
	return join(dataDir, "workspaces", workspaceId);
}

export async function ensureWorkspaceRecord({
	store,
	deliveryId,
	agent,
	nowIso,
}: {
	store: WorkspacesStore;
	deliveryId: DeliveryId;
	agent: AgentMember;
	nowIso: string;
}): Promise<WorkspaceRecord> {
	const existing = await store.workspaceByMember(deliveryId, agent.id);
	if (existing !== undefined) return existing;
	const configured = agent.agent.workspace;
	const host = agent.agent.host;
	const record = {
		id: configured?.id ?? newId.workspace(),
		deliveryId,
		memberId: agent.id,
		hostKind: host.kind,
		machineId: host.kind === "machine" ? host.machineId : null,
		backing: configured?.backing ?? { kind: "remote-desk" as const },
		syncMode: configured?.syncMode ?? ("auto" as const),
		createdAt: nowIso,
		updatedAt: nowIso,
	};
	try {
		return await store.insertWorkspace(record);
	} catch (error) {
		const raced = await store.workspaceByMember(deliveryId, agent.id);
		if (raced !== undefined) return raced;
		throw error;
	}
}
