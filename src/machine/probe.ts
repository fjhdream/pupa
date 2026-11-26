import { spawn } from "node:child_process";
import { envWithSafePath, lookupCommand } from "../server/runners/command.ts";
import { confineRuntimeDir } from "../server/runners/confine.ts";
import type { MachineProgramsReport, ProgramProbe } from "../shared/api.ts";
import { type RunnerKind, runnerOrder } from "../shared/events.ts";

const versionTimeoutMs = 8_000;
const authTimeoutMs = 12_000;
const outputLimit = 8_000;

export class ProbeAbortedError extends Error {
	override name = "ProbeAbortedError";
}

export type ProbeOutcome =
	| { kind: "missing" }
	| { kind: "timeout" }
	| { kind: "aborted" }
	| { kind: "exited"; code: number | null; stdout: string; stderr: string };

export type ProbeCommand = (options: {
	command: string;
	args: readonly string[];
	timeoutMs: number;
	signal: AbortSignal;
	env?: NodeJS.ProcessEnv;
}) => Promise<ProbeOutcome>;

type Spec = {
	command: string;
	versionArgs: readonly string[];
	authArgs: readonly string[];
};

// Each check is the same binary the runner later executes. Login is the CLI's
// own status command, read locally: we do not start a model session.
const specs = {
	"claude-code": {
		command: "claude",
		versionArgs: ["--version"],
		authArgs: ["auth", "status"],
	},
	codex: {
		command: "codex",
		versionArgs: ["--version"],
		authArgs: ["login", "status"],
	},
	cursor: {
		command: "agent",
		versionArgs: ["--version"],
		authArgs: ["status"],
	},
} as const satisfies Record<RunnerKind, Spec>;

// 2.1.259 accepts `--permission-prompts`. 2.1.295 makes a failed
// confinement hook block the tool instead of letting it through.
const minimumClaudeVersion = [2, 1, 295] as const;

const versionNumbers = (text: string): [number, number, number] | undefined => {
	const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
	if (match === null) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
};

const claudeVersionSupported = (text: string) => {
	const found = versionNumbers(text);
	if (found === undefined) return false;
	for (let index = 0; index < minimumClaudeVersion.length; index += 1) {
		const part = found[index] ?? 0;
		const minimum = minimumClaudeVersion[index] ?? 0;
		if (part !== minimum) return part > minimum;
	}
	return true;
};

const hints = {
	"claude-code": {
		missing: "没有安装 Claude Code。请先安装，然后重新连接这台机器。",
		login: "Claude Code 还没登录。请在这台电脑上登录后再重新连接。",
		unknown:
			"没能确认 Claude Code 是否已登录。请先登录，然后重新连接这台机器。",
		timeout:
			"检查 Claude Code 超时了。请确认命令 claude 能直接运行，然后重新连接。",
		broken:
			"Claude Code 没有正常响应。请确认命令 claude 能直接运行，然后重新连接。",
	},
	codex: {
		missing: "没有安装 Codex。请先安装 Codex CLI，然后重新连接这台机器。",
		login: "Codex 还没登录。请在这台电脑上运行 codex login，然后再重新连接。",
		unknown: "没能确认 Codex 是否已登录。请先登录，然后重新连接这台机器。",
		timeout: "检查 Codex 超时了。请确认命令 codex 能直接运行，然后重新连接。",
		broken: "Codex 没有正常响应。请确认命令 codex 能直接运行，然后重新连接。",
	},
	cursor: {
		missing:
			"没有安装 Cursor。请先安装 Cursor CLI（命令 agent），然后重新连接这台机器。",
		login: "Cursor 还没登录。请在这台电脑上运行 agent login，然后再重新连接。",
		unknown: "没能确认 Cursor 是否已登录。请先登录，然后重新连接这台机器。",
		timeout: "检查 Cursor 超时了。请确认命令 agent 能直接运行，然后重新连接。",
		broken: "Cursor 没有正常响应。请确认命令 agent 能直接运行，然后重新连接。",
	},
} as const satisfies Record<
	RunnerKind,
	{
		missing: string;
		login: string;
		unknown: string;
		timeout: string;
		broken: string;
	}
