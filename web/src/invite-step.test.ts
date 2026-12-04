import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import {
	Email,
	type InviteView,
	type OrgInviteView,
	type Session,
	type User,
} from "@pupa/contract/web-api.ts";
import { inviteStep } from "./invite-step.ts";

type OpenInvite = Extract<InviteView, { state: "open" }>;

const invite = (overrides: Partial<OpenInvite> = {}): OpenInvite => ({
	state: "open",
	email: Email.parse("ben@example.com"),
	deliveryTitle: "Ship the beta",
	inviterName: "Ana Lima",
	hasAccount: false,
	...overrides,
});

const anonymous: Session = {
	state: "anonymous",
	mode: "shared",
	orgSignup: false,
};

const signedIn = (user: User): Session => ({
	state: "signed-in",
	user,
	mode: "shared",
	orgSignup: false,
});

const userWith = (email: string): User => ({
	id: newId.user(),
	email: Email.parse(email),
	displayName: "Someone",
	isAdmin: false,
});

test("asks a stranger to create the account the invite names", () => {
	const open = invite();
	assert.deepEqual(inviteStep(open, anonymous), {
		kind: "sign-up",
		invite: open,
	});
});

test("asks someone whose account exists to sign in", () => {
	const open = invite({ hasAccount: true });
	assert.deepEqual(inviteStep(open, anonymous), {
		kind: "sign-in",
		invite: open,
	});
});

test("offers to join when the invitee is signed in", () => {
	const ben = userWith("Ben@Example.com");
	const open = invite({ hasAccount: true });
	assert.deepEqual(inviteStep(open, signedIn(ben)), {
		kind: "join",
		invite: open,
		user: ben,
	});
});

test("names the mismatch when another account is signed in", () => {
	const ana = userWith("ana@example.com");
	const open = invite();
	assert.deepEqual(inviteStep(open, signedIn(ana)), {
		kind: "wrong-account",
		invite: open,
		user: ana,
	});
});

test("an org invite takes the same steps as a delivery invite", () => {
	const org: OrgInviteView = {
		state: "open",
		email: Email.parse("ben@example.com"),
		orgName: "设计组",
		inviterName: "Ana Lima",
		role: "admin",
		hasAccount: false,
	};
	const ben = userWith("ben@example.com");
	assert.deepEqual(inviteStep(org, anonymous), {
		kind: "sign-up",
		invite: org,
	});
	assert.deepEqual(inviteStep(org, signedIn(ben)), {
		kind: "join",
		invite: org,
		user: ben,
	});
});

test("says an expired or used invite is closed whoever opens it", () => {
	const ben = userWith("ben@example.com");
	assert.deepEqual(inviteStep({ state: "expired" }, anonymous), {
		kind: "closed",
		reason: "expired",
	});
	assert.deepEqual(inviteStep({ state: "accepted" }, signedIn(ben)), {
		kind: "closed",
		reason: "accepted",
	});
});
