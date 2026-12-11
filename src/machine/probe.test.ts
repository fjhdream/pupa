import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { after, test } from "node:test";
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
		const key = [basename(command), ...args].join(" ");
		calls.push(key);
		const outcome = answers[key];
		if (outcome === undefined) {
			throw new Error(`unexpected probe command: ${key}`);
		}
		return outcome;
	};
	return { run, calls };
};

// Scripted tests exercise version/auth parsing hermetically while cursor
// resolves through resolveCursorCommand.
const fakeCursorDir = mkdtempSync(join(tmp, "pupa-probe-cursor-"));
const fakeAgentBin = join(fakeCursorDir, "agent");
writeFileSync(fakeAgentBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
chmodSync(fakeAgentBin, 0o755);
after(() => {
	rmSync(fakeCursorDir, { recursive: true, force: true });
});
const cursorEnv = { env: { PATH: fakeCursorDir } };
const emptyPathEnv = { env: { PATH: "" } };
const fakeAgyDir = mkdtempSync(join(tmp, "pupa-probe-agy-"));
writeFileSync(join(fakeAgyDir, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
chmodSync(join(fakeAgyDir, "agy"), 0o755);
after(() => {
	rmSync(fakeAgyDir, { recursive: true, force: true });
});
const agyEnv = { env: { PATH: fakeAgyDir } };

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
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		cursorEnv,
	);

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
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		cursorEnv,
	);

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
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		cursorEnv,
	);

	assert.equal(programs["claude-code"].installed, true);
	assert.equal(programs["claude-code"].loggedIn, false);
	assert.match(programs["claude-code"].hint ?? "", /2\.1\.295/);
	assert.equal(programs["claude-code"].problem, "outdated");
	assert.equal(calls.includes("claude auth status"), false);
	assert.equal(programs.codex.loggedIn, true);
	assert.equal(programs.cursor.loggedIn, true);
});

test("Cursor is ready when agent status says it is logged in", async () => {
	const { run, calls } = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": exited(0, "2026.12.01-2cce722\n"),
		"agent status": exited(
			0,
			"✓ Login successful!\nLogged in as person@example.com\n",
		),
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		cursorEnv,
	);

	assert.deepEqual(
		calls.filter((call) => call.startsWith("agent ")),
		["agent --version", "agent status"],
	);
	assert.deepEqual(programs.cursor, {
		installed: true,
		loggedIn: true,
		hint: null,
	});
});

test("a Cursor status timeout stays not ready and does not ask to reconnect the computer", async () => {
	const loggedOut = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": exited(0, "2026.12.01-2cce722\n"),
		"agent status": { kind: "timeout" },
		"agy --version": { kind: "missing" },
	});
	const programs = await probePrograms(
		new AbortController().signal,
		loggedOut.run,
		cursorEnv,
	);
	assert.equal(programs.cursor.installed, true);
	assert.equal(programs.cursor.loggedIn, false);
	assert.equal(programs.cursor.problem, "timeout");
	assert.equal(
		programs.cursor.hint,
		"检查 Cursor 超时了。agent status 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。",
	);
	assert.equal((programs.cursor.hint ?? "").includes("重新连接"), false);
	assert.equal((programs.cursor.hint ?? "").includes("agent login"), false);

	const versionHung = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": { kind: "timeout" },
		"agy --version": { kind: "missing" },
	});
	const missed = await probePrograms(
		new AbortController().signal,
		versionHung.run,
		cursorEnv,
	);
	assert.equal(missed.cursor.installed, false);
	assert.equal(missed.cursor.problem, "timeout");
	assert.equal(
		missed.cursor.hint,
		"检查 Cursor 超时了。请确认命令 agent 能直接运行。",
	);
	assert.equal((missed.cursor.hint ?? "").includes("重新连接"), false);
	assert.equal(versionHung.calls.includes("agent status"), false);
});

