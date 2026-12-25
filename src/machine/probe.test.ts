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

const emptyPathEnv = { env: { PATH: "" } };
const fakeAgyDir = mkdtempSync(join(tmp, "pupa-probe-agy-"));
writeFileSync(join(fakeAgyDir, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
chmodSync(join(fakeAgyDir, "agy"), 0o755);
after(() => {
	rmSync(fakeAgyDir, { recursive: true, force: true });
});
const agyEnv = { env: { PATH: fakeAgyDir } };

test("a logged-in Claude Code, a missing Codex, and a logged-out Grok CLI are reported separately", async () => {
	const { run, calls } = scripted({
		"claude --version": exited(0, "2.1.295 (Claude Code)"),
		"claude auth status": exited(
			0,
			JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
		),
		"codex --version": { kind: "missing" },
		"grok --version": exited(0, "grok 1.0.106\n"),
		"grok models": exited(
			0,
			"You are not authenticated.\nRun grok login to authenticate.\n",
		),
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		emptyPathEnv,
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
	assert.match(programs.cursor.hint ?? "", /Grok CLI/);
	assert.match(programs.cursor.hint ?? "", /grok login/);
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
		"codex debug models": { kind: "timeout" },
		"grok --version": exited(0, "1.0.106"),
		"grok models": exited(0, "Available models:\ngrok-4.7\n"),
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		emptyPathEnv,
	);

	assert.equal(programs["claude-code"].loggedIn, false);
	assert.match(programs["claude-code"].hint ?? "", /还没登录/);
	assert.equal(programs.codex.loggedIn, true);
	assert.equal(programs.codex.models, undefined);
	assert.equal(programs.cursor.loggedIn, false);
	assert.match(programs.cursor.hint ?? "", /没能确认 Grok CLI 是否已登录/);
	assert.equal(programs.cursor.problem, "login-unknown");
});

test("a Claude Code older than 2.1.295 stays not ready and is not asked to log in", async () => {
	const { run, calls } = scripted({
		"claude --version": exited(0, "2.1.294 (Claude Code)"),
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": exited(0, "Logged in using ChatGPT"),
		"codex debug models": exited(1, "", "unknown command"),
		"grok --version": exited(0, "1.0.106"),
		"grok models": exited(0, "You are logged in with grok.com.\n"),
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		emptyPathEnv,
	);

	assert.equal(programs["claude-code"].installed, true);
	assert.equal(programs["claude-code"].loggedIn, false);
	assert.match(programs["claude-code"].hint ?? "", /2\.1\.295/);
	assert.equal(programs["claude-code"].problem, "outdated");
	assert.equal(calls.includes("claude auth status"), false);
	assert.equal(programs.codex.loggedIn, true);
	assert.equal(programs.cursor.loggedIn, true);
});

test("Grok CLI is ready when grok models reports grok.com login or an API key", async () => {
	const loggedIn = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"grok --version": exited(0, "grok 1.0.106\n"),
		"grok models": exited(
			0,
			"You are logged in with grok.com.\nAvailable models:\n  - grok-4.7-build-fast\n  * grok-4.7 (default)\n  - secret-token\n",
			"  - grok-4.5\n",
		),
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		loggedIn.run,
		emptyPathEnv,
	);

	assert.deepEqual(
		loggedIn.calls.filter((call) => call.startsWith("grok ")),
		["grok --version", "grok models"],
	);
	assert.deepEqual(programs.cursor, {
		models: ["grok-4.7", "grok-4.7-build-fast"],
		installed: true,
		loggedIn: true,
		hint: null,
	});

	const apiKey = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"grok --version": exited(0, "grok 1.0.106\n"),
		"grok models": exited(
			0,
			"You are using XAI_API_KEY.\nAvailable models:\ngrok-4.7\n",
		),
		"agy --version": { kind: "missing" },
	});
	const withKey = await probePrograms(
		new AbortController().signal,
		apiKey.run,
		emptyPathEnv,
	);
	assert.deepEqual(withKey.cursor, {
		models: ["grok-4.7"],
		installed: true,
		loggedIn: true,
		hint: null,
	});
});

test("a Grok CLI models timeout stays not ready and does not ask to reconnect the computer", async () => {
	const authHung = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"grok --version": exited(0, "grok 1.0.106\n"),
		"grok models": { kind: "timeout" },
		"agy --version": { kind: "missing" },
	});
	const programs = await probePrograms(
		new AbortController().signal,
		authHung.run,
		emptyPathEnv,
	);
	assert.equal(programs.cursor.installed, true);
	assert.equal(programs.cursor.loggedIn, false);
	assert.equal(programs.cursor.problem, "timeout");
	assert.equal(
		programs.cursor.hint,
		"检查 Grok CLI 超时了。grok models 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。",
	);
	assert.equal((programs.cursor.hint ?? "").includes("重新连接"), false);
	assert.equal((programs.cursor.hint ?? "").includes("grok login"), false);

	const versionHung = scripted({
		"claude --version": { kind: "missing" },
		"codex --version": { kind: "missing" },
		"grok --version": { kind: "timeout" },
		"agy --version": { kind: "missing" },
	});
	const missed = await probePrograms(
		new AbortController().signal,
		versionHung.run,
		emptyPathEnv,
	);
	assert.equal(missed.cursor.installed, false);
	assert.equal(missed.cursor.problem, "timeout");
	assert.equal(
		missed.cursor.hint,
		"检查 Grok CLI 超时了。请确认命令 grok 能直接运行。",
	);
	assert.equal((missed.cursor.hint ?? "").includes("重新连接"), false);
	assert.equal(versionHung.calls.includes("grok models"), false);
});

