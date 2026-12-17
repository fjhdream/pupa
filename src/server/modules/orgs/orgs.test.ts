import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { newId, type OrgId } from "../../../../packages/contract/src/ids.ts";
import type { OrgRole } from "../../../../packages/contract/src/orgs.ts";
import {
	CreatedOrgInvite,
	Delivery,
	DeliveryList,
	Email,
	Org,
	OrgCapabilities,
	OrgInviteView,
	OrgList,
	OrgMemberList,
	paths,
	Session,
	SignedIn,
	SignedUp,
	SignedUpWithOrgInvite,
} from "../../../../packages/contract/src/web-api.ts";
import { defaultOrgId } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import {
	type Client,
	clientFor,
	createDelivery,
	expectError,
	invite,
	inviteToJoin,
	json,
	password,
	sessionCookieOf,
	setUpAdmin,
	signUp,
	startPupa,
	type TestMode,
} from "../../testing.ts";
import { createPasswords } from "../accounts/auth.ts";

const signupOpen: TestMode = {
	host: "127.0.0.1",
	publicUrl: undefined,
	orgSignup: true,
};

const signupClosed: TestMode = {
	host: "127.0.0.1",
	publicUrl: undefined,
	orgSignup: false,
};

type Pupa = Awaited<ReturnType<typeof startPupa>>;

const openServer = async (t: TestContext) => {
	const pupa = await startPupa({ mode: signupOpen });
	t.after(() => pupa.close());
	const admin = await setUpAdmin(pupa.app, { email: "root@example.com" });
	return { pupa, admin };
};

const emailOf = (name: string) => `${name.toLowerCase()}@example.com`;

const signUpTeam = async (pupa: Pupa, name: string, orgName: string) => {
	const response = await clientFor(pupa.app).post(paths.signup, {
		email: emailOf(name),
		displayName: name,
		password,
		orgName,
	});
	assert.equal(response.status, 201);
	const { orgId } = SignedUp.parse(await json(response.clone()));
	return { client: clientFor(pupa.app, sessionCookieOf(response)), orgId };
};

const inviteToOrg = async (
	client: Client,
	orgId: OrgId,
	email: string,
	role: OrgRole = "member",
) => {
	const response = await client.post(paths.orgInvites(orgId), { email, role });
	assert.equal(response.status, 201);
	return CreatedOrgInvite.parse(await json(response));
};

const joinByLink = async (
	pupa: Pupa,
	owner: Client,
	orgId: OrgId,
	name: string,
	role: OrgRole = "member",
) => {
	const { token } = await inviteToOrg(owner, orgId, emailOf(name), role);
	const response = await clientFor(pupa.app).post(
		paths.signupWithOrgInvite(token),
		{ displayName: name, password },
	);
	assert.equal(response.status, 201);
	return clientFor(pupa.app, sessionCookieOf(response));
};

const orgsOf = async (client: Client) =>
	OrgList.parse(await json(await client.get(paths.orgs))).orgs.map(
		({ id, role }) => ({ id, role }),
	);

const titlesAt = async (client: Client, path: string) =>
	DeliveryList.parse(await json(await client.get(path))).deliveries.map(
		(delivery) => delivery.title,
	);

const start = async (client: Client, path: string, title: string) => {
	const response = await client.post(path, { title });
	assert.equal(response.status, 201);
	return Delivery.parse(await json(response));
};