>;

const outdatedClaude = (): ProgramProbe => ({
	installed: true,
	loggedIn: false,
	hint: "Claude Code 版本太旧。请升级到 2.1.295 或更高，然后重新连接。",
});

const insideWorkspace = (): ProgramProbe => ({
	installed: false,
	loggedIn: false,
	hint: "PATH 上先找到的 claude 在工作目录里。请把 Claude Code 装到工作目录以外，然后重新连接。",
});

const missingProbe = (runner: RunnerKind): ProgramProbe => ({
	installed: false,
	loggedIn: false,
	hint: hints[runner].missing,
});

const notReady = (
	runner: RunnerKind,
	installed: boolean,
	kind: "login" | "unknown" | "timeout" | "broken",
): ProgramProbe => ({
	installed,
	loggedIn: false,
	hint: hints[runner][kind],
});

const textOf = (outcome: Extract<ProbeOutcome, { kind: "exited" }>) =>
	`${outcome.stdout}\n${outcome.stderr}`;

const jsonObjects = (text: string): unknown[] => {
	const found: unknown[] = [];
	const whole = text.trim();
	if (whole.startsWith("{")) {
		try {
			found.push(JSON.parse(whole));
		} catch {
			// A later line may still be JSON.
		}
	}
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{") || trimmed === whole) continue;
		try {
			found.push(JSON.parse(trimmed));
		} catch {
			// Ignore log lines that only look like JSON.
		}
	}
	return found;
};

const loggedInField = (text: string): boolean | undefined => {
	for (const value of jsonObjects(text)) {
		if (
			typeof value === "object" &&
			value !== null &&
			"loggedIn" in value &&
			typeof value.loggedIn === "boolean"
		) {
			return value.loggedIn;
		}
	}
	return undefined;
};

const loginSignal = (
	outcome: Extract<ProbeOutcome, { kind: "exited" }>,
): "yes" | "no" | "unknown" => {
	const text = textOf(outcome);
	const loggedIn = loggedInField(text);
	if (loggedIn !== undefined) return loggedIn ? "yes" : "no";
	if (
		/not logged in|not authenticated|login required|authentication required/i.test(
			text,
		)
	) {
		return "no";
	}
	if (outcome.code === 0 && /logged in/i.test(text)) return "yes";
	return "unknown";
};

const looksInstalled = (outcome: Extract<ProbeOutcome, { kind: "exited" }>) => {
	if (outcome.code === 0) return true;
	const text = textOf(outcome);
	if (/not found|enoent|no such file/i.test(text) || outcome.code === 127) {
		return false;
	}
	return /\d+\.\d+/.test(text);
};

const stopChild = (child: ReturnType<typeof spawn>) => {
	if (child.pid === undefined) {
		child.kill("SIGTERM");
		return;
	}
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		child.kill("SIGTERM");
	}
};

export const runProbeCommand: ProbeCommand = ({
	command,
	args,
	timeoutMs,
	signal,
	env,
}) =>
	new Promise((resolve) => {
		if (signal.aborted) {
			resolve({ kind: "aborted" });
			return;
		}
		const child = spawn(command, [...args], {
			stdio: ["ignore", "pipe", "pipe"],
			env: env ?? process.env,
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (outcome: ProbeOutcome) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			resolve(outcome);
		};
		const onAbort = () => {
			stopChild(child);
			finish({ kind: "aborted" });
		};
		const timer = setTimeout(() => {
			stopChild(child);
			finish({ kind: "timeout" });
		}, timeoutMs);
		signal.addEventListener("abort", onAbort, { once: true });
		child.once("error", (error) => {
			const missing =
				"code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
			finish(
				missing
					? { kind: "missing" }
					: {
							kind: "exited",
							code: null,
							stdout: "",
							stderr: error.message,
						},
			);
		});
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout = (stdout + chunk).slice(-outputLimit);
		});
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-outputLimit);
		});
		child.once("close", (code) => {
			finish({ kind: "exited", code, stdout, stderr });
		});
	});