test("a version timeout and an auth timeout both stay not ready", async () => {
	const { run } = scripted({
		"claude --version": { kind: "timeout" },
		"codex --version": exited(0, "codex 0.1.0"),
		"codex login status": { kind: "timeout" },
		"grok --version": exited(1, "not found"),
		"agy --version": { kind: "missing" },
	});

	const programs = await probePrograms(
		new AbortController().signal,
		run,
		emptyPathEnv,
	);

	assert.equal(programs["claude-code"].installed, false);
	assert.match(programs["claude-code"].hint ?? "", /超时/);
	assert.equal(programs.codex.installed, true);
	assert.equal(programs.codex.loggedIn, false);
	assert.match(programs.codex.hint ?? "", /超时/);
	assert.equal(programs.codex.problem, "timeout");
	assert.equal(programs.cursor.installed, false);
	assert.match(programs.cursor.hint ?? "", /没有安装 Grok CLI/);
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
		if (command === "codex" || command === "grok" || command === "agy") {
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
		if (command === "codex" || command === "grok" || command === "agy") {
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
		"grok --version": { kind: "missing" },
		"agy --version": exited(0, "1.5.20"),
		"agy models": exited(
			0,
			[
				"gemini-4-neon-high\tGemini 4 Neon (High)",
				"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
				"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
				"claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
				"grok-4.7\tWrong program",
			].join("\n"),
		),
	});
	const programs = await probePrograms(
		new AbortController().signal,
		ready.run,
		agyEnv,
	);
	assert.deepEqual(programs.antigravity, {
		models: [
			"gemini-4-neon",
			"gemini-pro-orchestrator-neon",
			"claude-opus-5-5",
		],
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
		"grok --version": { kind: "missing" },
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
		"grok --version": { kind: "missing" },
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
		"grok --version": { kind: "missing" },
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
		"grok --version": { kind: "missing" },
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
		"grok --version": { kind: "missing" },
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

test("Grok CLI under .grok/bin (direct or symlinked to downloads) is found and ready", async () => {
	const root = mkdtempSync(join(tmp, "pupa-grok-path-"));
	const workspace = join(root, "work");
	const grokBin = join(root, ".grok", "bin");
	const downloadsBin = join(root, "downloads", "grok-1.0.106");
	const directLog = join(root, "direct.log");
	const linkLog = join(root, "link.log");
	mkdirSync(workspace);
	shell(
		join(grokBin, "grok"),
		`printf '%s\\n' "$*" >> '${directLog}'
if [ "$1" = "--version" ]; then printf '%s\\n' 'grok 1.0.106'; exit 0; fi
printf '%s\\n' 'You are logged in with grok.com.'
exit 0`,
	);
	try {
		const direct = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: grokBin },
			},
		);
		assert.deepEqual(direct.cursor, {
			installed: true,
			loggedIn: true,
			hint: null,
		});
		assert.match(readLog(directLog), /models/);

		rmSync(join(grokBin, "grok"));
		shell(
			join(downloadsBin, "grok"),
			`printf '%s\\n' "$*" >> '${linkLog}'
if [ "$1" = "--version" ]; then printf '%s\\n' 'grok 1.0.106'; exit 0; fi
printf '%s\\n' 'You are using XAI_API_KEY.'
exit 0`,
		);
		symlinkSync(join(downloadsBin, "grok"), join(grokBin, "grok"));

		const linked = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: grokBin },
			},
		);
		assert.deepEqual(linked.cursor, {
			installed: true,
			loggedIn: true,
			hint: null,
		});
		assert.match(readLog(linkLog), /models/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Grok CLI reports logged-out on exit 0 unauthenticated and login-unknown without auth status", async () => {
	const root = mkdtempSync(join(tmp, "pupa-grok-auth-"));
	const workspace = join(root, "work");
	const grokBin = join(root, ".grok", "bin");
	mkdirSync(workspace);
	shell(
		join(grokBin, "grok"),
		`if [ "$1" = "--version" ]; then printf '%s\\n' 'grok 1.0.106'; exit 0; fi
printf '%s\\n' 'You are not authenticated.'
exit 0`,
	);
	try {
		const loggedOut = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: grokBin },
			},
		);
		assert.equal(loggedOut.cursor.installed, true);
		assert.equal(loggedOut.cursor.loggedIn, false);
		assert.equal(loggedOut.cursor.problem, "logged-out");
		assert.equal(
			loggedOut.cursor.hint,
			"Grok CLI 还没登录。请在这台电脑上运行 grok login，然后再重新连接。",
		);

		shell(
			join(grokBin, "grok"),
			`if [ "$1" = "--version" ]; then printf '%s\\n' 'grok 1.0.106'; exit 0; fi
printf '%s\\n' 'grok-4.7'
exit 0`,
		);
		const unknown = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: grokBin },
			},
		);
		assert.equal(unknown.cursor.installed, true);
		assert.equal(unknown.cursor.loggedIn, false);
		assert.equal(unknown.cursor.problem, "login-unknown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the probe blocks grok inside workspace or scratch and uses a safe grok outside", async () => {
	const root = mkdtempSync(join(tmp, "pupa-grok-block-"));
	const workspace = join(root, "work");
	const wsBin = join(workspace, "bin");
	const scratchBin = join(scratchDirFor(workspace), "bin");
	const grokBin = join(root, ".grok", "bin");
	const wsLog = join(root, "ws.log");
	const scratchLog = join(root, "scratch.log");
	const safeLog = join(root, "safe.log");
	mkdirSync(wsBin, { recursive: true });
	mkdirSync(scratchBin, { recursive: true });
	shell(
		join(wsBin, "grok"),
		`printf '%s\\n' "$*" >> '${wsLog}'
printf '%s\\n' 'You are logged in with grok.com.'
exit 0`,
	);
	shell(
		join(scratchBin, "grok"),
		`printf '%s\\n' "$*" >> '${scratchLog}'
printf '%s\\n' 'You are logged in with grok.com.'
exit 0`,
	);
	shell(
		join(grokBin, "grok"),
		`printf '%s\\n' "$*" >> '${safeLog}'
if [ "$1" = "--version" ]; then printf '%s\\n' 'grok 1.0.106'; exit 0; fi
printf '%s\\n' 'You are logged in with grok.com.'
exit 0`,
	);
	try {
		const wsOnly = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: wsBin },
			},
		);
		assert.equal(wsOnly.cursor.installed, false);
		assert.equal(wsOnly.cursor.loggedIn, false);
		assert.equal(wsOnly.cursor.problem, "inside-workspace");
		assert.match(wsOnly.cursor.hint ?? "", /PATH 上先找到的 grok/);
		assert.match(wsOnly.cursor.hint ?? "", /Grok CLI/);
		assert.equal(readLog(wsLog), "");

		const scratchOnly = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: scratchBin },
			},
		);
		assert.equal(scratchOnly.cursor.installed, false);
		assert.equal(scratchOnly.cursor.problem, "inside-workspace");
		assert.equal(readLog(scratchLog), "");

		const safeFallback = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: {
					PATH: `${wsBin}${delimiter}${scratchBin}${delimiter}${grokBin}`,
				},
			},
		);
		assert.deepEqual(safeFallback.cursor, {
			installed: true,
			loggedIn: true,
			hint: null,
		});
		assert.match(readLog(safeLog), /models/);
		assert.equal(readLog(wsLog), "");
		assert.equal(readLog(scratchLog), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(scratchDirFor(workspace), { recursive: true, force: true });
	}
});

