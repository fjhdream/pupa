import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { scratchDirFor } from "../runtime/runners/confine.ts";
import {
	ProbeAbortedError,
	type ProbeCommand,
	type ProbeOutcome,
	probePrograms,
} from "./probe.ts";

// macOS hands out tmpdir() through the /var -> /private/var link, while the
// runners resolve the workspace's real path. Real paths keep both in step.
const tmp = realpathSync(tmpdir());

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
		"claude --version": exited(0, "2.1.295 (Claude Code)"),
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
	assert.equal(programs.codex.problem, "missing");
	assert.equal(calls.includes("codex login status"), false);
	assert.equal(programs.cursor.installed, true);
	assert.equal(programs.cursor.loggedIn, false);
	assert.match(programs.cursor.hint ?? "", /agent login/);
	assert.equal(programs.cursor.problem, "logged-out");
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
	assert.equal(programs.cursor.problem, "login-unknown");
});

test("a Claude Code older than 2.1.295 stays not ready and is not asked to log in", async () => {
	const { run, calls } = scripted({
		"claude --version": exited(0, "2.1.294 (Claude Code)"),
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": exited(0, "Logged in using ChatGPT"),
		"agent --version": exited(0, "1.0.0"),
		"agent status": exited(0, JSON.stringify({ loggedIn: true })),
	});

	const programs = await probePrograms(new AbortController().signal, run);

	assert.equal(programs["claude-code"].installed, true);
	assert.equal(programs["claude-code"].loggedIn, false);
	assert.match(programs["claude-code"].hint ?? "", /2\.1\.295/);
	assert.equal(programs["claude-code"].problem, "outdated");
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
	assert.equal(programs.codex.problem, "timeout");
	assert.equal(programs.cursor.installed, false);
	assert.match(programs.cursor.hint ?? "", /没有安装 Cursor/);
});

test("the probe runs the claude outside the workspace, not one placed inside it", async () => {
	const workspace = mkdtempSync(join(tmp, "pupa-probe-work-"));
	const outside = mkdtempSync(join(tmp, "pupa-probe-bin-"));
	const insideBin = join(workspace, "bin");
	mkdirSync(insideBin);
	const write = (dir: string, version: string) => {
		const bin = join(dir, "claude");
		writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, {
			mode: 0o755,
		});
		chmodSync(bin, 0o755);
	};
	write(insideBin, "9.9.9");
	write(outside, "2.1.295");
	const calls: string[] = [];
	const run: ProbeCommand = async ({ command, args }) => {
		calls.push([command, ...args].join(" "));
		if (command === join(outside, "claude") && args[0] === "--version") {
			return exited(0, "2.1.295 (Claude Code)");
		}
		if (
			command === join(outside, "claude") &&
			args.join(" ") === "auth status"
		) {
			return exited(0, JSON.stringify({ loggedIn: true }));
		}
		if (command === "codex" || command === "agent") return { kind: "missing" };
		throw new Error(`unexpected probe command: ${command} ${args.join(" ")}`);
	};
	try {
		const programs = await probePrograms(new AbortController().signal, run, {
			workspaceDir: workspace,
			env: { PATH: `${insideBin}${delimiter}${outside}` },
		});
		assert.equal(programs["claude-code"].loggedIn, true);
		assert.equal(programs["claude-code"].hint, null);
		assert.equal(
			calls.some((call) => call.startsWith(insideBin)),
			false,
		);
		assert.ok(calls.some((call) => call.startsWith(join(outside, "claude"))));
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("the probe skips a claude placed in the agent scratch directory", async () => {
	const workspace = mkdtempSync(join(tmp, "pupa-probe-work-"));
	const outside = mkdtempSync(join(tmp, "pupa-probe-bin-"));
	const scratchBin = join(scratchDirFor(workspace), "bin");
	mkdirSync(scratchBin, { recursive: true });
	const write = (dir: string, version: string) => {
		const bin = join(dir, "claude");
		writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, {
			mode: 0o755,
		});
		chmodSync(bin, 0o755);
	};
	write(scratchBin, "9.9.9");
	write(outside, "2.1.295");
	const calls: string[] = [];
	const run: ProbeCommand = async ({ command, args }) => {
		calls.push([command, ...args].join(" "));
		if (command === join(outside, "claude") && args[0] === "--version") {
			return exited(0, "2.1.295 (Claude Code)");
		}
		if (
			command === join(outside, "claude") &&
			args.join(" ") === "auth status"
		) {
			return exited(0, JSON.stringify({ loggedIn: true }));
		}
		if (command === "codex" || command === "agent") return { kind: "missing" };
		throw new Error(`unexpected probe command: ${command} ${args.join(" ")}`);
	};
	try {
		const programs = await probePrograms(new AbortController().signal, run, {
			workspaceDir: workspace,
			env: { PATH: `${scratchBin}${delimiter}${outside}` },
		});
		assert.equal(programs["claude-code"].loggedIn, true);
		assert.equal(
			calls.some((call) => call.startsWith(scratchBin)),
			false,
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(scratchDirFor(workspace), { recursive: true, force: true });
	}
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