test("with sign-up open, a team signs up, brings a colleague in by link, and neither team sees the other's deliveries", async (t) => {
	const { pupa } = await openServer(t);
	const anonymous = clientFor(pupa.app);
	const acme = await signUpTeam(pupa, "Ana", "Acme");

	const labs = await acme.client.post(paths.orgs, { name: "Acme Labs" });
	assert.equal(labs.status, 201);
	const { id: labsId, ...created } = Org.parse(await json(labs));
	assert.deepEqual(created, {
		name: "Acme Labs",
		role: "owner",
		capabilities: [],
	});
	assert.deepEqual(await orgsOf(acme.client), [
		{ id: acme.orgId, role: "owner" },
		{ id: labsId, role: "owner" },
	]);

	const { token } = await inviteToOrg(acme.client, acme.orgId, emailOf("Cy"));
	assert.deepEqual(
		OrgInviteView.parse(
			await json(await anonymous.get(paths.orgInvite(token))),
		),
		{
			state: "open",
			email: emailOf("Cy"),
			orgName: "Acme",
			inviterName: "Ana",
			role: "member",
			hasAccount: false,
		},
	);
	const joined = await anonymous.post(paths.signupWithOrgInvite(token), {
		displayName: "Cy",
		password,
	});
	assert.equal(joined.status, 201);
	assert.equal(
		SignedUpWithOrgInvite.parse(await json(joined.clone())).orgId,
		acme.orgId,
	);
	const cy = clientFor(pupa.app, sessionCookieOf(joined));
	assert.deepEqual(
		OrgInviteView.parse(
			await json(await anonymous.get(paths.orgInvite(token))),
		),
		{ state: "accepted" },
	);
	await expectError(
		await anonymous.post(paths.signupWithOrgInvite(token), {
			displayName: "Cy again",
			password,
		}),
		410,
		"invite_not_usable",
	);
	await expectError(
		await acme.client.post(paths.orgInvites(acme.orgId), {
			email: emailOf("Cy"),
			role: "member",
		}),
		409,
		"invite_not_usable",
	);
	assert.deepEqual(await orgsOf(cy), [{ id: acme.orgId, role: "member" }]);
	assert.deepEqual(
		OrgMemberList.parse(
			await json(await acme.client.get(paths.orgMembers(acme.orgId))),
		).members.map(({ displayName, role }) => ({ displayName, role })),
		[
			{ displayName: "Ana", role: "owner" },
			{ displayName: "Cy", role: "member" },
		],
	);

	const launch = await start(
		cy,
		paths.orgDeliveries(acme.orgId),
		"Acme launch",
	);
	assert.equal(launch.orgId, acme.orgId);
	const globex = await signUpTeam(pupa, "Bea", "Globex");
	const plan = await start(globex.client, paths.deliveries, "Globex plan");
	assert.equal(plan.orgId, globex.orgId);

	assert.deepEqual(await titlesAt(cy, paths.orgDeliveries(acme.orgId)), [
		"Acme launch",
	]);
	assert.deepEqual(await titlesAt(cy, paths.deliveries), ["Acme launch"]);
	assert.deepEqual(await titlesAt(globex.client, paths.deliveries), [
		"Globex plan",
	]);
	assert.deepEqual(
		await titlesAt(globex.client, paths.orgDeliveries(globex.orgId)),
		["Globex plan"],
	);
	await expectError(
		await globex.client.get(paths.orgDeliveries(acme.orgId)),
		404,
		"not_found",
	);
	await expectError(
		await cy.get(paths.orgDeliveries(globex.orgId)),
		404,
		"not_found",
	);

	const events = new Set(pupa.logged.map((entry) => entry.event));
	for (const event of [
		"user.signed_up",
		"org.created",
		"org.invite.created",
		"org.joined",
	]) {
		assert.ok(events.has(event), `the log has ${event}`);
	}
	assert.ok(!JSON.stringify(pupa.logged).includes(token));
});

test("a new account made by a delivery invite joins the delivery's team and can start a delivery there", async (t) => {
	const { pupa } = await openServer(t);
	const acme = await signUpTeam(pupa, "Ana", "Acme");
	const delivery = await start(
		acme.client,
		paths.orgDeliveries(acme.orgId),
		"Acme launch",
	);
	const { token } = await invite(acme.client, delivery.id, emailOf("Dan"));
	const dan = await signUp(pupa.app, token, "Dan");

	assert.deepEqual(await orgsOf(dan.client), [
		{ id: acme.orgId, role: "member" },
	]);
	assert.equal(
		(await start(dan.client, paths.orgDeliveries(acme.orgId), "Dan's")).orgId,
		acme.orgId,
	);
	assert.equal(
		(await start(dan.client, paths.deliveries, "Dan's next")).orgId,
		acme.orgId,
	);
});

