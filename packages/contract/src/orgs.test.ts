import assert from "node:assert/strict";
import { test } from "node:test";
import { type Caller, may } from "./orgs.ts";

const outsider: Caller = {
	platform: false,
	role: null,
	capabilities: [],
	selfServe: false,
};

test("an org role runs server agents only while the org holds them, and the platform admin always may", () => {
	const owner: Caller = { ...outsider, role: "owner" };
	assert.equal(may("runServerAgents", owner), false);
	assert.equal(
		may("runServerAgents", { ...owner, capabilities: ["server_agents"] }),
		true,
	);
	assert.equal(
		may("runServerAgents", {
			...owner,
			role: "member",
			capabilities: ["server_agents"],
		}),
		false,
	);
	assert.equal(may("runServerAgents", { ...outsider, platform: true }), true);
});

test("anyone may create an org only while the server takes sign-ups", () => {
	assert.equal(may("createOrg", outsider), false);
	assert.equal(may("createOrg", { ...outsider, selfServe: true }), true);
	assert.equal(may("createOrg", { ...outsider, platform: true }), true);
});

test("an org admin may invite people but not owners", () => {
	const admin: Caller = { ...outsider, role: "admin" };
	assert.equal(may("inviteMemberOrAdmin", admin), true);
	assert.equal(may("inviteOrgOwner", admin), false);
	assert.equal(may("inviteOrgOwner", { ...admin, role: "owner" }), true);
});