const nodeProgram = (path: string, body: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
	chmodSync(path, 0o755);
};

test("Codex lists visible models by priority from a large catalog outside the workspace", async (t) => {
	const root = mkdtempSync(join(tmp, "pupa-codex-models-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "work");
	const bin = join(root, "bin");
	nodeProgram(join(workspace, "codex"), "process.exit(1)");
	nodeProgram(
		join(bin, "codex"),
		`
switch (process.argv.slice(2).join(" ")) {
	case "--version": console.log("codex-cli 0.179.0"); break;
	case "login status": console.error("Logged in using ChatGPT"); break;
	case "debug models": console.log(JSON.stringify({models: [
		{ slug: "gpt-6.2-sol", visibility: "list", priority: 3, base_instructions: "x".repeat(900_000) },
		{ slug: "gpt-5.6-sol", visibility: "hide", priority: 2 },
		{ slug: "gpt-6.3-astra", visibility: "list", priority: 1 },
		{ slug: "--flag", visibility: "list", priority: 0 }
	]})); break;
	default: process.exit(1);
}`,
	);
	const programs = await probePrograms(
		new AbortController().signal,
		undefined,
		{
			workspacesRoot: workspace,
			env: { PATH: [workspace, bin].join(delimiter) },
		},
	);
	assert.deepEqual(programs.codex.models, ["gpt-6.3-astra", "gpt-6.2-sol"]);
});

const hangOnOpenStdout = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const arg = process.argv[2];
if (arg === "--version") {
	process.stdout.write("grok 1.0.106\\n");
	process.exit(0);
}
if (arg === "models") {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		stdio: "inherit",
		detached: true,
	});
	child.unref();
	if (process.env.HOLD_PID) writeFileSync(process.env.HOLD_PID, String(child.pid));
	process.stdout.write("You are logged in with grok.com.\\n");
	process.exit(0);
}
process.exit(1);
`;

test("Grok CLI models is ready when the process exits and a child keeps stdout open", async () => {
	const root = mkdtempSync(join(tmp, "pupa-grok-hold-stdout-"));
	const workspace = join(root, "work");
	const bin = join(root, "bin");
	const pidFile = join(tmp, `pupa-hold-${process.pid}.pid`);
	mkdirSync(workspace);
	rmSync(pidFile, { force: true });
	nodeProgram(join(bin, "grok"), hangOnOpenStdout);
	const started = Date.now();
	try {
		const programs = await probePrograms(
			new AbortController().signal,
			undefined,
			{
				workspacesRoot: workspace,
				env: { PATH: bin, HOLD_PID: pidFile },
			},
		);
		assert.equal(programs.cursor.loggedIn, true);
		assert.equal(programs.cursor.hint, null);
		assert.equal(programs.cursor.problem, undefined);
		assert.ok(Date.now() - started < 6_000);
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
		rmSync(root, { recursive: true, force: true });
	}
});

test("an answer that arrives just after the program has ended counts", async (t) => {
	const root = mkdtempSync(join(tmp, "pupa-probe-late-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(
		join(root, "codex"),
		`#!/bin/sh
case "$*" in
	--version) echo "codex-cli 0.98.0" ;;
	"login status") (sleep 0.1; echo "Logged in using ChatGPT") & ;;
	"debug models") echo '{"models":[]}' ;;
esac
`,
		{ mode: 0o755 },
	);
	const { codex } = await probePrograms(
		new AbortController().signal,
		undefined,
		{ env: { PATH: [root, "/usr/bin", "/bin"].join(delimiter) } },
	);
	assert.deepEqual(codex, { installed: true, loggedIn: true, hint: null });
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
