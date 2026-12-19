import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { MountName } from "@pupa/contract/workspaces.ts";
import { applyLanguage } from "./i18n.ts";
import {
	agentBlockLabels,
	blockedText,
	failureSentence,
	hostLabel,
	modelLabel,
	orgRoleLabels,
	problemText,
	programFactMarks,
	programProblemText,
	restingLabels,
	retryWarning,
	runsWhere,
	workspaceBackingLabel,
} from "./labels.ts";

test("switching languages preserves machine names and fallback hints while translating labels and recovery steps", (context) => {
	context.after(() => applyLanguage("zh-CN", []));
	const block = {
		machineName: "服务器",
		runner: "cursor",
		state: "not-ready",
		hint: "旧版提示",
	} as const;
	applyLanguage("en", []);
	assert.equal(orgRoleLabels.owner, "Owner");
	assert.equal(agentBlockLabels["not-ready"], "Not ready");
	assert.equal(modelLabel("claude-code", "opus"), "Opus (CLI version)");
	assert.equal(blockedText(block), "旧版提示");
	assert.equal(
		blockedText({ ...block, problem: "logged-out" }),
		"Grok CLI isn’t ready on “服务器”. You’re signed out of Grok CLI. Run grok login on this machine, then reconnect.",
	);
	assert.match(
		programProblemText("cursor", {
			problem: "timeout",
			installed: true,
			hint: "检查 Grok CLI 超时了。grok models 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。",
		}),
		/Run grok models directly/,
	);
	assert.equal(retryWarning(), "Retrying may repeat past changes.");
	applyLanguage("zh-CN", []);
	assert.equal(orgRoleLabels.owner, "所有者");
	assert.equal(agentBlockLabels["not-ready"], "还不能用");
	assert.equal(retryWarning(), "重新发起可能重复上次的修改。");
});

test("the page words a blocked agent from the facts the server sends", () => {
	const laptop = { machineName: "笔记本", runner: "codex" } as const;
	assert.equal(
		blockedText({ state: "offline", ...laptop, hint: "old wording" }),
		"「笔记本」还没连上。请先在那台电脑上启动机器程序，连上后再试。",
	);
	assert.equal(
		blockedText({
			state: "not-ready",
			...laptop,
			problem: "logged-out",
			hint: "old wording",
		}),
		"「笔记本」上的 Codex 还不能用。Codex 还没登录。请在这台电脑上运行 codex login，然后再重新连接。",
	);
});

test("without the facts, from an older server or a stored event, the page shows the hint", () => {
	assert.equal(
		blockedText({ state: "offline", hint: "old wording" }),
		"old wording",
	);
	assert.equal(
		blockedText({
			state: "not-ready",
			machineName: "笔记本",
			runner: "codex",
			hint: "old wording",
		}),
		"old wording",
	);
	assert.equal(
		programProblemText("cursor", { hint: "old wording" }),
		"old wording",
	);
	assert.equal(
		programProblemText("cursor", { problem: "missing", hint: "old wording" }),
		problemText("cursor", "missing"),
	);
});

test("Antigravity names its Claude models with the vendor, and Claude Code does not", () => {
	assert.equal(modelLabel("claude-code", "claude-sonnet-5-5"), "Sonnet 5.5");
	assert.equal(modelLabel("claude-code", "claude-opus-5-5"), "Opus 5.5");
	assert.equal(
		modelLabel("antigravity", "claude-sonnet-5-5"),
		"Claude Sonnet 5.5",
	);
	assert.equal(modelLabel("antigravity", "claude-opus-5-5"), "Claude Opus 5.5");
	assert.equal(
		modelLabel("antigravity", "gemini-4-hydrogen"),
		"Gemini 4 Hydrogen",
	);
	assert.equal(
		modelLabel("antigravity", "gemini-pro-orchestrator"),
		"Orchestrator (Carbon)",
	);
	assert.equal(
		modelLabel("antigravity", "gemini-pro-orchestrator-neon"),
		"Orchestrator (Neon)",
	);
	assert.match(problemText("antigravity", "logged-out"), /还没登录/);
	assert.match(problemText("antigravity", "logged-out"), /Pupa 不收集/);
	assert.equal(
		problemText("cursor", "logged-out"),
		"Grok CLI 还没登录。请在这台电脑上运行 grok login，然后再重新连接。",
	);
	assert.equal(
		programProblemText("cursor", {
			problem: "logged-out",
			installed: true,
			hint: "Cursor 还没登录。请在这台电脑上运行 cursor-agent login，然后再重新连接。",
		}),
		"Grok CLI 还没登录。请在这台电脑上运行 grok login，然后再重新连接。",
	);
	assert.equal(
		blockedText({
			state: "not-ready",
			machineName: "笔记本",
			runner: "cursor",
			problem: "logged-out",
			hint: "old wording",
		}),
		"「笔记本」上的 Grok CLI 还不能用。Grok CLI 还没登录。请在这台电脑上运行 grok login，然后再重新连接。",
	);
	assert.equal(
		problemText("cursor", "timeout"),
		"检查 Grok CLI 超时了。请确认命令 grok 能直接运行。",
	);
	assert.equal(
		programProblemText("cursor", {
			problem: "timeout",
			installed: true,
			hint: "检查 Grok CLI 超时了。请确认命令 grok 能直接运行，然后重新连接。",
		}),
		"检查 Grok CLI 超时了。grok models 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。",
	);
	assert.equal(
		programProblemText("cursor", {
			problem: "timeout",
			installed: false,
			hint: "old wording",
		}).includes("重新连接"),
		false,
	);
	assert.equal(
		programProblemText("cursor", {
			problem: "timeout",
			installed: true,
			hint: "检查 Grok CLI 超时了。grok models 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。",
		}),
		"检查 Grok CLI 超时了。grok models 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。",
	);
	assert.equal(
		problemText("cursor", "machine-outdated"),
		"这台机器上的 Pupa 机器程序版本过旧，还不支持 Grok CLI。请先更新那台电脑上的 Pupa，然后再重新连接。",
	);
	assert.equal(
		programFactMarks({
			state: "not-ready",
			installed: false,
			loggedIn: false,
			problem: "machine-outdated",
			hint: "old wording",
		}),
		null,
	);
	assert.equal(
		blockedText({
			state: "not-ready",
			machineName: "笔记本",
			runner: "cursor",
			problem: "machine-outdated",
			hint: "old wording",
		}),
		"「笔记本」上的 Grok CLI 还不能用。这台机器上的 Pupa 机器程序版本过旧，还不支持 Grok CLI。请先更新那台电脑上的 Pupa，然后再重新连接。",
	);
});

