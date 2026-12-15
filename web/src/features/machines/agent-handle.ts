import { handleFromName, type Member } from "@pupa/contract/events.ts";

export const agentHandle = (
	name: string,
	typed: string | null,
	members: readonly Pick<Member, "handle">[],
): string => {
	if (typed !== null) return typed;
	if (!name.trim()) return "";
	const derived = handleFromName(name);
	if (derived !== null) return derived;

	const taken = new Set<string>(members.map((member) => member.handle));
	let suggestion = "agent";
	for (let n = 2; taken.has(suggestion); n++) suggestion = `agent-${n}`;
	return suggestion;
};
