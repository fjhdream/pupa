import { humanOf, type RoomState } from "../contract/room.ts";
import type { User } from "../contract/web-api.ts";

export type InvitePermission =
	| { kind: "allowed" }
	| { kind: "admin-only"; isOwner: boolean }
	| { kind: "owner-only" };

const hasServerAgent = (state: RoomState) =>
	state.members.some(
		(member) => member.kind === "agent" && member.agent.host.kind === "server",
	);

export const invitePermission = (
	state: RoomState,
	me: User,
): InvitePermission => {
	const isOwner = humanOf(state, me.id)?.role === "owner";
	if (hasServerAgent(state)) {
		return me.isAdmin ? { kind: "allowed" } : { kind: "admin-only", isOwner };
	}
	return isOwner ? { kind: "allowed" } : { kind: "owner-only" };
};