test("a run that failed on a machine is worded from its facts when it has them", () => {
	const failure = {
		reason: "machine-not-ready",
		machineName: "笔记本",
		runner: "claude-code",
		hint: "stored wording",
	} as const;
	assert.equal(failureSentence(failure), "stored wording");
	assert.equal(
		failureSentence({ ...failure, state: "checking" }),
		"正在检查「笔记本」上的 Claude Code，请稍等几秒再试。",
	);
});

test("labels workspace backings clearly", () => {
	assert.equal(workspaceBackingLabel({ kind: "remote-desk" }), "远程工作桌");
	assert.equal(
		workspaceBackingLabel({
			kind: "host-mount",
			mountName: MountName.parse("docs"),
		}),
		"本机挂载:docs",
	);
});

test("a sandbox agent runs in a cloud sandbox, whatever its machine is called", (context) => {
	context.after(() => applyLanguage("zh-CN", []));
	const host = {
		kind: "machine",
		machineId: newId.machine(),
		machineName: "sbx-7",
		sandbox: true,
	} as const;
	const { sandbox: _, ...laptop } = { ...host, machineName: "笔记本" };
	applyLanguage("zh-CN", []);
	assert.equal(hostLabel(host), "云端沙箱");
	assert.equal(runsWhere(host), "在云端沙箱里运行");
	assert.equal(restingLabels.preparing.label, "准备中");
	assert.equal(restingLabels.asleep.label, "休眠中");
	assert.equal(hostLabel(laptop), "笔记本");
	assert.equal(runsWhere(laptop), "在「笔记本」上运行");
	applyLanguage("en", []);
	assert.equal(hostLabel(host), "Cloud sandbox");
	assert.equal(runsWhere(host), "Runs in a cloud sandbox");
	assert.equal(restingLabels.preparing.label, "Preparing");
	assert.equal(restingLabels.asleep.label, "Asleep");
	assert.equal(runsWhere(laptop), "Runs on “笔记本”");
});

test("a cloud sandbox that does not wake, drops or is retired says what to do next", (context) => {
	context.after(() => applyLanguage("zh-CN", []));
	const cloud = {
		kind: "machine",
		machineId: newId.machine(),
		machineName: "云端沙箱",
		sandbox: true,
	} as const;
	const machineName = "云端沙箱";
	const offline = { reason: "machine-offline", machineName } as const;
	const dropped = { reason: "machine-disconnected", machineName } as const;
	const retired = { reason: "machine-revoked", machineName } as const;
	applyLanguage("zh-CN", []);
	assert.equal(
		failureSentence(offline, cloud),
		"云端沙箱没能启动，这次没有运行。再 @ 一次可重试。",
	);
	assert.equal(
		failureSentence(dropped, cloud),
		"云端沙箱在运行中断开，再 @ 一次可重试。",
	);
	assert.equal(
		failureSentence(retired, cloud),
		"这个云端沙箱已停用，请重新添加 Agent。",
	);
	const laptop = {
		kind: "machine",
		machineId: newId.machine(),
		machineName: "笔记本",
	} as const;
	assert.equal(
		failureSentence(
			{ reason: "machine-offline", machineName: "笔记本" },
			laptop,
		),
		"「笔记本」离线，请机主启动 Pupa 机器程序后重试。",
	);
	applyLanguage("en", []);
	assert.equal(
		failureSentence(offline, cloud),
		"The cloud sandbox didn’t start, so the agent didn’t run. @mention the agent again to retry.",
	);
	assert.equal(
		failureSentence(dropped, cloud),
		"The cloud sandbox disconnected during the run. @mention the agent again to retry.",
	);
	assert.equal(
		failureSentence(retired, cloud),
		"This cloud sandbox was retired. Add the agent again.",
	);
});
