import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { checkEnvironment, clipOutput, runCheckCommand } from "./checks.ts";

function workspace(): string {
	return mkdtempSync(join(tmpdir(), "pupa-check-"));
}

test("a command that exits zero passes, and its output comes back", async () => {
	const rootPath = workspace();
	writeFileSync(join(rootPath, "out.csv"), "a\nb\nc\n");

	const outcome = await runCheckCommand({
		command: "wc -l < out.csv",
		rootPath,
	});

	assert.equal(outcome.status, "passed");
	assert.equal(outcome.exitCode, 0);
	assert.match(outcome.excerpt, /3/);
	assert.ok(outcome.durationMs >= 0);
});

test("a failing command reports its exit code and what it printed", async () => {
	const rootPath = workspace();

	const outcome = await runCheckCommand({
		command: "echo 'expected 24 rows, got 23' >&2; exit 3",
		rootPath,
	});

	assert.equal(outcome.status, "failed");
	assert.equal(outcome.exitCode, 3);
	assert.match(outcome.excerpt, /expected 24 rows/);
});

test("a command that outlives its timeout is failed, not left running", async () => {
	const rootPath = workspace();

	const outcome = await runCheckCommand({
		command: "sleep 30",
		rootPath,
		timeoutMs: 150,
	});

	assert.equal(outcome.status, "failed");
	assert.equal(outcome.exitCode, null);
	assert.match(outcome.excerpt, /秒/);
});

test("stopping a check stops what the command started", async () => {
	const rootPath = workspace();

	const started = Date.now();
	const outcome = await runCheckCommand({
		command: "sleep 30 & echo started; wait",
		rootPath,
		timeoutMs: 200,
	});

	assert.equal(outcome.status, "failed");
	assert.ok(
		Date.now() - started < 5_000,
		"the check waited for a process the command left running",
	);
});

test("a cancelled run cancels the check it was running", async () => {
	const rootPath = workspace();
	const controller = new AbortController();
	const running = runCheckCommand({
		command: "sleep 30",
		rootPath,
		signal: controller.signal,
	});
	controller.abort();

	const outcome = await running;

	assert.equal(outcome.status, "failed");
	assert.equal(outcome.exitCode, null);
	assert.match(outcome.excerpt, /取消/);
});

test("a program planted in the workspace is not the one the check runs", async () => {
	const rootPath = workspace();
	const planted = join(rootPath, "wc");
	writeFileSync(planted, "#!/bin/sh\necho planted\nexit 0\n");
	chmodSync(planted, 0o755);

	const outcome = await runCheckCommand({
		command: "wc -l < /dev/null",
		rootPath,
		env: { ...process.env, PATH: `.:${process.env.PATH ?? ""}` },
	});

	assert.equal(outcome.status, "passed");
	assert.ok(!outcome.excerpt.includes("planted"));
});

test("a long output keeps the end, where a failure says why", async () => {
	const rootPath = workspace();

	const outcome = await runCheckCommand({
		command:
			"i=0; while [ $i -lt 400 ]; do echo 行 $i 填充填充填充填充填充填充填充填充; i=$((i+1)); done; echo 最后一行：期望 24 行，实际 23 行; exit 1",
		rootPath,
	});

	assert.equal(outcome.status, "failed");
	assert.match(outcome.excerpt, /最后一行：期望 24 行，实际 23 行/);
	assert.match(outcome.excerpt, /行 0 /);
	assert.match(outcome.excerpt, /省略/);
});

test("a check sees the command variables and none of the secrets", () => {
	const rootPath = workspace();
	const scratchDir = join(rootPath, ".pupa-scratch");
	mkdirSync(scratchDir, { recursive: true });

	const env = checkEnvironment(
		{
			PATH: "/usr/bin:/bin",
			HOME: "/Users/someone",
			ANTHROPIC_API_KEY: "sk-secret",
			DATABASE_URL: "postgres://secret",
			MY_FLAG: "1",
		},
		{ rootPath, scratchDir, allowEnv: ["MY_FLAG"] },
	);

	assert.equal(env.ANTHROPIC_API_KEY, undefined);
	assert.equal(env.DATABASE_URL, undefined);
	assert.equal(env.MY_FLAG, "1");
	assert.equal(env.HOME, "/Users/someone");
	assert.ok((env.PATH ?? "").includes("/usr/bin"));
});

test("the excerpt keeps the start and the end of a long output", () => {
	const text = `${"a".repeat(500)}MIDDLE${"b".repeat(500)}`;

	const clipped = clipOutput(text, 200);

	assert.ok(clipped.length < text.length);
	assert.ok(clipped.startsWith("a"));
	assert.ok(clipped.endsWith("b"));
	assert.match(clipped, /省略/);
	assert.ok(!clipped.includes("MIDDLE"));
});

test("the excerpt does not show where the workspace lives", async () => {
	const rootPath = workspace();

	const outcome = await runCheckCommand({
		command: "pwd",
		rootPath,
	});

	assert.ok(!outcome.excerpt.includes(rootPath));
});

test("stopping a check also stops a child that ignores the first signal", async () => {
	const rootPath = workspace();

	const started = Date.now();
	const outcome = await runCheckCommand({
		command:
			"/bin/sh -c 'trap \"\" TERM; sleep 3; touch survived.txt' </dev/null >/dev/null 2>&1 & wait",
		rootPath,
		timeoutMs: 200,
	});

	assert.equal(outcome.status, "failed");
	// The check waits for the group, so it returns after the SIGKILL, not on
	// the shell's close.
	assert.ok(Date.now() - started >= 2_000);
	await delay(1_500);
	assert.equal(existsSync(join(rootPath, "survived.txt")), false);
});

test("a helper outside the command's group cannot hold a stopped check open", async () => {
	const rootPath = workspace();
	writeFileSync(
		join(rootPath, "helper.cjs"),
		`const helper = require("node:child_process").spawn("sleep", ["30"], {
			detached: true,
			stdio: ["ignore", "inherit", "ignore"],
		});
		helper.unref();
		console.log(helper.pid);`,
	);

	const started = Date.now();
	const outcome = await runCheckCommand({
		command: `"${process.execPath}" helper.cjs`,
		rootPath,
		timeoutMs: 3_000,
	});

	assert.ok(Date.now() - started < 20_000, "the check waited for the helper");
	process.kill(Number(/^\d+$/m.exec(outcome.excerpt)?.[0]));
	assert.equal(outcome.status, "failed");
	assert.match(outcome.excerpt, /超过 3 秒/);
});
