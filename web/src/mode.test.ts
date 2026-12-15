import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { Email, type Session, type User } from "@pupa/contract/web-api.ts";
import { offersByMode, offersForSession } from "./mode.ts";

const sampleUser = (): User => ({
	id: newId.user(),
	email: Email.parse("alice@example.com"),
	displayName: "Alice",
	isAdmin: true,
});

const signedInSession = (
	overrides: Partial<Extract<Session, { state: "signed-in" }>>,
): Extract<Session, { state: "signed-in" }> => ({
	state: "signed-in",
	user: sampleUser(),
	mode: "local",
	orgSignup: false,
	...overrides,
});

test("offersForSession keeps shared mode offers unchanged", () => {
	assert.deepEqual(
		offersForSession(signedInSession({ mode: "shared" })),
		offersByMode.shared,
	);
	assert.deepEqual(
		offersForSession(
			signedInSession({ mode: "shared", remoteMachines: false }),
		),
		offersByMode.shared,
	);
	assert.deepEqual(
		offersForSession(signedInSession({ mode: "shared", remoteMachines: true })),
		offersByMode.shared,
	);
});

test("offersForSession keeps plain local mode offers without otherComputers", () => {
	const withoutFlag = offersForSession(signedInSession({ mode: "local" }));
	assert.deepEqual(withoutFlag, offersByMode.local);
	assert.equal(withoutFlag.otherComputers, false);

	const withFalse = offersForSession(
		signedInSession({ mode: "local", remoteMachines: false }),
	);
	assert.deepEqual(withFalse, offersByMode.local);
	assert.equal(withFalse.otherComputers, false);
});

test("offersForSession unlocks otherComputers for local mode when remoteMachines is true", () => {
	const offers = offersForSession(
		signedInSession({ mode: "local", remoteMachines: true }),
	);
	assert.deepEqual(offers, {
		accounts: false,
		otherPeople: false,
		serverAgents: false,
		otherComputers: true,
		orgs: false,
	});
	// Must not mutate shared offersByMode.local constant.
	assert.equal(offersByMode.local.otherComputers, false);
});
