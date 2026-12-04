import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { Email, type User } from "@pupa/contract/web-api.ts";
import { inviteStep, type OpenInvite } from "./invite-step.ts";

const invite = (overrides: Partial<OpenInvite> = {}): OpenInvite => ({
	state: "open",
	email: Email.parse("ben@example.com"),
	deliveryTitle: "Ship the beta",
	inviterName: "Ana Lima",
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
	const open = invite();
	assert.deepEqual(
		inviteStep(open, { state: "anonymous", mode: "shared", orgSignup: false }),
		{
			kind: "sign-up",
			invite: open,
		},
	);
});

test("asks someone whose account exists to sign in", () => {
	const open = invite({ hasAccount: true });
	assert.deepEqual(
		inviteStep(open, { state: "anonymous", mode: "shared", orgSignup: false }),
		{
			kind: "sign-in",
			invite: open,
		},
	);
});

test("offers to join when the invitee is signed in", () => {
	const ben = userWith("Ben@Example.com");
	const open = invite({ hasAccount: true });
	assert.deepEqual(
		inviteStep(open, {
			state: "signed-in",
			user: ben,
			mode: "shared",
			orgSignup: false,
		}),
		{
			kind: "join",
			invite: open,
			user: ben,
		},
	);
});

test("names the mismatch when another account is signed in", () => {
	const ana = userWith("ana@example.com");
	const open = invite();
	assert.deepEqual(
		inviteStep(open, {
			state: "signed-in",
			user: ana,
			mode: "shared",
			orgSignup: false,
		}),
		{
			kind: "wrong-account",
			invite: open,
			user: ana,
		},
	);
});

test("says an expired or used invite is closed whoever opens it", () => {
	const ben = userWith("ben@example.com");
	assert.deepEqual(
		inviteStep(
			{ state: "expired" },
			{ state: "anonymous", mode: "shared", orgSignup: false },
		),
		{
			kind: "closed",
			reason: "expired",
		},
	);
	assert.deepEqual(
		inviteStep(
			{ state: "accepted" },
			{ state: "signed-in", user: ben, mode: "shared", orgSignup: false },
		),
		{ kind: "closed", reason: "accepted" },
	);
});