test("an existing account that accepts a delivery invite from another team stays a guest of that team", async (t) => {
	const { pupa } = await openServer(t);
	const acme = await signUpTeam(pupa, "Ana", "Acme");
	const globex = await signUpTeam(pupa, "Bea", "Globex");
	const delivery = await start(
		acme.client,
		paths.orgDeliveries(acme.orgId),
		"Acme launch",
	);
	const { token } = await invite(acme.client, delivery.id, emailOf("Bea"));

	assert.equal(
		(await globex.client.post(paths.acceptInvite(token))).status,
		200,
	);
	assert.deepEqual(await orgsOf(globex.client), [
		{ id: globex.orgId, role: "owner" },
	]);
	assert.deepEqual(
		DeliveryList.parse(
			await json(await globex.client.get(paths.deliveries)),
		).deliveries.map(({ title, orgId }) => ({ title, orgId })),
		[{ title: "Acme launch", orgId: acme.orgId }],
	);
	await expectError(
		await globex.client.post(paths.orgDeliveries(acme.orgId), {
			title: "Sneaking in",
		}),
		404,
		"not_found",
	);
	assert.equal(
		(await start(globex.client, paths.deliveries, "Globex plan")).orgId,
		globex.orgId,
	);
});

test("a delivery started without naming a team lands in the person's first team, and someone in no team is refused", async (t) => {
	const { pupa } = await openServer(t);
	const globex = await signUpTeam(pupa, "Bea", "Globex");
	const acme = await signUpTeam(pupa, "Ana", "Acme");
	const { token } = await inviteToOrg(acme.client, acme.orgId, emailOf("Bea"));
	assert.deepEqual(
		await json(await globex.client.post(paths.acceptOrgInvite(token))),
		{ orgId: acme.orgId },
	);
	assert.deepEqual(await orgsOf(globex.client), [
		{ id: globex.orgId, role: "owner" },
		{ id: acme.orgId, role: "member" },
	]);
	assert.equal(
		(await start(globex.client, paths.deliveries, "Where does it go")).orgId,
		globex.orgId,
	);

	const store = await openPostgresStore(pupa.databaseUrl);
	t.after(() => store.close());
	const loner = {
		id: newId.user(),
		email: Email.parse(emailOf("Lo")),
		displayName: "Lo",
		isAdmin: false,
	};
	const passwords = createPasswords({ concurrency: 1, queue: 1 });
	await store.insertUser(
		{ user: loner, passwordHash: await passwords.hash(password) },
		new Date().toISOString(),
	);
	const signedIn = await clientFor(pupa.app).post(paths.login, {
		email: loner.email,
		password,
	});
	assert.equal(SignedIn.parse(await json(signedIn.clone())).user.id, loner.id);
	await expectError(
		await clientFor(pupa.app, sessionCookieOf(signedIn)).post(
			paths.deliveries,
			{ title: "Nowhere" },
		),
		403,
		"forbidden",
	);
});

