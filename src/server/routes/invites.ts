import type { Context, Hono } from "hono";
import type { z } from "zod";
import { newId } from "../../contract/ids.ts";
import {
	type AcceptedInvite,
	InviteToken,
	type InviteView,
	type SignedUpWithInvite,
	SignupWithInviteRequest,
	type User,
} from "../../contract/web-api.ts";
import { hashToken, type Passwords } from "../auth.ts";
import {
	acceptInvite,
	type Inviter,
	inviteState,
	join,
	type Rejection,
	usableInvite,
} from "../decisions.ts";
import { notFound, parseBody, refuse } from "../http.ts";
import type { Logger } from "../log.ts";
import type { Room } from "../room.ts";
import type { Rooms } from "../rooms.ts";
import type { Sessions } from "../sessions.ts";
import type { Invite, Store } from "../store.ts";

const inviteRoute = "/api/invites/:token";

type Match = {
	invite: Invite;
	inviter: Inviter | undefined;
	tokenHash: string;
	room: Room;
};

export const inviteRoutes = (
	app: Hono,
	{
		store,
		rooms,
		sessions,
		passwords,
		log,
	}: {
		store: Store;
		rooms: Rooms;
		sessions: Sessions;
		passwords: Passwords;
		log: Logger;
	},
) => {
	const read = async (tokenHash: string): Promise<Match | undefined> => {
		const invite = await store.invite(tokenHash);
		const room = invite && rooms.get(invite.deliveryId);
		if (invite === undefined || room === undefined) return undefined;
		const inviter = (await store.inviterOf(tokenHash))?.user;
		return { invite, inviter, tokenHash, room };
	};

	const found = async (c: Context): Promise<Match | undefined> => {
		const token = InviteToken.safeParse(c.req.param("token"));
		return token.success ? read(hashToken(token.data)) : undefined;
	};

	const signupBlocker = async ({
		invite,
		inviter,
		room,
	}: Match): Promise<Rejection | undefined> => {
		const usable = usableInvite(room.state(), invite, inviter, new Date());
		if (!usable.ok) return usable.rejection;
		return (await store.accountByEmail(invite.email)) === undefined
			? undefined
			: { kind: "email_taken" };
	};

	app.get(inviteRoute, async (c) => {
		const match = await found(c);
		if (match === undefined) return notFound(c);
		const { invite, inviter, room } = match;
		const state = inviteState(room.state(), invite, inviter, new Date());
		return c.json(
			(state === "open"
				? {
						state,
						email: invite.email,
						deliveryTitle: invite.deliveryTitle,
						inviterName: invite.inviterName,
						hasAccount:
							(await store.accountByEmail(invite.email)) !== undefined,
					}
				: { state }) satisfies InviteView,
		);
	});

	app.post(`${inviteRoute}/signup`, async (c) => {
		const match = await found(c);
		if (match === undefined) return notFound(c);
		const { invite, tokenHash, room } = match;
		const early = await signupBlocker(match);
		if (early !== undefined) return refuse(c, early);
		const body = await parseBody(c, SignupWithInviteRequest);
		if (!body.ok) return body.response;
		const passwordHash = await passwords.hash(body.value.password);
		const user: User = {
			id: newId.user(),
			email: invite.email,
			displayName: body.value.displayName,
			isAdmin: false,
		};
		const blocker = await store.transaction(async () => {
			const late = await signupBlocker((await read(tokenHash)) ?? match);
			if (late !== undefined) return late;
			const now = new Date().toISOString();
			await store.insertUser({ user, passwordHash }, now);
			if (!(await store.acceptInvite(tokenHash, now))) {
				return {
					kind: "invite_closed",
					state: "accepted",
				} satisfies Rejection;
			}
			await room.append(join(room.state(), user).events);
			return undefined;
		});
		if (blocker !== undefined) return refuse(c, blocker);
		await sessions.start(c, user);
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
		sessions.required(async (c, user) => {
			const token = InviteToken.safeParse(c.req.param("token"));
			if (!token.success) return notFound(c);
			const tokenHash = hashToken(token.data);
			const outcome = await store.transaction(async () => {
				const match = await read(tokenHash);
				if (match === undefined) return { joined: false as const };
				const decision = acceptInvite(
					match.room.state(),
					user,
					match.invite,
					match.inviter,
					new Date(),
				);
				if (!decision.ok)
					return { joined: false as const, rejection: decision.rejection };
				if (!(await store.acceptInvite(tokenHash, new Date().toISOString()))) {
					return {
						joined: false as const,
						rejection: {
							kind: "invite_closed" as const,
							state: "accepted" as const,
						},
					};
				}
				await match.room.append(decision.events);
				return { joined: true as const, deliveryId: match.invite.deliveryId };
			});
			if (!outcome.joined) {
				return outcome.rejection === undefined
					? notFound(c)
					: refuse(c, outcome.rejection);
			}
			log.info("invite.accepted", {
				deliveryId: outcome.deliveryId,
				userId: user.id,
			});
			return c.json({
				deliveryId: outcome.deliveryId,
			} satisfies z.infer<typeof AcceptedInvite>);
		}),
	);
};