const runChecked = async (
	run: ProbeCommand,
	command: string,
	args: readonly string[],
	timeoutMs: number,
	signal: AbortSignal,
	env?: NodeJS.ProcessEnv,
): Promise<Exclude<ProbeOutcome, { kind: "aborted" }>> => {
	if (signal.aborted) throw new ProbeAbortedError();
	const outcome = await run({ command, args, timeoutMs, signal, env });
	if (outcome.kind === "aborted") throw new ProbeAbortedError();
	if (signal.aborted) throw new ProbeAbortedError();
	return outcome;
};

const claudeCommand = (
	workspaceDir: string | undefined,
	env: NodeJS.ProcessEnv,
): { command: string } | ProgramProbe => {
	if (workspaceDir === undefined) return { command: "claude" };
	const looked = lookupCommand("claude", workspaceDir, env, [
		workspaceDir,
		confineRuntimeDir(),
	]);
	if (looked.kind === "found") return { command: looked.path };
	return looked.kind === "blocked"
		? insideWorkspace()
		: missingProbe("claude-code");
};

const probeOne = async (
	runner: RunnerKind,
	run: ProbeCommand,
	signal: AbortSignal,
	workspaceDir: string | undefined,
	env: NodeJS.ProcessEnv,
): Promise<ProgramProbe> => {
	const spec = specs[runner];
	let command: string = spec.command;
	let spawnEnv: NodeJS.ProcessEnv | undefined;
	if (runner === "claude-code") {
		const resolved = claudeCommand(workspaceDir, env);
		if (!("command" in resolved)) return resolved;
		command = resolved.command;
		if (workspaceDir !== undefined) {
			spawnEnv = envWithSafePath(env, workspaceDir, [
				workspaceDir,
				confineRuntimeDir(),
			]);
		}
	}
	const version = await runChecked(
		run,
		command,
		spec.versionArgs,
		versionTimeoutMs,
		signal,
		spawnEnv,
	);
	if (version.kind === "missing") return missingProbe(runner);
	if (version.kind === "timeout") return notReady(runner, false, "timeout");
	if (!looksInstalled(version)) {
		return /not found|enoent|no such file/i.test(textOf(version)) ||
			version.code === 127
			? missingProbe(runner)
			: notReady(runner, true, "broken");
	}
	if (runner === "claude-code" && !claudeVersionSupported(textOf(version))) {
		return outdatedClaude();
	}
	const auth = await runChecked(
		run,
		command,
		spec.authArgs,
		authTimeoutMs,
		signal,
		spawnEnv,
	);
	if (auth.kind === "missing") return missingProbe(runner);
	if (auth.kind === "timeout") return notReady(runner, true, "timeout");
	const signalOf = loginSignal(auth);
	if (signalOf === "yes") {
		return { installed: true, loggedIn: true, hint: null };
	}
	if (signalOf === "no") return notReady(runner, true, "login");
	return notReady(runner, true, "unknown");
};

export const probePrograms = async (
	signal: AbortSignal,
	run: ProbeCommand = runProbeCommand,
	options?: { workspaceDir?: string; env?: NodeJS.ProcessEnv },
): Promise<MachineProgramsReport["programs"]> => {
	const programs: MachineProgramsReport["programs"] = {
		"claude-code": missingProbe("claude-code"),
		codex: missingProbe("codex"),
		cursor: missingProbe("cursor"),
	};
	const env = options?.env ?? process.env;
	await Promise.all(
		runnerOrder.map(async (runner) => {
			programs[runner] = await probeOne(
				runner,
				run,
				signal,
				options?.workspaceDir,
				env,
			);
		}),
	);
	return programs;
};
