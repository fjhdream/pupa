import type { AgentHost, Member } from "@pupa/contract/events.ts";
import type { MemberId } from "@pupa/contract/ids.ts";
import type { Resting } from "@pupa/contract/programs.ts";
import type { AgentReadinessList } from "@pupa/contract/web-api.ts";
import { blockedText } from "./labels.ts";

export type AgentBlock = Omit<
	AgentReadinessList["blocked"][number],
	"memberId"
>;

export type BlockedAgents = ReadonlyMap<MemberId, AgentBlock>;

export type RestingAgents = ReadonlyMap<MemberId, Resting>;

export interface AgentReadiness {
	blocked: BlockedAgents;
	resting: RestingAgents;
}

export function readinessOf(
	list: AgentReadinessList,
	members: readonly Member[],
): AgentReadiness {
	const hosts = new Map<MemberId, AgentHost>(
		members.flatMap((member) =>
			member.kind === "agent" ? [[member.id, member.agent.host]] : [],
		),
	);
	return {
		blocked: new Map(
			list.blocked.map(({ memberId, ...entry }) => [
				memberId,
				{
					...entry,
					get hint() {
						return blockedText(entry, hosts.get(memberId));
					},
				},
			]),
		),
		resting: new Map(
			(list.resting ?? []).map((entry) => [entry.memberId, entry.state]),
		),
	};
}
