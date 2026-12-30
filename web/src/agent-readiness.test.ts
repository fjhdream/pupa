import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentHost, Handle, type Member } from "@pupa/contract/events.ts";
import { newId } from "@pupa/contract/ids.ts";
import { defaultClaudePermissions } from "@pupa/contract/permissions.ts";
import type { AgentReadinessList } from "@pupa/contract/web-api.ts";
import { readinessOf } from "./agent-readiness.ts";
import { applyLanguage } from "./i18n.ts";

function agent(handle: string, host: AgentHost): Member {
	return {
		id: newId.member(),
		kind: "agent",
		handle: Handle.parse(handle),
		displayName: handle,
		agent: {
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host,
			permissions: defaultClaudePermissions,
		},
	};
}

function sandbox(): AgentHost {
	return {
		kind: "machine",
		machineId: newId.machine(),
		machineName: "sbx-7",
		sandbox: true,
	};
}

test("the room learns which sandbox agents are preparing or asleep", () => {
	const fresh = agent("fresh", sandbox());
	const dozing = agent("dozing", sandbox());
	const { blocked, resting } = readinessOf(
		{
			blocked: [],
			resting: [
				{ memberId: fresh.id, state: "preparing" },
				{ memberId: dozing.id, state: "asleep" },
			],
		},
		[fresh, dozing],
	);
	assert.equal(blocked.size, 0);
	assert.equal(resting.get(fresh.id), "preparing");
	assert.equal(resting.get(dozing.id), "asleep");
	assert.equal(readinessOf({ blocked: [] }, [fresh]).resting.size, 0);
});

test("a sandbox the server cannot wake reads the page's words in either language, a machine its own", (context) => {
	context.after(() => applyLanguage("zh-CN", []));
	const cloud = agent("cloud", sandbox());
	const laptop = agent("laptop", {
		kind: "machine",
		machineId: newId.machine(),
		machineName: "笔记本",
	});
	const { blocked } = readinessOf(
		{
			blocked: [
				{
					memberId: cloud.id,
					state: "offline",
					machineName: "sbx-7",
					runner: "claude-code",
					hint: "old wording",
				},
				{
					memberId: laptop.id,
					state: "offline",
					machineName: "笔记本",
					runner: "claude-code",
					hint: "old wording",
				},
			],
		},
		[cloud, laptop],
	);
	const checking: AgentReadinessList = {
		blocked: [
			{
				memberId: cloud.id,
				state: "checking",
				machineName: "sbx-7",
				runner: "claude-code",
				hint: "old wording",
			},
		],
	};
	applyLanguage("zh-CN", []);
	assert.equal(
		blocked.get(cloud.id)?.hint,
		"云端沙箱不可用，请联系服务器管理员。",
	);
	assert.equal(
		blocked.get(laptop.id)?.hint,
		"「笔记本」未连接，请先启动那台电脑的 Pupa。",
	);
	assert.equal(
		readinessOf(checking, [cloud]).blocked.get(cloud.id)?.hint,
		"正在检查「云端沙箱」上的 Claude Code，请稍候。",
	);
	applyLanguage("en", []);
	assert.equal(
		readinessOf(checking, [cloud]).blocked.get(cloud.id)?.hint,
		"Checking Claude Code on “Cloud sandbox”. Try again shortly.",
	);
	assert.equal(blocked.get(cloud.id)?.state, "offline");
	assert.equal(
		blocked.get(cloud.id)?.hint,
		"Cloud sandboxes are unavailable. Contact the server admin.",
	);
	assert.equal(
		blocked.get(laptop.id)?.hint,
		"“笔记本” isn’t connected. Start Pupa there.",
	);
});
