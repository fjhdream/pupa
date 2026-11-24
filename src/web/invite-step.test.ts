import assert from "node:assert/strict";
import { test } from "node:test";
import { Email, type InviteView, type User } from "../shared/api.ts";
import { newId } from "../shared/ids.ts";
import { inviteStep } from "./invite-step.ts";

const invite = (overrides: Partial<InviteView> = {}): InviteView => ({
	email: Email.parse("ben@example.com"),
	deliveryTitle: "Ship the beta",
	inviterName: "Ana Lima",
	state: "open",
	hasAccount: false,
	...overrides,
});

const userWith = (email: string): User => ({
	id: newId.user(),
	email: Email.parse(email),
	displayName: "Someone",
	isAdmin: false,
});

test("asks a stranger to create the account the invite names", () => {
	assert.deepEqual(inviteStep(invite(), { state: "anonymous" }), {
		kind: "sign-up",
	});
});

test("asks someone whose account exists to sign in", () => {
	assert.deepEqual(
		inviteStep(invite({ hasAccount: true }), { state: "anonymous" }),
		{ kind: "sign-in" },
	);
});

test("offers to join when the invitee is signed in", () => {
	const ben = userWith("Ben@Example.com");
	assert.deepEqual(
		inviteStep(invite({ hasAccount: true }), {
			state: "signed-in",
			user: ben,
		}),
		{ kind: "join", user: ben },
	);
});

test("names the mismatch when another account is signed in", () => {
	const ana = userWith("ana@example.com");
	assert.deepEqual(inviteStep(invite(), { state: "signed-in", user: ana }), {
		kind: "wrong-account",
		user: ana,
	});
});

test("says an expired or used invite is closed whoever opens it", () => {
	const ben = userWith("ben@example.com");
	assert.deepEqual(
		inviteStep(invite({ state: "expired" }), { state: "anonymous" }),
		{ kind: "closed", reason: "expired" },
	);
	assert.deepEqual(
		inviteStep(invite({ state: "accepted", hasAccount: true }), {
			state: "signed-in",
			user: ben,
		}),
		{ kind: "closed", reason: "accepted" },
	);
});
