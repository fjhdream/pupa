import type { Context, Hono } from "hono";
import type { z } from "zod";
import {
	newId,
	OrgId,
	type UserId,
} from "../../../packages/contract/src/ids.ts";
import {
	type Action,
	type Caller,
	inviteAction,
	may,
	newOrgCapabilities,
} from "../../../packages/contract/src/orgs.ts";
import {
	type AcceptedOrgInvite,
	CreateDeliveryRequest,
	type CreatedOrgInvite,
	CreateOrgInviteRequest,
	CreateOrgRequest,
	type DeliveryList,
	InviteToken,
	type Org,
	type OrgCapabilities,
	type OrgInviteView,
	type OrgList,
	type OrgMemberList,
	SetCapabilityRequest,
	type SignedUp,
	type SignedUpWithOrgInvite,
	SignupRequest,
	SignupWithInviteRequest,
	type User,
	webApi,
} from "../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../runtime/log.ts";
import { hashToken, newToken, type Passwords } from "../auth.ts";
import type { Callers } from "../callers.ts";
import {
	deliveryAsSeenBy,
	type InviteState,
	inviteStateFor,
	joinOrg,
	type Rejection,
} from "../decisions.ts";
import {
	type Gate,
	mount,
	notFound,
	parseBody,
	refuse,
	withBody,
} from "../http.ts";
import type { Rooms } from "../rooms.ts";
import type { Sessions } from "../sessions.ts";
import type { OrgInvite, OrgStanding, Store } from "../store.ts";
import { answerCreated } from "./deliveries.ts";
import { inviteLifetimeMs } from "./invites.ts";

type OrgSeat = { user: User; org: OrgStanding; caller: Caller };

// How a refusal names each action an org route asks about.
const refusedAction = {
	listOrgDeliveries: "list this team's deliveries",
	createOrgDelivery: "start a delivery in this team",
	listOrgMembers: "list this team's members",
	inviteToOrg: "invite people to this team",
	inviteOrgOwner: "invite an owner to this team",
	setOrgCapability: "change what this team may use",
} as const satisfies Partial<Record<Action, string>>;

type OrgAction = keyof typeof refusedAction;

const orgGate = ({
	store,
	sessions,
	callers,
}: {
	store: Store;
	sessions: Sessions;
	callers: Callers;
}) => {
	// To someone with no role in the org a refusal reads as nothing there, so
	// an org id does not tell an outsider that the org exists.
	// Passes when the caller may do any one of `actions`.
	const refusal = (
		c: Context,
		caller: Caller,
		...[action, ...others]: [OrgAction, ...OrgAction[]]
	) => {
		if ([action, ...others].some((each) => may(each, caller))) return undefined;
		return caller.role === null
			? notFound(c)
			: refuse(c, { kind: "org_role_only", action: refusedAction[action] });
	};

	const inOrg =
		(...actions: [OrgAction, ...OrgAction[]]): Gate<[OrgSeat]> =>
		(handler) =>
			sessions.required(async (c, user) => {
				const id = OrgId.safeParse(c.req.param("orgId"));
				const org = id.success
					? await store.orgStanding(id.data, user.id)
					: undefined;
				if (org === undefined) return notFound(c);
				const caller = callers.of(user, org);
				return (
					refusal(c, caller, ...actions) ?? handler(c, { user, org, caller })
				);
			});

	return { inOrg, refusal };
};

const isMember = async (store: Store, orgId: OrgId, userId: UserId) =>
	((await store.orgStanding(orgId, userId))?.role ?? null) !== null;

