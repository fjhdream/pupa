import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ProbeAbortedError,
	type ProbeCommand,
	type ProbeOutcome,
	probePrograms,
} from "./probe.ts";

const exited = (
	code: number | null,
	stdout = "",
	stderr = "",
): ProbeOutcome => ({ kind: "exited", code, stdout, stderr });

const scripted = (
	answers: Record<string, ProbeOutcome>,
): { run: ProbeCommand; calls: string[] } => {
	const calls: string[] = [];
	const run: ProbeCommand = async ({ command, args }) => {
		const key = [command, ...args].join(" ");
		calls.push(key);
		const outcome = answers[key];
		if (outcome === undefined) {
			throw new Error(`unexpected probe command: ${key}`);
		}
		return outcome;
	};
	return { run, calls };
};

test("a logged-in Claude Code, a missing Codex, and a logged-out Cursor are reported separately", async () => {
	const { run, calls } = scripted({
		"claude --version": exited(0, "2.1.259 (Claude Code)"),
		"claude auth status": exited(
			0,
			JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
		),
		"codex --version": { kind: "missing" },
		"agent --version": exited(0, "agent 1.0.0"),
		"agent status": exited(1, "Not logged in. Run agent login"),
	});

	const programs = await probePrograms(new AbortController().signal, run);

	assert.deepEqual(programs["claude-code"], {
		installed: true,
		loggedIn: true,
		hint: null,
	});
	assert.equal(programs.codex.installed, false);
	assert.equal(programs.codex.loggedIn, false);
	assert.match(programs.codex.hint ?? "", /没有安装 Codex/);
	assert.equal(calls.includes("codex login status"), false);
	assert.equal(programs.cursor.installed, true);
	assert.equal(programs.cursor.loggedIn, false);
	assert.match(programs.cursor.hint ?? "", /agent login/);
});

test("login text is not enough when the status JSON says logged out", async () => {
	const { run } = scripted({
		"claude --version": exited(0, "2.1.300"),
		"claude auth status": exited(
			0,
			`logged in\n${JSON.stringify({ loggedIn: false })}`,
		),
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": exited(0, "Logged in using ChatGPT"),
		"agent --version": exited(0, "1.0.0"),
		"agent status": exited(0, ""),
	});

	const programs = await probePrograms(new AbortController().signal, run);

	assert.equal(programs["claude-code"].loggedIn, false);
	assert.match(programs["claude-code"].hint ?? "", /还没登录/);
	assert.equal(programs.codex.loggedIn, true);
	assert.equal(programs.cursor.loggedIn, false);
	assert.match(programs.cursor.hint ?? "", /没能确认 Cursor 是否已登录/);
});

test("a Claude Code older than 2.1.259 stays not ready and is not asked to log in", async () => {
	const { run, calls } = scripted({
		"claude --version": exited(0, "2.1.258 (Claude Code)"),
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": exited(0, "Logged in using ChatGPT"),
		"agent --version": exited(0, "1.0.0"),
		"agent status": exited(0, JSON.stringify({ loggedIn: true })),
	});

	const programs = await probePrograms(new AbortController().signal, run);

	assert.equal(programs["claude-code"].installed, true);
	assert.equal(programs["claude-code"].loggedIn, false);
	assert.match(programs["claude-code"].hint ?? "", /2\.1\.259/);
	assert.equal(calls.includes("claude auth status"), false);
	assert.equal(programs.codex.loggedIn, true);
	assert.equal(programs.cursor.loggedIn, true);
});

test("a version timeout and an auth timeout both stay not ready", async () => {
	const { run } = scripted({
		"claude --version": { kind: "timeout" },
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": { kind: "timeout" },
		"agent --version": exited(1, "not found"),
	});

	const programs = await probePrograms(new AbortController().signal, run);

	assert.equal(programs["claude-code"].installed, false);
	assert.match(programs["claude-code"].hint ?? "", /超时/);
	assert.equal(programs.codex.installed, true);
	assert.equal(programs.codex.loggedIn, false);
	assert.match(programs.codex.hint ?? "", /超时/);
	assert.equal(programs.cursor.installed, false);
	assert.match(programs.cursor.hint ?? "", /没有安装 Cursor/);
});

test("an aborted probe does not report a guess", async () => {
	const signal = AbortSignal.abort();
	await assert.rejects(
		probePrograms(signal, async () => {
			throw new Error("should not run");
		}),
		ProbeAbortedError,
	);
});
