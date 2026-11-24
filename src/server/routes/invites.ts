import type { Context, Hono } from "hono";
import type { z } from "zod";
import {
	type AcceptedInvite,
	InviteToken,
	type InviteView,
	type SignedUpWithInvite,
	SignupWithInviteRequest,
	type User,
} from "../../shared/api.ts";
import { newId } from "../../shared/ids.ts";
import type { Services } from "../app.ts";
import { hashPassword, hashToken } from "../auth.ts";
import {
	acceptInvite,
	inviteState,
	join,
	type Rejection,
	usableInvite,
} from "../decisions.ts";
import { notFound, parseBody, refuse } from "../http.ts";
import type { Room } from "../room.ts";
import type { Invite } from "../store.ts";

const inviteRoute = "/api/invites/:token";

export const inviteRoutes = (
	app: Hono,
	{ store, rooms, sessions, log }: Services,
) => {
	const found = (
		c: Context,
	): { invite: Invite; tokenHash: string; room: Room } | undefined => {
		const token = InviteToken.safeParse(c.req.param("token"));
		if (!token.success) return undefined;
		const tokenHash = hashToken(token.data);
		const invite = store.invite(tokenHash);
		const room = invite && rooms.get(invite.deliveryId);
		return invite && room && { invite, tokenHash, room };
	};

	const signupBlocker = (invite: Invite): Rejection | undefined => {
		const usable = usableInvite(invite, new Date());
		if (!usable.ok) return usable.rejection;
		return store.accountByEmail(invite.email) === undefined
			? undefined
			: { kind: "email_taken" };
	};

	app.get(inviteRoute, (c) => {
		const match = found(c);
		if (match === undefined) return notFound(c);
		const { invite } = match;
		const state = inviteState(invite, new Date());
		return c.json(
			(state === "open"
				? {
						state,
						email: invite.email,
						deliveryTitle: invite.deliveryTitle,
						inviterName: invite.inviterName,
						hasAccount: store.accountByEmail(invite.email) !== undefined,
					}
				: { state }) satisfies InviteView,
		);
	});

	app.post(`${inviteRoute}/signup`, async (c) => {
		const match = found(c);
		if (match === undefined) return notFound(c);
		const { invite, tokenHash, room } = match;
		const early = signupBlocker(invite);
		if (early !== undefined) return refuse(c, early);
		const body = await parseBody(c, SignupWithInviteRequest);
		if (!body.ok) return body.response;
		const passwordHash = await hashPassword(body.value.password);
		const user: User = {
			id: newId.user(),
			email: invite.email,
			displayName: body.value.displayName,
			isAdmin: false,
		};
		const blocker = store.transaction(() => {
			const late = signupBlocker(store.invite(tokenHash) ?? invite);
			if (late !== undefined) return late;
			const now = new Date().toISOString();
			store.insertUser({ user, passwordHash }, now);
			store.acceptInvite(tokenHash, now);
			room.append(join(room.state(), user).events);
			return undefined;
		});
		if (blocker !== undefined) return refuse(c, blocker);
		sessions.start(c, user);
		log.info("invite.signed_up", {
			deliveryId: invite.deliveryId,
			userId: user.id,
		});
		return c.json(
			{ user, deliveryId: invite.deliveryId } satisfies z.infer<
				typeof SignedUpWithInvite
			>,
			201,
		);
	});

	app.post(
		`${inviteRoute}/accept`,
		sessions.required((c, user) => {
			const match = found(c);
			if (match === undefined) return notFound(c);
			const { invite, tokenHash, room } = match;
			const decision = acceptInvite(room.state(), user, invite, new Date());
			if (!decision.ok) return refuse(c, decision.rejection);
			store.transaction(() => {
				store.acceptInvite(tokenHash, new Date().toISOString());
				room.append(decision.events);
			});
			log.info("invite.accepted", {
				deliveryId: invite.deliveryId,
				userId: user.id,
			});
			return c.json({
				deliveryId: invite.deliveryId,
			} satisfies z.infer<typeof AcceptedInvite>);
		}),
	);
};
