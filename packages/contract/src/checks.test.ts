import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLimits, readCheckProposal } from "./checks.ts";

function fence(json: string): string {
	return ["做完了。", "", "```pupa-check", json, "```"].join("\n");
}

const two = JSON.stringify({
	checks: [
		{ title: "每小时的 error_rate 保留三位小数", command: "node accept.mjs ." },
		{ title: "报告列出全部 17 个端点", command: "node check-report.mjs" },
	],
});

test("a terminal fence proposes its checks and leaves the reply clean", () => {
	const proposal = readCheckProposal(fence(two));
	assert.equal(proposal.body, "做完了。");
	assert.deepEqual(
		proposal.checks.map((check) => check.title),
		["每小时的 error_rate 保留三位小数", "报告列出全部 17 个端点"],
	);
});

test("a fence that is not last, is unclosed, or is malformed proposes nothing", () => {
	for (const reply of [
		`${fence(two)}\n\n还有一句话。`,
		["```pupa-check", two].join("\n"),
		fence("{ not json"),
		fence(JSON.stringify({ checks: [] })),
		fence(JSON.stringify({ checks: [{ title: "没有命令" }] })),
		"做完了，验收标准见上。",
	]) {
		const proposal = readCheckProposal(reply);
		assert.deepEqual(proposal.checks, []);
		assert.equal(proposal.body, reply);
	}
});

test("one reply proposes at most the per-reply cap, and no duplicate titles", () => {
	const many = JSON.stringify({
		checks: Array.from({ length: checkLimits.perReply + 1 }, (_, index) => ({
			title: `第 ${index} 条`,
			command: "true",
		})),
	});
	assert.deepEqual(readCheckProposal(fence(many)).checks, []);
	const repeated = JSON.stringify({
		checks: [
			{ title: "同一条", command: "a" },
			{ title: "同一条", command: "b" },
		],
	});
	const proposal = readCheckProposal(fence(repeated));
	assert.deepEqual(
		proposal.checks.map((check) => check.command),
		["a"],
	);
});

test("the last fence wins", () => {
	const first = JSON.stringify({
		checks: [{ title: "旧的一条", command: "old" }],
	});
	const reply = [fence(first), fence(two)].join("\n\n");
	assert.deepEqual(
		readCheckProposal(reply).checks.map((check) => check.command),
		["node accept.mjs .", "node check-report.mjs"],
	);
});