test("a version timeout and an auth timeout both stay not ready", async () => {
	const { run } = scripted({
		"claude --version": { kind: "timeout" },
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": { kind: "timeout" },
		"agent --version": exited(1, "not found"),
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		cursorEnv,
	);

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
		if (command === "codex" || command === "agent" || command === "agy") {
			return { kind: "missing" };
		}
		throw new Error(`unexpected probe command: ${command} ${args.join(" ")}`);
	};
	try {
		const programs = await probePrograms(new AbortController().signal, run, {
			workspacesRoot: workspace,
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
		if (command === "codex" || command === "agent" || command === "agy") {
			return { kind: "missing" };
		}
		throw new Error(`unexpected probe command: ${command} ${args.join(" ")}`);
	};
	try {
		const programs = await probePrograms(new AbortController().signal, run, {
			workspacesRoot: workspace,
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

test("antigravity is ready only when version succeeds and models prints a row", async () => {
	const ready = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": { kind: "missing" },
		"agy --version": exited(0, "1.5.20"),
		"agy models": exited(0, "gemini-4-hydrogen\tGemini 4 Hydrogen\n"),
	});
	const programs = await probePrograms(
		new AbortController().signal,
		ready.run,
		agyEnv,
	);
	assert.deepEqual(programs.antigravity, {
		installed: true,
		loggedIn: true,
		hint: null,
	});
	assert.deepEqual(
		ready.calls.filter((call) => call.startsWith("agy ")),
		["agy --version", "agy models"],
	);

	const signedOut = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": { kind: "missing" },
		"agy --version": exited(0, "1.5.20"),
		"agy models": exited(
			1,
			"",
			"Please sign in to view available models\nsecret-token-value",
		),
	});
	const loggedOut = await probePrograms(
		new AbortController().signal,
		signedOut.run,
		agyEnv,
	);
	assert.equal(loggedOut.antigravity.installed, true);
	assert.equal(loggedOut.antigravity.loggedIn, false);
	assert.equal(loggedOut.antigravity.problem, "logged-out");
	assert.match(loggedOut.antigravity.hint ?? "", /还没登录/);
	assert.match(loggedOut.antigravity.hint ?? "", /agy/);
	assert.equal(
		(loggedOut.antigravity.hint ?? "").includes("secret-token-value"),
		false,
	);

	const unsetKey = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": { kind: "missing" },
		"agy --version": exited(0, "1.5.20"),
		"agy models": exited(1, "", "GEMINI_API_KEY is not set"),
	});
	const key = await probePrograms(
		new AbortController().signal,
		unsetKey.run,
		agyEnv,
	);
	assert.equal(key.antigravity.problem, "logged-out");
	assert.equal((key.antigravity.hint ?? "").includes("GEMINI_API_KEY"), false);

	const empty = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": { kind: "missing" },
		"agy --version": exited(0, "1.5.20"),
		"agy models": exited(0, "no models here\n"),
	});
	const unknown = await probePrograms(
		new AbortController().signal,
		empty.run,
		agyEnv,
	);
	assert.equal(unknown.antigravity.installed, true);
	assert.equal(unknown.antigravity.loggedIn, false);
	assert.equal(unknown.antigravity.problem, "login-unknown");

	const missing = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"agent --version": { kind: "missing" },
		"agy --version": { kind: "missing" },
	});
	const absent = await probePrograms(
		new AbortController().signal,
		missing.run,
		emptyPathEnv,
	);
	assert.equal(absent.antigravity.installed, false);
	assert.equal(absent.antigravity.problem, "missing");
	assert.equal(absent.codex.problem, "missing");
	assert.equal(absent.cursor.problem, "missing");
});

test("Please sign in stays unknown for Codex and logs Antigravity out", async () => {
	const { run } = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": exited(
			1,
			"",
			"Please sign in to view available models",
		),
		"agent --version": { kind: "missing" },
		"agy --version": exited(0, "1.5.20"),
		"agy models": exited(1, "", "Please sign in to view available models"),
	});
	const programs = await probePrograms(
		new AbortController().signal,
		run,
		agyEnv,
	);
	assert.equal(programs.codex.problem, "login-unknown");
	assert.equal(programs.antigravity.problem, "logged-out");
});

const shell = (path: string, body: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	chmodSync(path, 0o755);
};

const readLog = (path: string) =>
	existsSync(path) ? readFileSync(path, "utf8") : "";

