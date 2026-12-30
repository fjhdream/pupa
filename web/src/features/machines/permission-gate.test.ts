import assert from "node:assert/strict";
import { test } from "node:test";
import { runnerOrder } from "@pupa/contract/events.ts";
import {
	claudeProblems,
	initialDrafts,
	type PermissionDrafts,
	permissionGate,
	riskSummary,
} from "./permission-gate.ts";

const widened: PermissionDrafts = {
	...initialDrafts,
	"claude-code": {
		...initialDrafts["claude-code"],
		allowRead: "/opt/datasets",
		allowDomain: "*.example.com",
	},
	codex: { ...initialDrafts.codex, sandbox: "danger-full-access" },
};

test("the gate always belongs to the chosen program and starts without a risk", () => {
	for (const runner of runnerOrder) {
		const gate = permissionGate(runner, initialDrafts);
		assert.equal(gate.runner, runner);
		assert.equal(gate.highRisk, false);
		assert.notEqual(gate.permissions, null);
		assert.equal(riskSummary(gate), null);
	}
});

test("each program is judged by its own draft", () => {
	assert.equal(permissionGate("codex", widened).highRisk, true);
	assert.equal(permissionGate("cursor", widened).highRisk, false);
	const claude = permissionGate("claude-code", widened);
	assert.equal(claude.highRisk, true);
	assert.deepEqual(claude.permissions, {
		permissionMode: "auto",
		permissionPrompts: "none",
		allowRead: ["/opt/datasets"],
		allowDomains: ["*.example.com"],
		allowEnv: [],
	});
	assert.equal(riskSummary(claude), "扩大访问");
});

test("an invalid field leaves nothing to send, whatever the mode", () => {
	const draft = {
		...initialDrafts["claude-code"],
		permissionMode: "bypassPermissions" as const,
		allowRead: "~",
		allowEnv: "NODE_OPTIONS",
	};
	const problems = claudeProblems(draft);
	assert.match(problems.read ?? "", /「~」是主目录/);
	assert.equal(problems.domain, null);
	assert.match(problems.env ?? "", /NODE_OPTIONS 影响启动/);
	assert.deepEqual(
		permissionGate("claude-code", { ...initialDrafts, "claude-code": draft }),
		{ runner: "claude-code", highRisk: true, permissions: null },
	);
});
