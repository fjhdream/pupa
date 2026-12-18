import type { AgentHost, Member } from "@pupa/contract/events.ts";
import type { MachineId, MemberId } from "@pupa/contract/ids.ts";

export function agentHostOf(
	memberById: ReadonlyMap<MemberId, Member>,
	agentId: MemberId,
): AgentHost | undefined {
	const agent = memberById.get(agentId);
	return agent?.kind === "agent" ? agent.agent.host : undefined;
}

export function machineHostOf(
	memberById: ReadonlyMap<MemberId, Member>,
	machineId: MachineId,
): AgentHost | undefined {
	for (const member of memberById.values()) {
		const host = member.kind === "agent" ? member.agent.host : undefined;
		if (host?.kind === "machine" && host.machineId === machineId) return host;
	}
	return undefined;
}
