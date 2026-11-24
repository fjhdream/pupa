import type { InviteView, Session, User } from "../shared/api.ts";

export type InviteStep =
	| { kind: "closed"; reason: "expired" | "accepted" }
	| { kind: "sign-up" }
	| { kind: "sign-in" }
	| { kind: "join"; user: User }
	| { kind: "wrong-account"; user: User };

export const inviteStep = (
	invite: InviteView,
	session: Session,
): InviteStep => {
	switch (invite.state) {
		case "expired":
		case "accepted":
			return { kind: "closed", reason: invite.state };
		case "open":
			break;
		default: {
			const _exhaustive: never = invite.state;
			return _exhaustive;
		}
	}
	switch (session.state) {
		case "signed-in":
			return session.user.email === invite.email
				? { kind: "join", user: session.user }
				: { kind: "wrong-account", user: session.user };
		case "setup":
		case "anonymous":
			return invite.hasAccount ? { kind: "sign-in" } : { kind: "sign-up" };
		default: {
			const _exhaustive: never = session;
			return _exhaustive;
		}
	}
};
