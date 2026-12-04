import type { Email, Session, User } from "@pupa/contract/web-api.ts";

// What the steps need from an open invite, into a delivery or into an org.
export type OpenView = { state: "open"; email: Email; hasAccount: boolean };
export type ClosedView = { state: "expired" } | { state: "accepted" };

export type InviteStep<Open extends OpenView> =
	| { kind: "closed"; reason: ClosedView["state"] }
	| { kind: "sign-up"; invite: Open }
	| { kind: "sign-in"; invite: Open }
	| { kind: "join"; invite: Open; user: User }
	| { kind: "wrong-account"; invite: Open; user: User };

const openStep = <Open extends OpenView>(
	invite: Open,
	session: Session,
): InviteStep<Open> => {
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

export const inviteStep = <Open extends OpenView>(
	invite: Open | ClosedView,
	session: Session,
): InviteStep<Open> => {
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
