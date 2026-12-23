import type { Member, RunnerKind } from "@pupa/contract/events.ts";
import type { MemberId, UserId } from "@pupa/contract/ids.ts";
import type { User } from "@pupa/contract/web-api.ts";
import { agentConfig, members, personUser } from "./samples.ts";

/** A person or an agent. The seed picks one of the drawn avatars. */
export function member(
	{
		kind = "human",
		runner = "claude-code",
		seed = 1,
	}: {
		kind?: "human" | "agent";
		runner?: RunnerKind;
		seed?: number;
	} = {},
	index = 0,
): Member {
	const key = String(seed + index).padStart(16, "0");
	const id = `mem_${key}` as MemberId;
	const handle = "linxia" as Member["handle"];
	const displayName = kind === "human" ? "林夏" : "小满";
	return kind === "human"
		? {
				kind,
				id,
				userId: `usr_${key}` as UserId,
				handle,
				displayName,
				role: "owner",
			}
		: { kind, id, handle, displayName, agent: agentConfig(runner) };
}

/** Everyone in a room: the person and the agent that messages come from. */
export function memberById({
	personName = "林夏",
	agentName = "小满",
}: {
	personName?: string;
	agentName?: string;
} = {}): ReadonlyMap<MemberId, Member> {
	return new Map(members(personName, agentName).map((one) => [one.id, one]));
}

/** Who is signed in. */
export function account({ name = "林夏" }: { name?: string } = {}): User {
	return {
		id: personUser,
		displayName: name,
		email: "linxia@example.com" as User["email"],
	};
}