// The org routes every server mounts.
export const orgRoutes = (
	app: Hono,
	services: {
		store: Store;
		rooms: Rooms;
		sessions: Sessions;
		callers: Callers;
		log: Logger;
	},
) => {
	const { store, rooms, sessions, callers, log } = services;
	const { inOrg } = orgGate(services);

	const mayStartOrg: Gate<[User]> = (handler) =>
		sessions.required((c, user) =>
			may("createOrg", callers.of(user))
				? handler(c, user)
				: refuse(c, { kind: "admin_only", action: "start a team" }),
		);

	mount(
		app,
		webApi.orgs,
		sessions.required(async (c, user) =>
			c.json({
				orgs: await store.orgsOf(user.id),
			} satisfies z.infer<typeof OrgList>),
		),
	);

	mount(
		app,
		webApi.createOrg,
		withBody(mayStartOrg, CreateOrgRequest, async (c, { name }, user) => {
			const org = {
				id: newId.org(),
				name,
				createdAt: new Date().toISOString(),
			};
			await store.createOrg(org, user.id);
			log.info("org.created", { orgId: org.id, userId: user.id });
			return c.json(
				{
					id: org.id,
					name,
					role: "owner",
					capabilities: [...newOrgCapabilities],
				} satisfies Org,
				201,
			);
		}),
	);

	mount(
		app,
		webApi.orgDeliveries,
		inOrg("listOrgDeliveries")(async (c, { user, org, caller }) => {
			const deliveries = may("readEveryOrgDelivery", caller)
				? await store.deliveriesInOrg(org.id)
				: await store.deliveriesInOrgFor(org.id, user.id);
			const seesWorkspaces = may("chooseServerWorkspace", caller);
			return c.json({
				deliveries: deliveries.map((delivery) =>
					deliveryAsSeenBy(seesWorkspaces, delivery),
				),
			} satisfies z.infer<typeof DeliveryList>);
		}),
	);

	mount(
		app,
		webApi.createOrgDelivery,
		withBody(
			inOrg("createOrgDelivery"),
			CreateDeliveryRequest,
			async (c, body, { user, org, caller }) =>
				answerCreated(
					c,
					await rooms.create(user, body, {
						id: org.id,
						mayChooseWorkspace: may("chooseServerWorkspace", caller),
					}),
				),
		),
	);

	mount(
		app,
		webApi.orgMembers,
		inOrg("listOrgMembers")(async (c, { org }) =>
			c.json({
				members: await store.orgMembers(org.id),
			} satisfies z.infer<typeof OrgMemberList>),
		),
	);

	mount(
		app,
		webApi.setOrgCapability,
		withBody(
			inOrg("setOrgCapability"),
			SetCapabilityRequest,
			async (c, { capability, granted }, { user, org }) => {
				const capabilities = await store.setOrgCapability(
					org.id,
					capability,
					granted,
					new Date().toISOString(),
				);
				log.info("org.capability_set", {
					orgId: org.id,
					capability,
					granted,
					by: user.id,
				});
				return c.json({ capabilities } satisfies z.infer<
					typeof OrgCapabilities
				>);
			},
		),
	);
};

// Thrown inside a transaction to roll it back and answer with a rejection.
class Refused extends Error {
	readonly rejection: Rejection;

	constructor(rejection: Rejection) {
		super(rejection.kind);
		this.rejection = rejection;
	}
}

type Match = { invite: OrgInvite; state: InviteState; tokenHash: string };

