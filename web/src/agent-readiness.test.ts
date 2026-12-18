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
		"服务器暂时无法启动云端沙箱，请联系服务器管理员。",
	);
	assert.equal(
		blocked.get(laptop.id)?.hint,
		"「笔记本」还没连上。请先在那台电脑上启动机器程序，连上后再试。",
	);
	assert.equal(
		readinessOf(checking, [cloud]).blocked.get(cloud.id)?.hint,
		"正在检查「云端沙箱」上的 Claude Code，请稍等几秒再试。",
	);
	applyLanguage("en", []);
	assert.equal(
		readinessOf(checking, [cloud]).blocked.get(cloud.id)?.hint,
		"Checking Claude Code on “Cloud sandbox”. Try again in a few seconds.",
	);
	assert.equal(blocked.get(cloud.id)?.state, "offline");
	assert.equal(
		blocked.get(cloud.id)?.hint,
		"The server can’t start cloud sandboxes right now. Contact the server admin.",
	);
	assert.equal(
		blocked.get(laptop.id)?.hint,
		"“笔记本” isn’t connected. Start the Pupa machine client there, then retry after it connects.",
	);
});
