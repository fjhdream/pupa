import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type OrgId } from "@pupa/contract/ids.ts";
import { may } from "@pupa/contract/orgs.ts";
import {
	type Delivery,
	Email,
	type Org,
	type User,
} from "@pupa/contract/web-api.ts";
import {
	callerIn,
	currentOrg,
	type DeliveryList,
	type Directory,
	guestDeliveries,
	landingOrg,
	orgOf,
	orgPage,
} from "./org-page.ts";

const org = (name: string, overrides: Partial<Org> = {}): Org => ({
	id: newId.org(),
	name,
	role: "member",
	capabilities: [],
	...overrides,
});

const delivery = (title: string, orgId: OrgId | undefined): Delivery => ({
	id: newId.delivery(),
	title,
	brief: "",
	workspaceDir: null,
	ownerId: newId.member(),
	createdAt: "2026-12-05T10:00:00.000Z",
	orgId,
});

const design = org("设计组");
const research = org("研究组");
const outside = newId.org();
const designRoom = delivery("改版首页", design.id);
const researchRoom = delivery("访谈整理", research.id);
const guestRoom = delivery("合作方的交付", outside);
const directory: Directory = {
	orgs: [design, research],
	rooms: [designRoom, researchRoom, guestRoom],
};

const me = (isAdmin: boolean): User => ({
	id: newId.user(),
	email: Email.parse("ana@example.com"),
	displayName: "Ana Lima",
	isAdmin,
});

test("/ lands on the org used last while the person is still in it", () => {
	assert.equal(landingOrg(directory.orgs, research.id), research);
	assert.equal(currentOrg({ kind: "home" }, directory, research.id), research);
});

test("/ lands on the first org when the last one is unknown or left", () => {
	assert.equal(landingOrg(directory.orgs, null), design);
	assert.equal(landingOrg(directory.orgs, outside), design);
	assert.equal(landingOrg(directory.orgs, "not an org id"), design);
	assert.equal(landingOrg([], research.id), null);
});

test("an org page and a delivery in one of the person's orgs show that org", () => {
	assert.equal(
		currentOrg({ kind: "org", id: research.id }, directory, design.id),
		research,
	);
	assert.equal(
		currentOrg({ kind: "delivery", id: researchRoom.id }, directory, design.id),
		research,
	);
});

test("a guest delivery or another org's page keeps the sidebar on the landing org", () => {
	assert.equal(
		currentOrg({ kind: "delivery", id: guestRoom.id }, directory, research.id),
		research,
	);
	assert.equal(
		currentOrg({ kind: "org", id: outside }, directory, research.id),
		research,
	);
	assert.equal(
		currentOrg(
			{ kind: "delivery", id: newId.delivery() },
			directory,
			research.id,
		),
		research,
	);
});

test("deliveries in orgs the person is not in are listed apart", () => {
	assert.deepEqual(guestDeliveries(directory), [guestRoom]);
	const designList: DeliveryList = { kind: "ready", deliveries: [designRoom] };
	assert.deepEqual(orgPage(directory, design, designList), {
		...directory,
		current: design,
		deliveries: designList,
		elsewhere: [guestRoom],
	});
});

test("a delivery without an org counts as another org's", () => {
	const unnamed = delivery("旧服务的交付", undefined);
	assert.deepEqual(
		guestDeliveries({ orgs: [design], rooms: [designRoom, unnamed] }),
		[unnamed],
	);
});

test("someone in no org sees every delivery they sit in as one list", () => {
	const guest: Directory = { orgs: [], rooms: [guestRoom] };
	assert.deepEqual(orgPage(guest, null, { kind: "loading" }), {
		...guest,
		current: null,
		deliveries: { kind: "ready", deliveries: [guestRoom] },
		elsewhere: [],
	});
});

test("in a guest delivery only the platform admin runs server agents", () => {
	const granted = org("服务器组", {
		role: "owner",
		capabilities: ["server_agents"],
	});
	const orgs = [granted];
	const own = delivery("自己的交付", granted.id);
	assert.equal(
		may("runServerAgents", callerIn(me(false), orgOf(orgs, own), false)),
		true,
	);
	assert.equal(
		may("runServerAgents", callerIn(me(false), orgOf(orgs, guestRoom), false)),
		false,
	);
	assert.equal(
		may("runServerAgents", callerIn(me(true), orgOf(orgs, guestRoom), false)),
		true,
	);
});