test("an org route answers someone outside the team as if it did not exist, and refuses a role that falls short with 403", async (t) => {
	const { pupa, admin } = await openServer(t);
	const acme = await signUpTeam(pupa, "Ana", "Acme");
	const globex = await signUpTeam(pupa, "Bea", "Globex");
	const cy = await joinByLink(pupa, acme.client, acme.orgId, "Cy");
	const ed = await joinByLink(pupa, acme.client, acme.orgId, "Ed", "admin");
	const toZed = (role: OrgRole) => ({ email: emailOf("Zed"), role });

	for (const path of [
		paths.orgMembers(acme.orgId),
		paths.orgDeliveries(acme.orgId),
		paths.orgMembers(newId.org()),
		"/api/orgs/not-an-org/members",
	]) {
		await expectError(await globex.client.get(path), 404, "not_found");
	}
	await expectError(
		await globex.client.post(paths.orgInvites(acme.orgId), toZed("member")),
		404,
		"not_found",
	);
	await expectError(
		await cy.post(paths.orgInvites(acme.orgId), toZed("member")),
		403,
		"forbidden",
	);
	await expectError(
		await ed.post(paths.orgInvites(acme.orgId), toZed("owner")),
		403,
		"forbidden",
	);
	await inviteToOrg(ed, acme.orgId, emailOf("Zed"), "admin");

	const grant = { capability: "server_agents", granted: true };
	assert.deepEqual(await orgsOf(admin.client), [
		{ id: defaultOrgId, role: "owner" },
	]);
	assert.deepEqual(
		OrgCapabilities.parse(
			await json(
				await admin.client.post(paths.orgCapabilities(acme.orgId), grant),
			),
		),
		{ capabilities: ["server_agents"] },
	);
	await expectError(
		await admin.client.get(paths.orgDeliveries(acme.orgId)),
		404,
		"not_found",
	);
	await expectError(
		await acme.client.post(paths.orgCapabilities(acme.orgId), grant),
		403,
		"forbidden",
	);
	await expectError(
		await globex.client.post(paths.orgCapabilities(acme.orgId), grant),
		404,
		"not_found",
	);
});

test("the session says whether the server takes sign-ups, and who may start a team follows it", async (t) => {
	const sessionOf = async (client: Client) =>
		Session.parse(await json(await client.get(paths.session)));
	const signup = (pupa: Pupa, email: string) =>
		clientFor(pupa.app).post(paths.signup, {
			email,
			displayName: "Ana",
			password,
			orgName: "Acme",
		});

	const closed = await startPupa({ mode: signupClosed });
	t.after(() => closed.close());
	const root = await setUpAdmin(closed.app);
	const delivery = await createDelivery(root.client);
	const bo = await inviteToJoin(closed.app, root.client, delivery.id, {
		email: emailOf("Bo"),
		displayName: "Bo",
	});
	assert.deepEqual(await sessionOf(clientFor(closed.app)), {
		state: "anonymous",
		orgSignup: false,
	});
	assert.deepEqual(await sessionOf(bo.client), {
		state: "signed-in",
		user: bo.user,
		orgSignup: false,
	});
	await expectError(await signup(closed, emailOf("New")), 403, "forbidden");
	await expectError(
		await bo.client.post(paths.orgs, { name: "Bo's" }),
		403,
		"forbidden",
	);
	assert.equal(
		(await root.client.post(paths.orgs, { name: "Root's" })).status,
		201,
	);

	const open = await startPupa();
	t.after(() => open.close());
	assert.deepEqual(await sessionOf(clientFor(open.app)), {
		state: "setup",
		needsCode: false,
		orgSignup: true,
	});
	const firstRes = await signup(open, emailOf("First"));
	assert.equal(firstRes.status, 201);
	const first = SignedUp.parse(await json(firstRes));
	const firstClient = clientFor(open.app, sessionCookieOf(firstRes));
	const { orgs } = OrgList.parse(await json(await firstClient.get(paths.orgs)));
	assert.deepEqual(
		orgs.map((org) => ({ id: org.id, name: org.name, role: org.role })),
		[{ id: first.orgId, name: "Acme", role: "owner" }],
	);
	assert.deepEqual(await sessionOf(clientFor(open.app)), {
		state: "anonymous",
		orgSignup: true,
	});
	assert.equal((await signup(open, emailOf("New"))).status, 201);
	await expectError(await signup(open, emailOf("New")), 409, "email_taken");
});