// Org invites and sign-up, which only a shared server takes.
export const orgInviteRoutes = (
	app: Hono,
	services: {
		store: Store;
		sessions: Sessions;
		passwords: Passwords;
		callers: Callers;
		log: Logger;
	},
) => {
	const { store, sessions, passwords, callers, log } = services;
	const { inOrg, refusal } = orgGate(services);

	// An invite whose inviter may no longer invite its role reads as expired.
	const read = async (tokenHash: string): Promise<Match | undefined> => {
		const invite = await store.orgInvite(tokenHash);
		if (invite === undefined) return undefined;
		const inviter = await store.accountById(invite.createdBy);
		const inviterMayInvite =
			inviter !== undefined &&
			may(
				inviteAction(invite.role),
				await callers.in(inviter.user, invite.orgId),
			);
		return {
			invite,
			state: inviteStateFor(invite, inviterMayInvite, new Date()),
			tokenHash,
		};
	};

	const found = async (c: Context) => {
		const token = InviteToken.safeParse(c.req.param("token"));
		return token.success ? read(hashToken(token.data)) : undefined;
	};

	// Account writes in one transaction. A Refused thrown inside rolls it
	// back and becomes the answer.
	const settled = (work: () => Promise<Rejection | undefined>) =>
		store.transaction("accounts", work).catch((error: unknown) => {
			if (error instanceof Refused) return error.rejection;
			throw error;
		});

	const signupBlocker = async ({
		invite,
		state,
	}: Match): Promise<Rejection | undefined> => {
		if (state !== "open") return { kind: "org_invite_closed", state };
		return (await store.accountByEmail(invite.email)) === undefined
			? undefined
			: { kind: "email_taken" };
	};

	mount(
		app,
		webApi.createOrgInvite,
		withBody(
			// Whoever may invite in some role gets as far as the body, which
			// names the role the one rule below decides.
			inOrg("inviteToOrg", "inviteOrgOwner"),
			CreateOrgInviteRequest,
			async (c, { email, role }, { user, org, caller }) => {
				const refused = refusal(c, caller, inviteAction(role));
				if (refused !== undefined) return refused;
				const account = await store.accountByEmail(email);
				if (
					account !== undefined &&
					(await isMember(store, org.id, account.user.id))
				) {
					return refuse(c, { kind: "already_in_org", email });
				}
				const token = newToken.invite();
				const now = new Date();
				const expiresAt = new Date(
					now.getTime() + inviteLifetimeMs,
				).toISOString();
				await store.insertOrgInvite({
					tokenHash: hashToken(token),
					orgId: org.id,
					email,
					role,
					createdBy: user.id,
					createdAt: now.toISOString(),
					expiresAt,
				});
				log.info("org.invite.created", {
					orgId: org.id,
					userId: user.id,
					role,
				});
				return c.json(
					{ token, email, role, expiresAt } satisfies CreatedOrgInvite,
					201,
				);
			},
		),
	);

	mount(app, webApi.orgInvite, async (c) => {
		const match = await found(c);
		if (match === undefined) return notFound(c);
		const { invite, state } = match;
		return c.json(
			(state === "open"
				? {
						state,
						email: invite.email,
						orgName: invite.orgName,
						inviterName: invite.inviterName,
						role: invite.role,
						hasAccount:
							(await store.accountByEmail(invite.email)) !== undefined,
					}
				: { state }) satisfies OrgInviteView,
		);
	});

	mount(app, webApi.signupWithOrgInvite, async (c) => {
		const match = await found(c);
		if (match === undefined) return notFound(c);
		const early = await signupBlocker(match);
		if (early !== undefined) return refuse(c, early);
		const body = await parseBody(c, SignupWithInviteRequest);
		if (!body.ok) return body.response;
		const { invite, tokenHash } = match;
		const passwordHash = await passwords.hash(body.value.password);
		const user: User = {
			id: newId.user(),
			email: invite.email,
			displayName: body.value.displayName,
			isAdmin: false,
		};
		const blocker = await settled(async () => {
			const late = await signupBlocker((await read(tokenHash)) ?? match);
			if (late !== undefined) return late;
			const now = new Date().toISOString();
			const membership = { orgId: invite.orgId, role: invite.role };
			if (
				!(await store.insertUserIfAbsent(
					{ user, passwordHash },
					now,
					membership,
				))
			) {
				return { kind: "email_taken" };
			}
			if (!(await store.acceptOrgInvite(tokenHash, now))) {
				throw new Refused({ kind: "org_invite_closed", state: "accepted" });
			}
			return undefined;
		});
		if (blocker !== undefined) return refuse(c, blocker);
		await sessions.start(c, user);
		log.info("org.joined", {
			orgId: invite.orgId,
			userId: user.id,
			role: invite.role,
		});
		return c.json(
			{ user, orgId: invite.orgId } satisfies z.infer<
				typeof SignedUpWithOrgInvite
			>,
			201,
		);
	});

	mount(
		app,
		webApi.acceptOrgInvite,
		sessions.required(async (c, user) => {
			const match = await found(c);
			if (match === undefined) return notFound(c);
			const { invite, tokenHash } = match;
			const blocker = await settled(async () => {
				const current = (await read(tokenHash)) ?? match;
				const decision = joinOrg(
					current.invite,
					current.state,
					user,
					await isMember(store, invite.orgId, user.id),
				);
				if (!decision.ok) return decision.rejection;
				const now = new Date().toISOString();
				if (
					!(await store.addOrgMember(invite.orgId, user.id, invite.role, now))
				) {
					return { kind: "already_in_org", email: user.email };
				}
				if (!(await store.acceptOrgInvite(tokenHash, now))) {
					throw new Refused({ kind: "org_invite_closed", state: "accepted" });
				}
				return undefined;
			});
			if (blocker !== undefined) return refuse(c, blocker);
			log.info("org.joined", {
				orgId: invite.orgId,
				userId: user.id,
				role: invite.role,
			});
			return c.json({ orgId: invite.orgId } satisfies z.infer<
				typeof AcceptedOrgInvite
			>);
		}),
	);

	// Someone not signed in starts an org by signing up, which the policy
	// allows only while the server takes sign-ups. The first account is made
	// by setup, never here.
	mount(app, webApi.signup, async (c) => {
		if (!(await store.hasUsers()) || !may("createOrg", callers.of(undefined))) {
			return refuse(c, { kind: "signup_closed" });
		}
		const body = await parseBody(c, SignupRequest);
		if (!body.ok) return body.response;
		const { email, displayName, password, orgName } = body.value;
		if ((await store.accountByEmail(email)) !== undefined) {
			return refuse(c, { kind: "account_exists" });
		}
		const passwordHash = await passwords.hash(password);
		const user: User = { id: newId.user(), email, displayName, isAdmin: false };
		const now = new Date().toISOString();
		const org = { id: newId.org(), name: orgName, createdAt: now };
		const blocker = await settled(async () => {
			if (!(await store.insertUserIfAbsent({ user, passwordHash }, now))) {
				return { kind: "account_exists" };
			}
			await store.createOrg(org, user.id);
			return undefined;
		});
		if (blocker !== undefined) return refuse(c, blocker);
		await sessions.start(c, user);
		log.info("user.signed_up", { userId: user.id, orgId: org.id });
		return c.json(
			{ user, orgId: org.id } satisfies z.infer<typeof SignedUp>,
			201,
		);
	});
};
