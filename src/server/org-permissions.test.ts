import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Hono } from "hono";
import { ApiError } from "../../packages/contract/src/errors.ts";
import type {
	DeliveryId,
	OrgId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import type { OrgRole } from "../../packages/contract/src/orgs.ts";
import {
	CreatedOrgInvite,
	Delivery,
	DeliveryList,
	OrgList,
	paths,
	SignedUp,
	SignedUpWithOrgInvite,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { defaultOrgId } from "./store.ts";
import {
	type Client,
	clientFor,
	invite,
	json,
	password,
	sessionCookieOf,
	setUpAdmin,
	signUp,
	startPupa,
	type TestMode,
	tempDir,
} from "./testing.ts";

// Who the caller is to the org a row names. The platform admin and the guest
// each sit in one of org A's deliveries through a delivery invite; neither is
// in org A. The outsider has an org of their own and nothing in org A.
const standings = [
	"platform",
	"owner",
	"admin",
	"member",
	"guest",
	"outsider",
] as const;
type Standing = (typeof standings)[number];

// own: org A, where the standing holds. other: org B, where no caller has
// any standing. none: the action names no org.
type Scope = "own" | "other" | "none";

const signupOpen: TestMode = {
	kind: "shared",
	host: "127.0.0.1",
	publicUrl: undefined,
	orgSignup: true,
};
const signupClosed: TestMode = { ...signupOpen, orgSignup: false };

type Person = { client: Client; user: User };

let serial = 0;
const fresh = (what: string) => {
	serial += 1;
	return `${what}-${serial}`;
};
const emailOf = (name: string) => `${name.toLowerCase()}@example.com`;

const startTeam = async (app: Hono, name: string, orgName: string) => {
	const response = await clientFor(app).post(paths.signup, {
		email: emailOf(name),
		displayName: name,
		password,
		orgName,
	});
	assert.equal(response.status, 201);
	const { user, orgId } = SignedUp.parse(await json(response.clone()));
	return { client: clientFor(app, sessionCookieOf(response)), user, orgId };
};

const joinOrg = async (
	app: Hono,
	by: Client,
	orgId: OrgId,
	name: string,
	role: OrgRole,
): Promise<Person> => {
	const created = await by.post(paths.orgInvites(orgId), {
		email: emailOf(name),
		role,
	});
	assert.equal(created.status, 201);
	const { token } = CreatedOrgInvite.parse(await json(created));
	const response = await clientFor(app).post(paths.signupWithOrgInvite(token), {
		displayName: name,
		password,
	});
	assert.equal(response.status, 201);
	const { user } = SignedUpWithOrgInvite.parse(await json(response.clone()));
	return { client: clientFor(app, sessionCookieOf(response)), user };
};

const startDelivery = async (client: Client, path: string, title: string) => {
	const response = await client.post(path, { title });
	assert.equal(response.status, 201);
	return Delivery.parse(await json(response)).id;
};

// An existing account accepts a delivery invite and sits in that delivery.
const seat = async (owner: Client, deliveryId: DeliveryId, person: Person) => {
	const { token } = await invite(owner, deliveryId, person.user.email);
	const accepted = await person.client.post(paths.acceptInvite(token));
	assert.equal(accepted.status, 200);
};

const titlesIn = async (client: Client, orgId: OrgId) =>
	DeliveryList.parse(
		await json(await client.get(paths.orgDeliveries(orgId))),
	).deliveries.map(({ title }) => title);

const orgsOf = async (client: Client) =>
	OrgList.parse(await json(await client.get(paths.orgs))).orgs.map(
		({ id, role }) => ({ id, role }),
	);

const buildWorld = async (app: Hono) => {
	const platform = await setUpAdmin(app, {
		email: emailOf("Root"),
		displayName: "Root",
	});
	const owner = await startTeam(app, "Owen", "Acme");
	const otherOwner = await startTeam(app, "Quinn", "Globex");
	const admin = await joinOrg(app, owner.client, owner.orgId, "Ada", "admin");
	const member = await joinOrg(app, owner.client, owner.orgId, "Mia", "member");
	const victim = await joinOrg(app, owner.client, owner.orgId, "Vic", "member");
	const otherVictim = await joinOrg(
		app,
		otherOwner.client,
		otherOwner.orgId,
		"Val",
		"member",
	);
	const guest = await startTeam(app, "Gus", "Gus's team");
	const outsider = await startTeam(app, "Xia", "Xia's team");

	const inA = paths.orgDeliveries(owner.orgId);
	const seats = {
		platform: await startDelivery(owner.client, inA, "Root's visit"),
		owner: await startDelivery(owner.client, inA, "Owen's launch"),
		admin: await startDelivery(admin.client, inA, "Ada's audit"),
		member: await startDelivery(member.client, inA, "Mia's migration"),
		guest: await startDelivery(owner.client, inA, "Gus's review"),
		// The outsider reaches for a delivery of org A they do not sit in.
		outsider: undefined,
	};
	await seat(owner.client, seats.guest, guest);
	await seat(owner.client, seats.platform, platform);
	const inB = await startDelivery(
		otherOwner.client,
		paths.orgDeliveries(otherOwner.orgId),
		"Globex plan",
	);

	const callers: Record<Standing, Client> = {
		platform: platform.client,
		owner: owner.client,
		admin: admin.client,
		member: member.client,
		guest: guest.client,
		outsider: outsider.client,
	};
	const target = (standing: Standing, scope: Scope): Target =>
		scope === "other"
			? { org: otherOwner.orgId, delivery: inB, victim: otherVictim.user.id }
			: {
					org: owner.orgId,
					delivery: seats[standing] ?? seats.owner,
					victim: victim.user.id,
				};
	return {
		platform,
		owner,
		otherOwner,
		admin,
		member,
		guest,
		callers,
		target,
	};
};

type Target = { org: OrgId; delivery: DeliveryId; victim: UserId };
type Act = (caller: Client, target: Target) => Promise<string>;

// "200", or "403 forbidden": the status, then the code of a refusal.
const outcome = async (response: Response) => {
	if (response.ok) {
		await response.body?.cancel();
		return String(response.status);
	}
	return `${response.status} ${ApiError.parse(await json(response)).error.code}`;
};

const listMyOrgs: Act = async (caller, { org }) => {
	const response = await caller.get(paths.orgs);
	if (!response.ok) return outcome(response);
	const listed = OrgList.parse(await json(response)).orgs;
	return `200 ${listed.find(({ id }) => id === org)?.role ?? "absent"}`;
};
const listOrgDeliveries: Act = (caller, { org }) =>
	caller.get(paths.orgDeliveries(org)).then(outcome);
const listOrgMembers: Act = (caller, { org }) =>
	caller.get(paths.orgMembers(org)).then(outcome);
const createOrgDelivery: Act = (caller, { org }) =>
	caller
		.post(paths.orgDeliveries(org), { title: fresh("Matrix") })
		.then(outcome);
const createDelivery: Act = (caller) =>
	caller.post(paths.deliveries, { title: fresh("Matrix") }).then(outcome);
const chooseWorkspaceInOrg: Act = (caller, { org }) =>
	caller
		.post(paths.orgDeliveries(org), {
			title: fresh("Workspace"),
			workspaceDir: tempDir(),
		})
		.then(outcome);
const chooseWorkspace: Act = (caller) =>
	caller
		.post(paths.deliveries, {
			title: fresh("Workspace"),
			workspaceDir: tempDir(),
		})
		.then(outcome);
const inviteToOrgAs =
	(role: OrgRole): Act =>
	(caller, { org }) =>
		caller
			.post(paths.orgInvites(org), { email: emailOf(fresh("invitee")), role })
			.then(outcome);
const setServerAgents =
	(granted: boolean): Act =>
	(caller, { org }) =>
		caller
			.post(paths.orgCapabilities(org), {
				capability: "server_agents",
				granted,
			})
			.then(outcome);
const listAccounts: Act = (caller) => caller.get(paths.users).then(outcome);
const resetPassword: Act = (caller, { victim }) =>
	caller.post(paths.passwordReset(victim)).then(outcome);
const revokeMachines: Act = (caller, { victim }) =>
	caller.post(paths.revokeMachinesOf(victim)).then(outcome);
const openDelivery: Act = (caller, { delivery }) =>
	caller.get(paths.events(delivery)).then(outcome);
const addServerAgent: Act = (caller, { delivery }) =>
	caller
		.post(paths.agents(delivery), {
			handle: fresh("bot"),
			displayName: "Bot",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		})
		.then(outcome);
const createOrg: Act = (caller) =>
	caller.post(paths.orgs, { name: fresh("Team") }).then(outcome);

type Cells = readonly [string, string, string, string, string, string];
type Row = readonly [string, Scope, Act, Cells];

const ok = "200";
const made = "201";
const refused = "403 forbidden";
const hidden = "404 not_found";
const nowhere: Cells = [hidden, hidden, hidden, hidden, hidden, hidden];

// What each standing gets, written from the brief, never read from the
// policy table. Rows run in order on one server, so a row may count on what
// an earlier row left behind. Org A and org B hold no capability yet.
// biome-ignore format: the matrix reads as a table
const beforeGrant: readonly Row[] = [
	//                                        platform       owner          admin          member          guest          outsider
	["list my orgs", "own", listMyOrgs,       ["200 absent", "200 owner",   "200 admin",   "200 member",   "200 absent",  "200 absent"]],
	["list my orgs", "other", listMyOrgs,     ["200 absent", "200 absent",  "200 absent",  "200 absent",   "200 absent",  "200 absent"]],
	["list org deliveries", "own", listOrgDeliveries,      [hidden, ok,      ok,      ok,      hidden,  hidden]],
	["list org deliveries", "other", listOrgDeliveries,    nowhere],
	["list org members", "own", listOrgMembers,            [hidden, ok,      ok,      ok,      hidden,  hidden]],
	["list org members", "other", listOrgMembers,          nowhere],
	["create a delivery in the org", "own", createOrgDelivery,   [hidden, made, made, made, hidden, hidden]],
	["create a delivery in the org", "other", createOrgDelivery, nowhere],
	["create a delivery in my first org", "none", createDelivery, [made,   made,    made,    made,    made,    made]],
	["choose a workspace dir in the org", "own", chooseWorkspaceInOrg,   [hidden, refused, refused, refused, hidden, hidden]],
	["choose a workspace dir in the org", "other", chooseWorkspaceInOrg, nowhere],
	["choose a workspace dir in my first org", "none", chooseWorkspace,  [made,   refused, refused, refused, refused, refused]],
	["invite to the org as member", "own", inviteToOrgAs("member"),   [hidden, made,    made,    refused, hidden,  hidden]],
	["invite to the org as member", "other", inviteToOrgAs("member"), nowhere],
	["invite to the org as admin", "own", inviteToOrgAs("admin"),     [hidden, made,    made,    refused, hidden,  hidden]],
	["invite to the org as admin", "other", inviteToOrgAs("admin"),   nowhere],
	["invite to the org as owner", "own", inviteToOrgAs("owner"),     [hidden, made,    refused, refused, hidden,  hidden]],
	["invite to the org as owner", "other", inviteToOrgAs("owner"),   nowhere],
	["revoke server_agents", "own", setServerAgents(false),           [ok,     refused, refused, refused, hidden,  hidden]],
	["revoke server_agents", "other", setServerAgents(false),         [ok,     hidden,  hidden,  hidden,  hidden,  hidden]],
	["list all accounts", "none", listAccounts,                       [ok,     refused, refused, refused, refused, refused]],
	["reset a password", "own", resetPassword,                        [ok,     refused, refused, refused, refused, refused]],
	["reset a password", "other", resetPassword,                      [ok,     refused, refused, refused, refused, refused]],
	["revoke someone's machines", "own", revokeMachines,              [ok,     refused, refused, refused, refused, refused]],
	["revoke someone's machines", "other", revokeMachines,            [ok,     refused, refused, refused, refused, refused]],
	["open a delivery", "own", openDelivery,                          [ok,     ok,      ok,      ok,      ok,      hidden]],
	["open a delivery", "other", openDelivery,                        nowhere],
	["add a server agent, org without server_agents", "own", addServerAgent,   [made, refused, refused, refused, refused, hidden]],
	["add a server agent, org without server_agents", "other", addServerAgent, nowhere],
];

// After the platform admin grants server_agents to org A and org B.
// biome-ignore format: the matrix reads as a table
const afterGrant: readonly Row[] = [
	//                                        platform owner    admin    member   guest    outsider
	["grant server_agents", "own", setServerAgents(true),     [ok,     refused, refused, refused, hidden,  hidden]],
	["grant server_agents", "other", setServerAgents(true),   [ok,     hidden,  hidden,  hidden,  hidden,  hidden]],
	["add a server agent, org with server_agents", "own", addServerAgent,   [made, made, made, refused, refused, hidden]],
	["add a server agent, org with server_agents", "other", addServerAgent, nowhere],
	["create an org, sign-up open", "none", createOrg,        [made,   made,    made,    made,    made,    made]],
];

// The same accounts on a server that takes no sign-ups.
// biome-ignore format: the matrix reads as a table
const signupClosedRows: readonly Row[] = [
	//                                        platform owner    admin    member   guest    outsider
	["create an org, sign-up closed", "none", createOrg,      [made,   refused, refused, refused, refused, refused]],
];

// Every cell that differs, as "row [scope] as standing: expected X, got Y".
const differences = async (
	rows: readonly Row[],
	callers: Record<Standing, Client>,
	target: (standing: Standing, scope: Scope) => Target,
) => {
	const found: string[] = [];
	for (const [action, scope, act, cells] of rows) {
		for (const [index, standing] of standings.entries()) {
			const expected = cells[index];
			const actual = await act(callers[standing], target(standing, scope));
			if (actual !== expected) {
				found.push(
					`${action} [${scope}] as ${standing}: expected ${expected}, got ${actual}`,
				);
			}
		}
	}
	return found;
};

const signupBody = (name: string) => ({
	email: emailOf(name),
	displayName: name,
	password,
	orgName: `${name}'s team`,
});

test("each standing gets what the brief says at every org and platform action", async (t: TestContext) => {
	const pupa = await startPupa({ mode: signupOpen });
	t.after(() => pupa.close());
	const world = await buildWorld(pupa.app);
	const { owner, admin, member, platform } = world;

	// A new org holds no capability until the platform admin grants one.
	assert.deepEqual(
		OrgList.parse(await json(await owner.client.get(paths.orgs))).orgs.map(
			({ id, capabilities }) => ({ id, capabilities }),
		),
		[{ id: owner.orgId, capabilities: [] }],
	);

	// readEveryOrgDelivery is off: an org's list holds only the deliveries
	// the caller sits in, even for its owner, its admin and the platform
	// admin in the org it owns.
	assert.deepEqual((await titlesIn(owner.client, owner.orgId)).sort(), [
		"Gus's review",
		"Owen's launch",
		"Root's visit",
	]);
	assert.deepEqual(await titlesIn(admin.client, owner.orgId), ["Ada's audit"]);
	assert.deepEqual(await titlesIn(member.client, owner.orgId), [
		"Mia's migration",
	]);
	const zed = await joinOrg(
		pupa.app,
		platform.client,
		defaultOrgId,
		"Zed",
		"member",
	);
	await startDelivery(zed.client, paths.deliveries, "Zed's plan");
	await startDelivery(platform.client, paths.deliveries, "Root's plan");
	assert.deepEqual(await titlesIn(platform.client, defaultOrgId), [
		"Root's plan",
	]);

	// A new account made through a delivery invite joins the delivery's org
	// as a member. The existing account that accepted one (the guest) stays
	// outside it, which the matrix's guest column shows.
	const { token } = await invite(
		owner.client,
		world.target("owner", "own").delivery,
		emailOf("Nell"),
	);
	const nell = await signUp(pupa.app, token, "Nell");
	assert.deepEqual(await orgsOf(nell.client), [
		{ id: owner.orgId, role: "member" },
	]);
	assert.deepEqual(await titlesIn(nell.client, owner.orgId), ["Owen's launch"]);

	const found = await differences(beforeGrant, world.callers, world.target);
	for (const orgId of [owner.orgId, world.otherOwner.orgId]) {
		const granted = await platform.client.post(paths.orgCapabilities(orgId), {
			capability: "server_agents",
			granted: true,
		});
		assert.equal(granted.status, 200);
	}
	found.push(...(await differences(afterGrant, world.callers, world.target)));
	assert.equal(
		await outcome(
			await clientFor(pupa.app).post(paths.signup, signupBody("Opal")),
		),
		made,
	);

	const closed = await startPupa({
		mode: signupClosed,
		databaseUrl: pupa.databaseUrl,
	});
	t.after(() => closed.close());
	const onClosed = Object.fromEntries(
		standings.map((standing) => [
			standing,
			clientFor(closed.app, world.callers[standing].cookie),
		]),
	) as Record<Standing, Client>;
	found.push(...(await differences(signupClosedRows, onClosed, world.target)));
	assert.equal(
		await outcome(
			await clientFor(closed.app).post(paths.signup, signupBody("Cole")),
		),
		refused,
	);

	assert.deepEqual(
		found,
		[],
		`${found.length} cells differ from the brief:\n${found.join("\n")}`,
	);
});

test("with delivery invites admitting no guests, an existing account outside the org cannot join a delivery", async (t) => {
	const pupa = await startPupa({
		mode: signupOpen,
		deliveryInvitesAdmitGuests: false,
	});
	t.after(() => pupa.close());
	await setUpAdmin(pupa.app, { email: emailOf("Root") });
	const owner = await startTeam(pupa.app, "Owen", "Acme");
	const delivery = await startDelivery(
		owner.client,
		paths.orgDeliveries(owner.orgId),
		"Owen's launch",
	);
	const inviteTo = (email: string) =>
		owner.client.post(paths.invites(delivery), { email });

	// A member of the org and a new address may still be invited.
	const member = await joinOrg(
		pupa.app,
		owner.client,
		owner.orgId,
		"Mia",
		"member",
	);
	assert.equal(await outcome(await inviteTo(member.user.email)), made);
	assert.equal(await outcome(await inviteTo(emailOf("Nell"))), made);

	// An account that exists outside the org is refused when invited.
	const outsider = await startTeam(pupa.app, "Xia", "Xia's team");
	assert.equal(await outcome(await inviteTo(outsider.user.email)), refused);

	// So is one made after its invite, when it accepts.
	const { token } = await invite(owner.client, delivery, emailOf("Dan"));
	const dan = await startTeam(pupa.app, "Dan", "Dan's team");
	assert.equal(
		await outcome(await dan.client.post(paths.acceptInvite(token))),
		refused,
	);
	assert.deepEqual(
		DeliveryList.parse(await json(await dan.client.get(paths.deliveries)))
			.deliveries,
		[],
	);
});
