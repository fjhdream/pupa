import assert from "node:assert/strict";
import { test } from "node:test";
import { ProgramProbe } from "./machine-api.ts";
import {
	admissionOf,
	blocksImageMention,
	blocksMention,
	grokSince,
	machineSupportsGrok,
	programsFromReport,
	readyReport,
	statusFromProbe,
} from "./programs.ts";
import { version } from "./version.ts";

test("a usable probe becomes ready, and any other probe keeps its hint", () => {
	assert.deepEqual(statusFromProbe(readyReport()["claude-code"]), {
		state: "ready",
		installed: true,
		loggedIn: true,
	});
	assert.deepEqual(
		statusFromProbe({
			installed: false,
			loggedIn: false,
			hint: "没有安装 Codex。",
		}),
		{
			state: "not-ready",
			installed: false,
			loggedIn: false,
			hint: "没有安装 Codex。",
		},
	);
	assert.equal(
		programsFromReport(readyReport(), version(grokSince)).cursor.state,
		"ready",
	);
});

test("programsFromReport gates cursor on machines older than grokSince while keeping other runners ready", () => {
	assert.equal(machineSupportsGrok(undefined), false);
	assert.equal(machineSupportsGrok(null), false);
	assert.equal(machineSupportsGrok("2.0.0"), false);
	assert.equal(machineSupportsGrok(version("2.0.9")), false);
	assert.equal(machineSupportsGrok("2.1.0"), true);
	assert.equal(machineSupportsGrok(version("2.1.0")), true);

	for (const older of [undefined, null, "2.0.0", version("2.0.0")]) {
		const programs = programsFromReport(readyReport(), older);
		assert.equal(programs["claude-code"].state, "ready");
		assert.equal(programs.codex.state, "ready");
		assert.equal(programs.antigravity.state, "ready");
		assert.equal(programs.cursor.state, "not-ready");
		if (programs.cursor.state === "not-ready") {
			assert.equal(programs.cursor.problem, "machine-outdated");
			assert.match(programs.cursor.hint, /更新那台电脑上的 Pupa/);
		}
	}

	const upgraded = programsFromReport(readyReport(), "2.1.0");
	assert.equal(upgraded.cursor.state, "ready");
});

test("admission tells the person to connect, wait, fix that program, or replace the agent", () => {
	assert.deepEqual(
		admissionOf("笔记本", "claude-code", "online", {
			state: "ready",
			installed: true,
			loggedIn: true,
		}),
		{ kind: "ready" },
	);
	const offline = admissionOf("笔记本", "claude-code", "offline", {
		state: "ready",
		installed: true,
		loggedIn: true,
	});
	assert.equal(offline.kind, "offline");
	if (offline.kind === "offline") {
		assert.match(offline.hint, /「笔记本」还没连上/);
	}
	const revoked = admissionOf("旧电脑", "claude-code", "revoked", {
		state: "offline",
	});
	assert.equal(revoked.kind, "revoked");
	if (revoked.kind === "revoked") {
		assert.match(revoked.hint, /「旧电脑」已经撤销/);
		assert.match(revoked.hint, /别的机器/);
	}
	const checking = admissionOf("笔记本", "codex", "online", {
		state: "checking",
	});
	assert.equal(checking.kind, "checking");
	if (checking.kind === "checking") {
		assert.match(checking.hint, /正在检查「笔记本」上的 Codex/);
	}
	const blocked = admissionOf("笔记本", "cursor", "online", {
		state: "not-ready",
		installed: true,
		loggedIn: false,
		hint: "Grok CLI 还没登录。请在这台电脑上运行 grok login，然后再重新连接。",
	});
	assert.equal(blocked.kind, "not-ready");
	if (blocked.kind === "not-ready") {
		assert.match(blocked.hint, /Grok CLI 还不能用/);
		assert.match(blocked.hint, /grok login/);
	}
});

test("a sandbox agent that is preparing or asleep takes text and attachment mentions", () => {
	for (const resting of ["preparing", "asleep"] as const) {
		const admission = admissionOf("云端沙箱", "claude-code", resting, {
			state: "offline",
		});
		assert.deepEqual(admission, { kind: "ready", resting });
		assert.equal(blocksMention(admission), false);
		assert.equal(blocksImageMention(admission), false);
	}
	const offline = admissionOf("云端沙箱", "claude-code", "offline", {
		state: "offline",
	});
	assert.equal(blocksMention(offline), true);
	assert.equal(blocksImageMention(offline), true);
});

test("a probe's problem reaches the program status, and one this side does not know reads as missing", () => {
	const probe = {
		installed: false,
		loggedIn: false,
		hint: "没有安装 Codex。",
		problem: "missing",
	} as const;
	const status = statusFromProbe(probe);
	assert.equal(status.state === "not-ready" && status.problem, "missing");
	const future = ProgramProbe.parse({ ...probe, problem: "needs-a-reboot" });
	assert.equal(future.problem, undefined);
	assert.equal(future.hint, "没有安装 Codex。");
	assert.equal(
		admissionOf("笔记本", "codex", "online", status).kind,
		"not-ready",
	);
});

test("each program advertises its own current models, while old machines keep compatible IDs", () => {
	const report = readyReport();
	report.codex.models = ["gpt-7-test", "gpt-7-test", "grok-4.7", "--config"];
	const current = programsFromReport(report, "2.3.0").codex;
	assert.equal(current.state, "ready");
	assert.deepEqual(current.models, ["gpt-7-test"]);
	assert.deepEqual(admissionOf("笔记本", "codex", "online", current), {
		kind: "ready",
		models: ["gpt-7-test"],
	});

	const older = programsFromReport(report, "2.2.0").codex;
	assert.equal(older.state, "ready");
	assert.equal(older.models?.[0], "gpt-6.2-sol");
	assert.ok(!older.models?.includes("gpt-7-test"));
});
