import assert from "node:assert/strict";
import { test } from "node:test";
import {
	blockedText,
	failureSentence,
	problemText,
	programProblemText,
} from "./labels.ts";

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
