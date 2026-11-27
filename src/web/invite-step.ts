import type {
	InviteView,
	Session,
	User,
} from "../../packages/contract/src/web-api.ts";

export type OpenInvite = Extract<InviteView, { state: "open" }>;

export type InviteStep =
	| { kind: "closed"; reason: Exclude<InviteView["state"], "open"> }
	| { kind: "sign-up"; invite: OpenInvite }
	| { kind: "sign-in"; invite: OpenInvite }
	| { kind: "join"; invite: OpenInvite; user: User }
	| { kind: "wrong-account"; invite: OpenInvite; user: User };

const openStep = (invite: OpenInvite, session: Session): InviteStep => {
	switch (session.state) {
		case "signed-in":
			return session.user.email === invite.email
				? { kind: "join", invite, user: session.user }
				: { kind: "wrong-account", invite, user: session.user };
		case "setup":
		case "anonymous":
			return invite.hasAccount
				? { kind: "sign-in", invite }
				: { kind: "sign-up", invite };
		default: {
			const _exhaustive: never = session;
			return _exhaustive;
		}
	}
};

export const inviteStep = (
	invite: InviteView,
	session: Session,
): InviteStep => {
	switch (invite.state) {
		case "expired":
		case "accepted":
			return { kind: "closed", reason: invite.state };
		case "open":
			return openStep(invite, session);
		default: {
			const _exhaustive: never = invite;
			return _exhaustive;
		}
	}
};
