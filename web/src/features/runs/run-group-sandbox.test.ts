import assert from "node:assert/strict";
import { test } from "node:test";
import { type MemberId, newId } from "@pupa/contract/ids.ts";
import type { Run, RunStatus } from "@pupa/contract/room.ts";
import { applyLanguage } from "../../i18n.ts";
import { groupSummary, headline } from "./run-group.ts";

function at(second: number) {
	return new Date(Date.UTC(2026, 11, 18, 9, 0, second)).toISOString();
}

const cloud = {
	kind: "machine",
	machineId: newId.machine(),
	machineName: "云端沙箱",
	sandbox: true,
} as const;

const laptop = {
	kind: "machine",
	machineId: newId.machine(),
	machineName: "笔记本",
} as const;

function runOf(
	agentId: MemberId,
	triggerMessageId: Run["triggerMessageId"],
	status: RunStatus,
): Run {
	return {
		id: newId.run(),
		agentId,
		triggerMessageId,
		queuedAt: at(0),
		steps: [],
		nextBatch: 0,
		status,
	};
}

test("a waiting run reads as waking on a cloud sandbox and as waiting to connect elsewhere", (context) => {
	context.after(() => applyLanguage("zh-CN", []));
	applyLanguage("zh-CN", []);
	assert.equal(headline("waiting", cloud), "正在唤醒");
	assert.equal(headline("waiting", laptop), "等待连接");
	assert.equal(headline("waiting"), "等待连接");
	assert.equal(headline("running", cloud), "正在工作");
	applyLanguage("en", []);
	assert.equal(headline("waiting", cloud), "Waking");
	assert.equal(headline("waiting", laptop), "Waiting for connection");
	assert.equal(headline("running", cloud), "Working");
});

test("a retry that waits for its cloud sandbox reads as waking in the group summary", (context) => {
	context.after(() => applyLanguage("zh-CN", []));
	const agentId = newId.member();
	const triggerMessageId = newId.message();
	const failed = runOf(agentId, triggerMessageId, {
		kind: "finished",
		startedAt: at(1),
		finishedAt: at(40),
		outcome: {
			kind: "failed",
			failure: { reason: "machine-offline", machineName: "云端沙箱" },
		},
	});
	const waking = runOf(agentId, triggerMessageId, {
		kind: "waiting",
		startedAt: null,
		since: at(41),
		deadline: at(161),
	});
	function hostOf(id: MemberId) {
		return id === agentId ? cloud : undefined;
	}
	applyLanguage("zh-CN", []);
	assert.equal(
		groupSummary([failed, waking], false, hostOf),
		"1 个 Agent · 第 2 次正在唤醒",
	);
	assert.equal(groupSummary([failed, waking]), "1 个 Agent · 第 2 次等待连接");
	applyLanguage("en", []);
	assert.equal(
		groupSummary([failed, waking], false, hostOf),
		"1 agent · Attempt 2 · Waking",
	);
});
