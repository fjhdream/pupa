import assert from "node:assert/strict";
import { test } from "node:test";
import { type Caller, may } from "./orgs.ts";

const outsider: Caller = {
	role: null,
	capabilities: [],
	selfServe: false,
};

test("an org owner or admin runs server agents only while the org holds the capability", () => {
	const owner: Caller = { ...outsider, role: "owner" };
	assert.equal(may("runServerAgents", owner), false);
	assert.equal(
		may("runServerAgents", { ...owner, capabilities: ["server_agents"] }),
		true,
	);
	assert.equal(
		may("runServerAgents", {
			...owner,
			role: "admin",
			capabilities: ["server_agents"],
		}),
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
	assert.equal(
		may("runServerAgents", { ...outsider, capabilities: ["server_agents"] }),
		false,
	);
});

test("an org owner or admin may run sandbox agents without the server-agent capability", () => {
	assert.equal(may("runSandboxAgents", { ...outsider, role: "owner" }), true);
	assert.equal(may("runSandboxAgents", { ...outsider, role: "admin" }), true);
	assert.equal(
		may("runSandboxAgents", {
			...outsider,
			role: "member",
			capabilities: ["server_agents"],
		}),
		false,
	);
	assert.equal(may("runSandboxAgents", outsider), false);
});

test("anyone may create an org only while the server takes sign-ups", () => {
	assert.equal(may("createOrg", outsider), false);
	assert.equal(may("createOrg", { ...outsider, selfServe: true }), true);
});

test("an org admin may invite people but not owners", () => {
	const admin: Caller = { ...outsider, role: "admin" };
	assert.equal(may("inviteMemberOrAdmin", admin), true);
	assert.equal(may("inviteOrgOwner", admin), false);
	assert.equal(may("inviteOrgOwner", { ...admin, role: "owner" }), true);
});