test("Cursor uses cursor-agent when Grok's agent is earlier on PATH", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-path-"));
	const workspace = join(root, "work");
	const grokBin = join(root, ".grok", "bin");
	const localBin = join(root, ".local", "bin");
	const grokLog = join(root, "grok.log");
	const cursorLog = join(root, "cursor.log");
	mkdirSync(workspace);
	shell(
		join(grokBin, "agent"),
		`printf '%s\\n' "$*" >> '${grokLog}'
printf '%s\\n' 'Not logged in'
exit 0`,
	);
	const cursorBody = `printf '%s\\n' "$*" >> '${cursorLog}'
if [ "$1" = "--version" ]; then printf '%s\\n' '2026.12.01'; exit 0; fi
printf '%s\\n' 'Logged in as cursor'
exit 0`;
	shell(join(localBin, "agent"), cursorBody);
	shell(join(localBin, "cursor-agent"), cursorBody);
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: `${grokBin}${delimiter}${localBin}` },
			},
		);
		assert.equal(programs.cursor.loggedIn, true);
		assert.equal(programs.cursor.hint, null);
		assert.match(readLog(cursorLog), /status/);
		assert.equal(readLog(grokLog), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Cursor is missing when the only agent is Grok's", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-grok-"));
	const workspace = join(root, "work");
	const grokBin = join(root, ".grok", "bin");
	const grokLog = join(root, "grok.log");
	mkdirSync(workspace);
	shell(
		join(grokBin, "agent"),
		`printf '%s\\n' "$*" >> '${grokLog}'
printf '%s\\n' 'Logged in as grok'
exit 0`,
	);
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: grokBin },
			},
		);
		assert.equal(programs.cursor.installed, false);
		assert.equal(programs.cursor.problem, "missing");
		assert.equal(readLog(grokLog), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a Grok agent linked outside .grok is still not Cursor", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-link-"));
	const workspace = join(root, "work");
	const grokBin = join(root, ".grok", "bin");
	const realBin = join(root, "grok-real");
	const grokLog = join(root, "grok.log");
	mkdirSync(workspace);
	shell(
		join(realBin, "agent"),
		`printf '%s\\n' "$*" >> '${grokLog}'
printf '%s\\n' 'Logged in as grok'
exit 0`,
	);
	mkdirSync(grokBin, { recursive: true });
	symlinkSync(join(realBin, "agent"), join(grokBin, "agent"));
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: grokBin },
			},
		);
		assert.equal(programs.cursor.installed, false);
		assert.equal(programs.cursor.problem, "missing");
		assert.equal(readLog(grokLog), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a logged-out cursor-agent tells the user to run cursor-agent login", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-login-name-"));
	const workspace = join(root, "work");
	const grokBin = join(root, ".grok", "bin");
	const localBin = join(root, ".local", "bin");
	mkdirSync(workspace);
	shell(join(grokBin, "agent"), "exit 0");
	shell(join(localBin, "cursor-agent"), "exit 0");
	const run: ProbeCommand = async ({ command, args }) => {
		if (command.includes(join(".grok", "bin"))) return { kind: "timeout" };
		if (
			command.endsWith(join("bin", "cursor-agent")) &&
			args[0] === "--version"
		) {
			return exited(0, "2026.12.01\n");
		}
		if (command.endsWith(join("bin", "cursor-agent")) && args[0] === "status") {
			return exited(1, "Not logged in\n");
		}
		return { kind: "missing" };
	};
	try {
		const programs = await probePrograms(new AbortController().signal, run, {
			workspacesRoot: workspace,
			env: { PATH: `${grokBin}${delimiter}${localBin}` },
		});
		assert.equal(programs.cursor.installed, true);
		assert.equal(programs.cursor.loggedIn, false);
		assert.equal(programs.cursor.problem, "logged-out");
		assert.equal(
			programs.cursor.hint,
			"Cursor 还没登录。请在这台电脑上运行 cursor-agent login，然后再重新连接。",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a cursor-agent status timeout names cursor-agent, not Grok's agent", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-timeout-name-"));
	const workspace = join(root, "work");
	const grokBin = join(root, ".grok", "bin");
	const localBin = join(root, ".local", "bin");
	mkdirSync(workspace);
	shell(join(grokBin, "agent"), "exit 0");
	shell(join(localBin, "cursor-agent"), "exit 0");
	const calls: string[] = [];
	const run: ProbeCommand = async ({ command, args }) => {
		const line = [command, ...args].join(" ");
		calls.push(line);
		if (line.includes(`${join(".grok", "bin")}`)) return { kind: "timeout" };
		if (
			command.endsWith(join("bin", "cursor-agent")) &&
			args[0] === "--version"
		) {
			return exited(0, "2026.12.01\n");
		}
		if (command.endsWith(join("bin", "cursor-agent")) && args[0] === "status") {
			return { kind: "timeout" };
		}
		return { kind: "missing" };
	};
	try {
		const programs = await probePrograms(new AbortController().signal, run, {
			workspacesRoot: workspace,
			env: { PATH: `${grokBin}${delimiter}${localBin}` },
		});
		assert.equal(programs.cursor.installed, true);
		assert.equal(programs.cursor.problem, "timeout");
		assert.equal(programs.cursor.loggedIn, false);
		assert.match(programs.cursor.hint ?? "", /cursor-agent status/);
		assert.equal((programs.cursor.hint ?? "").includes("命令 agent"), false);
		assert.equal(
			calls.some((call) => call.includes(join(".grok", "bin"))),
			false,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Cursor stays ready when only Cursor's agent is on PATH", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-only-"));
	const workspace = join(root, "work");
	const localBin = join(root, ".local", "bin");
	const cursorLog = join(root, "cursor.log");
	mkdirSync(workspace);
	shell(
		join(localBin, "agent"),
		`printf '%s\\n' "$*" >> '${cursorLog}'
if [ "$1" = "--version" ]; then printf '%s\\n' '2026.12.01'; exit 0; fi
printf '%s\\n' 'Logged in as cursor'
exit 0`,
	);
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: localBin },
			},
		);
		assert.equal(programs.cursor.loggedIn, true);
		assert.equal(programs.cursor.hint, null);
		assert.match(readLog(cursorLog), /status/);
		assert.equal(readLog(cursorLog).includes(".grok"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Cursor skips Grok's agent even when workspacesRoot is omitted", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-no-root-"));
	const grokBin = join(root, ".grok", "bin");
	const grokLog = join(root, "grok.log");
	shell(
		join(grokBin, "agent"),
		`printf '%s\\n' "$*" >> '${grokLog}'
printf '%s\\n' 'Logged in as grok'
exit 0`,
	);
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				env: { PATH: grokBin },
			},
		);
		assert.equal(programs.cursor.installed, false);
		assert.equal(programs.cursor.problem, "missing");
		assert.equal(readLog(grokLog), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const nodeProgram = (path: string, body: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
	chmodSync(path, 0o755);
};

const hangOnOpenStdout = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const arg = process.argv[2];
if (arg === "--version") {
	process.stdout.write("2026.12.01-2cce722\\n");
	process.exit(0);
}
if (arg === "status") {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		stdio: "inherit",
		detached: true,
	});
	child.unref();
	if (process.env.HOLD_PID) writeFileSync(process.env.HOLD_PID, String(child.pid));
	process.stdout.write("Logged in as person@example.com\\n");
	process.exit(0);
}
process.exit(1);
`;

const hangWithoutTerminal = `
const arg = process.argv[2];
if (arg === "--version") {
	process.stdout.write("2026.12.01-2cce722\\n");
	process.exit(0);
}
if (arg === "status") {
	if (!process.stdin.isTTY) {
		setInterval(() => {}, 1000);
		return;
	}
	process.stdout.write("Logged in as person@example.com\\n");
	process.exit(0);
}
process.exit(1);
`;

const grokOutside = `
const { appendFileSync } = require("node:fs");
const arg = process.argv[2];
if (process.env.GROK_LOG) appendFileSync(process.env.GROK_LOG, arg + "\\n");
if (arg === "--version") {
	process.stdout.write("grok 1.0.70 (f50904eaee6c) [stable]\\n");
	process.exit(0);
}
if (arg === "status") {
	setInterval(() => {}, 1000);
	return;
}
process.exit(1);
`;

const cursorStatus = `
const { appendFileSync } = require("node:fs");
const arg = process.argv[2];
if (process.env.CURSOR_LOG) appendFileSync(process.env.CURSOR_LOG, arg + "\\n");
if (arg === "--version") {
	process.stdout.write("2026.12.01-2cce722\\n");
	process.exit(0);
}
if (arg === "status") {
	process.stdout.write("Logged in as person@example.com\\n");
	process.exit(0);
}
process.exit(1);
`;

const readyCursor = async (
	label: string,
	arrange: (root: string) => {
		env: NodeJS.ProcessEnv;
		cleanup?: () => void;
	},
) => {
	const root = mkdtempSync(join(tmp, `pupa-cursor-${label}-`));
	const workspace = join(root, "work");
	mkdirSync(workspace);
	const arranged = arrange(root);
	const started = Date.now();
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: arranged.env,
			},
		);
		assert.equal(programs.cursor.loggedIn, true);
		assert.equal(programs.cursor.hint, null);
		assert.equal(programs.cursor.problem, undefined);
		assert.ok(Date.now() - started < 6_000);
	} finally {
		arranged.cleanup?.();
		rmSync(root, { recursive: true, force: true });
	}
};

test("Cursor status is ready when the process exits and a child keeps stdout open", async () => {
	const pidFile = join(tmp, `pupa-hold-${process.pid}.pid`);
	rmSync(pidFile, { force: true });
	try {
		await readyCursor("hold-stdout", (root) => {
			const bin = join(root, "bin");
			nodeProgram(join(bin, "agent"), hangOnOpenStdout);
			return { env: { PATH: bin, HOLD_PID: pidFile } };
		});
	} finally {
		if (existsSync(pidFile)) {
			const pid = Number(readFileSync(pidFile, "utf8"));
			if (Number.isInteger(pid)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
			rmSync(pidFile, { force: true });
		}
	}
});

test("Cursor status is ready when it exits on a terminal and hangs otherwise", async () => {
	await readyCursor("tty-status", (root) => {
		const bin = join(root, "bin");
		nodeProgram(join(bin, "agent"), hangWithoutTerminal);
		return { env: { PATH: bin } };
	});
});

test("Cursor uses a later agent when the first agent outside .grok is Grok", async () => {
	await readyCursor("grok-outside", (root) => {
		const grokBin = join(root, "grok-bin");
		const cursorBin = join(root, "cursor-bin");
		const grokLog = join(root, "grok.log");
		const cursorLog = join(root, "cursor.log");
		nodeProgram(join(grokBin, "agent"), grokOutside);
		nodeProgram(join(cursorBin, "agent"), cursorStatus);
		return {
			env: {
				PATH: `${grokBin}${delimiter}${cursorBin}`,
				GROK_LOG: grokLog,
				CURSOR_LOG: cursorLog,
			},
			cleanup: () => {
				assert.equal(readLog(grokLog).includes("status"), false);
				assert.match(readLog(cursorLog), /status/);
			},
		};
	});
});

test("Cursor is missing when the only agent outside .grok is Grok", async () => {
	const root = mkdtempSync(join(tmp, "pupa-cursor-only-grok-"));
	const workspace = join(root, "work");
	const grokBin = join(root, "grok-bin");
	const grokLog = join(root, "grok.log");
	mkdirSync(workspace);
	nodeProgram(join(grokBin, "agent"), grokOutside);
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: grokBin, GROK_LOG: grokLog },
			},
		);
		assert.equal(programs.cursor.installed, false);
		assert.equal(programs.cursor.problem, "missing");
		assert.equal(readLog(grokLog).includes("status"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Cursor uses the installed cursor-agent when PATH has no cursor-agent and only Grok's agent", async () => {
	await readyCursor("install-dir", (root) => {
		const grokBin = join(root, "grok-bin");
		const grokLog = join(root, "grok.log");
		const cursorLog = join(root, "cursor.log");
		const installed = join(
			root,
			".local",
			"share",
			"cursor-agent",
			"versions",
			"2026.12.01-2cce722",
			"cursor-agent",
		);
		nodeProgram(join(grokBin, "agent"), grokOutside);
		nodeProgram(installed, cursorStatus);
		return {
			env: {
				PATH: grokBin,
				HOME: root,
				GROK_LOG: grokLog,
				CURSOR_LOG: cursorLog,
			},
			cleanup: () => {
				assert.equal(readLog(grokLog).includes("status"), false);
				assert.match(readLog(cursorLog), /status/);
			},
		};
	});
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
