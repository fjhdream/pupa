import { applyContext } from "../../../../packages/contract/src/context.ts";
import {
	type EventBody,
	Handle,
	type HumanMember,
	handleFromName,
	type Role,
} from "../../../../packages/contract/src/events.ts";
import {
	type MemberId,
	type MessageId,
	newId,
	type UserId,
	type WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../../../packages/contract/src/images.ts";
import { parseMentions } from "../../../../packages/contract/src/mentions.ts";
import {
	emptyRoom,
	humanOf,
	invitePermission,
	type RoomState,
} from "../../../../packages/contract/src/room.ts";
import {
	offersThinking,
	type Thinking,
} from "../../../../packages/contract/src/thinking.ts";
import type { Email, User } from "../../../../packages/contract/src/web-api.ts";
import type {
	MessageSyncOverride,
	SyncMode,
} from "../../../../packages/contract/src/workspaces.ts";
import type { Invite, OrgInvite } from "../../store.ts";
import { runThinking } from "./agent-handoff.ts";
import { contextEvent } from "./context-decisions.ts";
import { agreementPatchesIn } from "./context-reply.ts";
import {
	type Accepted,
	type Decision,
	type InviteState,
	type Rejected,
	reject,
} from "./rejections.ts";

const fallbackHandle = Handle.parse("member");

const freeHandle = (state: RoomState, base: Handle): Handle => {
	const taken = new Set(state.members.map((member) => member.handle));
	if (!taken.has(base)) return base;
	for (let n = 2; ; n += 1) {
		const suffix = `-${n}`;
		const candidate = Handle.parse(
			`${base.slice(0, 32 - suffix.length)}${suffix}`,
		);
		if (!taken.has(candidate)) return candidate;
	}
};

const handleOf = (user: User): Handle =>
	handleFromName(user.displayName) ??
	handleFromName(user.email.split("@")[0] ?? "") ??
	fallbackHandle;

const joined = (
	state: RoomState,
	user: User,
	role: Role,
): Accepted<MemberId> => {
	const id = newId.member();
	return {
		ok: true,
		id,
		events: [
			{
				kind: "member.joined",
				member: {
					id,
					kind: "human",
					handle: freeHandle(state, handleOf(user)),
					displayName: user.displayName,
					userId: user.id,
					role,
				},
			},
		],
	};
};

export const admit = (
	state: RoomState,
	user: User,
): { ok: true; member: HumanMember } | Rejected => {
	const member = humanOf(state, user.id);
	return member === undefined
		? reject({ kind: "not_member" })
		: { ok: true, member };
};

export const foundDelivery = (user: User): Accepted<MemberId> =>
	joined(emptyRoom, user, "owner");

export const join = (state: RoomState, user: User): Accepted<MemberId> => {
	const member = humanOf(state, user.id);
	return member === undefined
		? joined(state, user, "member")
		: { ok: true, id: member.id, events: [] };
};

export type Inviter = { id: UserId; mayRunServerAgents: boolean };

export const inviteStateFor = (
	invite: Pick<Invite, "acceptedAt" | "expiresAt">,
	inviterMayInvite: boolean,
	now: Date,
): InviteState => {
	if (invite.acceptedAt !== null) return "accepted";
	if (invite.expiresAt <= now.toISOString()) return "expired";
	return inviterMayInvite ? "open" : "expired";
};

export const inviteState = (
	state: RoomState,
	invite: Pick<Invite, "acceptedAt" | "expiresAt">,
	inviter: Inviter | undefined,
	now: Date,
): InviteState => inviteStateFor(invite, mayStillInvite(state, inviter), now);

export const usableInvite = (
	state: RoomState,
	invite: Invite,
	inviter: Inviter | undefined,
	now: Date,
): { ok: true } | Rejected => {
	const current = inviteState(state, invite, inviter, now);
	return current === "open"
		? { ok: true }
		: reject({ kind: "invite_closed", state: current });
};

export const acceptInvite = (
	state: RoomState,
	user: User,
	invite: Invite,
	inviter: Inviter | undefined,
	now: Date,
	{ guest, admitsGuests }: { guest: boolean; admitsGuests: boolean },
): Decision<MemberId> => {
	const usable = usableInvite(state, invite, inviter, now);
	if (!usable.ok) return usable;
	if (invite.email !== user.email) return reject({ kind: "wrong_account" });
	if (guest && !admitsGuests) return reject({ kind: "guest_refused" });
	return join(state, user);
};

export const joinOrg = (
	invite: Pick<OrgInvite, "email">,
	state: InviteState,
	user: User,
	inOrg: boolean,
): { ok: true } | Rejected => {
	if (state !== "open") return reject({ kind: "org_invite_closed", state });
	if (invite.email !== user.email) return reject({ kind: "wrong_account" });
	if (inOrg) return reject({ kind: "already_in_org", email: user.email });
	return { ok: true };
};

export type Caller = {
	member: HumanMember;
	mayRunServerAgents: boolean;
	mayRunSandboxAgents?: boolean;
	wakesSandboxes?: boolean;
};

const mayInvite = (state: RoomState, by: Caller): { ok: true } | Rejected => {
	const permission = invitePermission(state, {
		id: by.member.userId,
		mayRunServerAgents: by.mayRunServerAgents,
	});
	switch (permission.kind) {
		case "allowed":
			return { ok: true };
		case "admin-only":
			return reject({
				kind: "admin_only",
				action: "invite people to a delivery with an agent on the server",
			});
		case "owner-only":
			return reject({ kind: "owner_only", action: "invite people" });
		default: {
			const _exhaustive: never = permission;
			return _exhaustive;
		}
	}
};

const mayStillInvite = (state: RoomState, inviter: Inviter | undefined) => {
	if (inviter === undefined) return false;
	const member = humanOf(state, inviter.id);
	return (
		member !== undefined &&
		mayInvite(state, {
			member,
			mayRunServerAgents: inviter.mayRunServerAgents,
		}).ok
	);
};

export const inviteTo = (
	state: RoomState,
	by: Caller,
	invitee: { email: Email; userId: UserId | undefined; guest: boolean },
	admitsGuests: boolean,
): { ok: true } | Rejected => {
	const allowed = mayInvite(state, by);
	if (!allowed.ok) return allowed;
	if (invitee.userId !== undefined && humanOf(state, invitee.userId)) {
		return reject({ kind: "already_member", email: invitee.email });
	}
	if (invitee.guest && !admitsGuests) {
		return reject({ kind: "guest_refused" });
	}
	return { ok: true };
};

export const postMessage = (
	state: RoomState,
	by: HumanMember,
	body: string,
	images: readonly MessageImage[] = [],
	thinking: readonly { agentId: MemberId; thinking: Thinking }[] = [],
	id: MessageId = newId.message(),
	sync?: MessageSyncOverride,
):
	| { ok: true; id: MessageId; events: EventBody[] }
	| { ok: false; reason: "context" | "thinking" } => {
	const requested = agreementPatchesIn(body);
	if (requested.length > 0 && !applyContext(state.context, requested).ok) {
		return { ok: false, reason: "context" };
	}
	const mentions = parseMentions(body, state.members);
	const agentIds = mentions.filter((memberId) =>
		state.members.some(
			(member) => member.id === memberId && member.kind === "agent",
		),
	);
	const queued =
		body.length === 0
			? []
			: agentIds.map((agentId) => {
					const member = state.members.find(
						(candidate) => candidate.id === agentId,
					);
					if (
						member?.kind === "agent" &&
						!offersThinking(member.agent.runner)
					) {
						return {
							kind: "run.queued" as const,
							run: {
								id: newId.run(),
								agentId,
								triggerMessageId: id,
								...(sync === undefined ? {} : { sync }),
							},
						};
					}
					const snapshot = runThinking(state, agentId, thinking);
					return snapshot === undefined
						? undefined
						: {
								kind: "run.queued" as const,
								run: {
									id: newId.run(),
									agentId,
									triggerMessageId: id,
									thinking: snapshot,
									...(sync === undefined ? {} : { sync }),
								},
							};
				});
	if (queued.some((event) => event === undefined)) {
		return { ok: false, reason: "thinking" };
	}
	return {
		ok: true,
		id,
		events: [
			{
				kind: "message.posted",
				message: {
					id,
					authorId: by.id,
					body,
					mentions,
					...(images.length > 0 ? { images: [...images] } : {}),
				},
			},
			...contextEvent(state, by.id, agreementPatchesIn(body)),
			...queued.flatMap((event) => (event === undefined ? [] : [event])),
		],
	};
};

export const updateWorkspacePolicy = (
	state: RoomState,
	workspaceId: WorkspaceId,
	syncMode: SyncMode,
): Decision<WorkspaceId> => {
	const workspace = state.workspaces.get(workspaceId);
	if (workspace === undefined) {
		return reject({ kind: "workspace_not_found" });
	}
	return {
		ok: true,
		id: workspace.id,
		events: [
			{
				kind: "workspace.updated",
				workspaceId: workspace.id,
				memberId: workspace.memberId,
				backing: workspace.backing,
				syncMode,
			},
		],
	};
};
