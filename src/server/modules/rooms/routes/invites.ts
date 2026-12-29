import type { Context, Hono } from "hono";
import type { z } from "zod";
import {
	newId,
	type OrgId,
	type UserId,
} from "../../../../../packages/contract/src/ids.ts";
import { may, OrgRole } from "../../../../../packages/contract/src/orgs.ts";
import {
	type AcceptedInvite,
	type CreatedInvite,
	CreateInviteRequest,
	InviteToken,
	type InviteView,
	type SignedUpWithInvite,
	SignupWithInviteRequest,
	type User,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../runtime/log.ts";
import type { Callers } from "../../../callers.ts";
import { mount, notFound, parseBody, refuse, withBody } from "../../../http.ts";
import type { Invite } from "../../../store.ts";
import type { Sessions } from "../../accounts/index.ts";
import { hashToken, newToken, type Passwords } from "../../accounts/index.ts";
import {
	acceptInvite,
	type Inviter,
	inviteState,
	inviteTo,
	join,
	usableInvite,
} from "../decisions.ts";
import type { Rejection } from "../rejections.ts";
import type { Room } from "../room.ts";
import type { Rooms } from "../rooms.ts";
import type { RoomsStore } from "../store.ts";
import { seatedIn } from "./gates.ts";

export const inviteLifetimeMs = 7 * 24 * 60 * 60 * 1000;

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
		callers,
		log,
		deliveryInvitesAdmitGuests,
		deliveryInviteSignupJoinsOrg,
	}: {
		store: RoomsStore;
		rooms: Rooms;
		sessions: Sessions;
		passwords: Passwords;
		callers: Callers;
		log: Logger;
		deliveryInvitesAdmitGuests: boolean;
		deliveryInviteSignupJoinsOrg: boolean;
	},
) => {
	const inviterOf = async (
		tokenHash: string,
		orgId: OrgId,
	): Promise<Inviter | undefined> => {
		const account = await store.inviterOf(tokenHash);
		if (account === undefined) return undefined;
		const caller = await callers.in(account.user, orgId);
		return {
			id: account.user.id,
			mayRunServerAgents: may("runServerAgents", caller),
		};
	};

	const isGuest = async (userId: UserId | undefined, orgId: OrgId) =>
		userId === undefined
			? !deliveryInviteSignupJoinsOrg
			: (await store.orgStanding(orgId, userId))?.role === null;

	const read = async (tokenHash: string): Promise<Match | undefined> => {
		const invite = await store.invite(tokenHash);
		const room = invite && (await rooms.activate(invite.deliveryId));
		if (invite === undefined || room === undefined) return undefined;
		const inviter = await inviterOf(tokenHash, room.delivery.orgId);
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
		if (
			!deliveryInvitesAdmitGuests &&
			(await isGuest(undefined, room.delivery.orgId))
		) {
			return { kind: "guest_refused" };
		}
		return (await store.accountByEmail(invite.email)) === undefined
			? undefined
			: { kind: "email_taken" };
	};

	mount(
		app,
		webApi.createInvite,
		withBody(
			seatedIn({ rooms, sessions }),
			CreateInviteRequest,
			async (c, { email }, { user, room, member }) => {
				const account = await store.accountByEmail(email);
				const { orgId } = room.delivery;
				const decision = inviteTo(
					room.state(),
					{
						member,
						mayRunServerAgents: may(
							"runServerAgents",
							await callers.in(user, orgId),
						),
					},
					{
						email,
						userId: account?.user.id,
						guest: await isGuest(account?.user.id, orgId),
					},
					deliveryInvitesAdmitGuests,
				);
				if (!decision.ok) return refuse(c, decision.rejection);
				const token = newToken.invite();
				const now = new Date();
				const expiresAt = new Date(
					now.getTime() + inviteLifetimeMs,
				).toISOString();
				await store.insertInvite({
					tokenHash: hashToken(token),
					deliveryId: room.delivery.id,
					email,
					createdBy: user.id,
					createdAt: now.toISOString(),
					expiresAt,
				});
				log.info("invite.created", {
					deliveryId: room.delivery.id,
					userId: user.id,
				});
				return c.json({ token, email, expiresAt } satisfies CreatedInvite, 201);
			},
		),
	);

	mount(app, webApi.invite, async (c) => {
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

	mount(app, webApi.signupWithInvite, async (c) => {
		const match = await found(c);
		if (match === undefined) return notFound(c);
		const { invite, tokenHash } = match;
		const early = await signupBlocker(match);
		if (early !== undefined) return refuse(c, early);
		const body = await parseBody(c, SignupWithInviteRequest);
		if (!body.ok) return body.response;
		const passwordHash = await passwords.hash(body.value.password);
		const user: User = {
			id: newId.user(),
			email: invite.email,
			displayName: body.value.displayName,
		};
		const blocker = await rooms
			.withRoom(invite.deliveryId, (activeRoom) =>
				activeRoom.transaction(async () => {
					const late = await signupBlocker((await read(tokenHash)) ?? match);
					if (late !== undefined) return late;
					const now = new Date().toISOString();
					if (!(await store.acceptInvite(tokenHash, now))) {
						return {
							kind: "invite_closed",
							state: "accepted",
						} satisfies Rejection;
					}
					const membership = deliveryInviteSignupJoinsOrg
						? { orgId: activeRoom.delivery.orgId, role: OrgRole.enum.member }
						: undefined;
					if (
						!(await store.insertUserIfAbsent(
							{ user, passwordHash },
							now,
							membership,
						))
					) {
						throw new Error("email_taken");
					}
					await activeRoom.append(join(activeRoom.state(), user).events);
					return undefined;
				}),
			)
			.catch((error: unknown): Rejection => {
				if (error instanceof Error && error.message === "email_taken") {
					return { kind: "email_taken" };
				}
				throw error;
			});
		if (blocker === undefined) {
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
		}
		return refuse(c, blocker);
	});

	mount(
		app,
		webApi.acceptInvite,
		sessions.required(async (c, user) => {
			const invited = await found(c);
			if (invited === undefined) return notFound(c);
			const { tokenHash } = invited;
			const outcome = await rooms.withRoom(
				invited.invite.deliveryId,
				(activeRoom) =>
					activeRoom.transaction(async () => {
						const inv = await store.invite(tokenHash);
						if (inv === undefined) return { joined: false as const };
						const inviter = await inviterOf(
							tokenHash,
							activeRoom.delivery.orgId,
						);
						const decision = acceptInvite(
							activeRoom.state(),
							user,
							inv,
							inviter,
							new Date(),
							{
								guest: await isGuest(user.id, activeRoom.delivery.orgId),
								admitsGuests: deliveryInvitesAdmitGuests,
							},
						);
						if (!decision.ok)
							return { joined: false as const, rejection: decision.rejection };
						if (
							!(await store.acceptInvite(tokenHash, new Date().toISOString()))
						) {
							return {
								joined: false as const,
								rejection: {
									kind: "invite_closed" as const,
									state: "accepted" as const,
								},
							};
						}
						await activeRoom.append(decision.events);
						return { joined: true as const, deliveryId: inv.deliveryId };
					}),
			);
			if (outcome === undefined || !outcome.joined) {
				return outcome?.rejection === undefined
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
