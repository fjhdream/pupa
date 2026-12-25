import { spawn } from "node:child_process";
import { z } from "zod";
import {
	type ProbeProblem,
	type RunnerKind,
	reportedModelsFor,
	runnerOrder,
} from "../../packages/contract/src/events.ts";
import type {
	MachineProgramsReport,
	ProgramProbe,
} from "../../packages/contract/src/machine-api.ts";
import { claudeVersionSupported } from "../runtime/runners/claude-version.ts";
import {
	envWithSafePath,
	lookupCommand,
	spawnTarget,
	stopChild,
	withoutNodeStartup,
} from "../runtime/runners/command.ts";
import {
	blockedLaunchRoots,
	confineRuntimeDir,
} from "../runtime/runners/confine.ts";

const versionTimeoutMs = 8_000;
const authTimeoutMs = 12_000;
const outputLimit = 8_000;
const lateOutputMs = 500;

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
	cwd?: string;
	blocked?: readonly string[];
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
		command: "grok",
		versionArgs: ["--version"],
		authArgs: ["models"],
	},
	antigravity: {
		command: "agy",
		versionArgs: ["--version"],
		authArgs: ["models"],
	},
} as const satisfies Record<RunnerKind, Spec>;

const hints = {
	"claude-code": {
		missing: "没有安装 Claude Code。请先安装，然后重新连接这台机器。",
		login: "Claude Code 还没登录。请在这台电脑上登录后再重新连接。",
		unknown:
			"没能确认 Claude Code 是否已登录。请先登录，然后重新连接这台机器。",
		broken:
			"Claude Code 没有正常响应。请确认命令 claude 能直接运行，然后重新连接。",
	},
	codex: {
		missing: "没有安装 Codex。请先安装 Codex CLI，然后重新连接这台机器。",
		login: "Codex 还没登录。请在这台电脑上运行 codex login，然后再重新连接。",
		unknown: "没能确认 Codex 是否已登录。请先登录，然后重新连接这台机器。",
		broken: "Codex 没有正常响应。请确认命令 codex 能直接运行，然后重新连接。",
	},
	cursor: {
		missing:
			"没有安装 Grok CLI。请先安装 Grok CLI（命令 grok），然后重新连接这台机器。",
		login: "Grok CLI 还没登录。请在这台电脑上运行 grok login，然后再重新连接。",
		unknown: "没能确认 Grok CLI 是否已登录。请先登录，然后重新连接这台机器。",
		broken: "Grok CLI 没有正常响应。请确认命令 grok 能直接运行，然后重新连接。",
	},
	antigravity: {
		missing:
			"没有安装 Antigravity CLI。请先安装 Antigravity CLI（命令 agy），然后重新连接这台机器。",
		login:
			"Antigravity CLI 还没登录。请在这台电脑上运行 agy 完成登录，然后再重新连接。Gemini API key 或 ADC 留在这台电脑上，Pupa 不收集。",
		unknown:
			"没能确认 Antigravity CLI 是否已登录。请先登录，然后重新连接这台机器。",
		broken:
			"Antigravity CLI 没有正常响应。请确认命令 agy 能直接运行，然后重新连接。",
	},
} as const satisfies Record<
	RunnerKind,
	{
		missing: string;
		login: string;
		unknown: string;
		broken: string;
	}
>;

const programTitle = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Grok CLI",
	antigravity: "Antigravity CLI",
} as const satisfies Record<RunnerKind, string>;

// The login check, not `--version`. A timeout after version succeeded means
// this command did not exit. Reconnecting the computer does not finish it.
const statusCommand = {
	"claude-code": "claude auth status",
	codex: "codex login status",
	cursor: "grok models",
	antigravity: "agy models",
} as const satisfies Record<RunnerKind, string>;

const timeoutHint = (runner: RunnerKind, installed: boolean) => {
	const program = programTitle[runner];
	if (installed) {
		return `检查 ${program} 超时了。${statusCommand[runner]} 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。`;
	}
	return `检查 ${program} 超时了。请确认命令 ${specs[runner].command} 能直接运行。`;
};

// The hints above are the wording for servers and pages before contract
// 1.2.0. Newer pages word the problem themselves.
const problemOf = {
	login: "logged-out",
	unknown: "login-unknown",
	timeout: "timeout",
	broken: "broken",
} as const satisfies Record<string, ProbeProblem>;

const outdatedClaude = (): ProgramProbe => ({
	installed: true,
	loggedIn: false,
	problem: "outdated",
	hint: "Claude Code 版本太旧。请升级到 2.1.295 或更高，然后重新连接。",
});

const insideWorkspace = (runner: RunnerKind): ProgramProbe => ({
	installed: false,
	loggedIn: false,
	problem: "inside-workspace",
	hint: `PATH 上先找到的 ${specs[runner].command} 在工作目录或 Agent 的临时目录里。请把 ${programTitle[runner]} 装到这些目录以外，然后重新连接。`,
});

const missingProbe = (runner: RunnerKind): ProgramProbe => ({
	installed: false,
	loggedIn: false,
	problem: "missing",
	hint: hints[runner].missing,
});

const notReady = (
	runner: RunnerKind,
	installed: boolean,
	kind: "login" | "unknown" | "timeout" | "broken",
): ProgramProbe => ({
	installed,
	loggedIn: false,
	problem: problemOf[kind],
	hint:
		kind === "timeout" ? timeoutHint(runner, installed) : hints[runner][kind],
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

// `grok models` exits 0 in all cases: printing "You are logged in with ..."
// when signed in, "You are using <PROVIDER>_API_KEY." with an API key, and
// "You are not authenticated." when logged out.
const grokSignal = (
	outcome: Extract<ProbeOutcome, { kind: "exited" }>,
): "yes" | "no" | "unknown" => {
	const base = loginSignal(outcome);
	if (base !== "unknown") return base;
	if (
		outcome.code === 0 &&
		/you are using [A-Z0-9_]+_API_KEY/i.test(textOf(outcome))
	) {
		return "yes";
	}
	return "unknown";
};

// `agy models` prints `slug<TAB>label` when it can list models. Exit 0 alone
// is not logged in. The sign-in sentence is specific to this CLI.
const antigravityModelRow = /^[^\t\r\n]+\t\S[^\r\n]*$/m;

const antigravitySignal = (
	outcome: Extract<ProbeOutcome, { kind: "exited" }>,
): "yes" | "no" | "unknown" => {
	if (outcome.code === 0) {
		return antigravityModelRow.test(outcome.stdout) ? "yes" : "unknown";
	}
	const text = `${outcome.stderr}\n${outcome.stdout}`;
	if (text.includes("Please sign in to view available models")) return "no";
	if (/GEMINI_API_KEY/.test(text) && /not set/i.test(text)) return "no";
	return "unknown";
};

const codexCatalog = z.object({
	models: z.array(
		z
			.object({
				slug: z.string(),
				visibility: z.literal("list"),
				priority: z.number().default(Number.MAX_SAFE_INTEGER),
			})
			.optional()
			.catch(undefined),
	),
});

function modelIds(
	runner: Exclude<RunnerKind, "claude-code">,
	stdout: string,
): string[] {
	if (runner === "codex") {
		let raw: unknown;
		try {
			raw = JSON.parse(stdout);
		} catch {
			return [];
		}
		const rows = codexCatalog.safeParse(raw).data?.models ?? [];
		return rows
			.filter((row) => row !== undefined)
			.sort((a, b) => a.priority - b.priority)
			.map((row) => row.slug);
	}
	const lines = stdout.split("\n");
	if (runner === "antigravity") {
		return lines
			.filter((line) => antigravityModelRow.test(line))
			.map((line) =>
				line
					.slice(0, line.indexOf("\t"))
					.replace(/-(low|medium|high|xhigh|max)$/, ""),
			);
	}
	const ids: string[] = [];
	for (const line of lines) {
		const row = /^(?:([*-])\s+)?(\S+)(?:\s+\(default\))?$/.exec(line.trim());
		if (row?.[2] === undefined) continue;
		if (row[1] === "*") {
			ids.unshift(row[2]);
		} else {
			ids.push(row[2]);
		}
	}
	return ids;
}

const looksInstalled = (outcome: Extract<ProbeOutcome, { kind: "exited" }>) => {
	if (outcome.code === 0) return true;
	const text = textOf(outcome);
	if (/not found|enoent|no such file/i.test(text) || outcome.code === 127) {
		return false;
	}
	return /\d+\.\d+/.test(text);
};

export const runProbeCommand: ProbeCommand = ({
	command,
	args,
	timeoutMs,
	signal,
	env,
	cwd = process.cwd(),
	blocked = [cwd],
}) =>
	new Promise((resolve) => {
		if (signal.aborted) {
			resolve({ kind: "aborted" });
			return;
		}
		const childEnv = env ?? process.env;
		const catalog = args[0] === "debug" && args[1] === "models";
		const stdoutLimit = catalog ? 2 * 1024 * 1024 : outputLimit;
		const target = spawnTarget(command, args, process.platform, {
			cwd,
			env: childEnv,
			blocked,
		});
		const child = spawn(target.command, target.args, {
			stdio: ["ignore", "pipe", "pipe"],
			cwd,
			env: childEnv,
			detached: process.platform !== "win32",
			windowsHide: true,
			windowsVerbatimArguments: target.verbatim,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let lateOutput: NodeJS.Timeout | undefined;
		const finish = (outcome: ProbeOutcome) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(lateOutput);
			signal.removeEventListener("abort", onAbort);
			child.stdout.destroy();
			child.stderr.destroy();
			resolve(outcome);
		};
		const stop = () => stopChild(child, { cwd, env: childEnv, blocked });
		const onAbort = () => {
			stop();
			finish({ kind: "aborted" });
		};
		const timer = setTimeout(() => {
			stop();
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
			stdout = (stdout + chunk.replaceAll("\r", "")).slice(-stdoutLimit);
		});
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk.replaceAll("\r", "")).slice(-outputLimit);
		});
		// The last output can arrive after the program has ended. The wait for it
		// has a limit, because a process it left behind can keep the pipes open.
		function end(code: number | null) {
			finish({ kind: "exited", code, stdout, stderr });
		}
		child.once("close", end);
		if (!catalog) {
			child.once("exit", (code) => {
				lateOutput = setTimeout(end, lateOutputMs, code);
			});
		}
	});

const blockedRootsOf = (
	workspacesRoot: string | undefined,
	blockedRoots: readonly string[] | undefined,
): readonly string[] => {
	const roots = new Set<string>([confineRuntimeDir()]);
	if (workspacesRoot !== undefined && workspacesRoot !== "") {
		for (const root of blockedLaunchRoots(workspacesRoot)) {
			roots.add(root);
		}
	}
	for (const root of blockedRoots ?? []) {
		if (root === "") continue;
		for (const item of blockedLaunchRoots(root)) {
			roots.add(item);
		}
	}
	return [...roots];
};

const resolveCommand = (
	runner: "claude-code" | "cursor" | "codex",
	cwd: string,
	blocked: readonly string[],
	hasBlockedRoots: boolean,
	env: NodeJS.ProcessEnv,
): { command: string } | ProgramProbe => {
	const name = specs[runner].command;
	if (!hasBlockedRoots) return { command: name };
	const looked = lookupCommand(name, cwd, env, blocked);
	if (looked.kind === "found") return { command: looked.path };
	return looked.kind === "blocked"
		? insideWorkspace(runner)
		: missingProbe(runner);
};

const probeOne = async (
	runner: RunnerKind,
	run: ProbeCommand,
	signal: AbortSignal,
	workspacesRoot: string | undefined,
	blockedRoots: readonly string[] | undefined,
	env: NodeJS.ProcessEnv,
): Promise<ProgramProbe> => {
	if (signal.aborted) throw new ProbeAbortedError();
	const spec = specs[runner];
	let command: string = spec.command;
	let spawnEnv: NodeJS.ProcessEnv;
	const hasBlockedRoots =
		(workspacesRoot !== undefined && workspacesRoot !== "") ||
		(blockedRoots?.some((root) => root !== "") ?? false);
	const blocked = blockedRootsOf(workspacesRoot, blockedRoots);
	const cwd = workspacesRoot ?? process.cwd();
	if (runner !== "antigravity") {
		const resolved = resolveCommand(runner, cwd, blocked, hasBlockedRoots, env);
		if (!("command" in resolved)) return resolved;
		command = resolved.command;
		const safeEnv = hasBlockedRoots ? envWithSafePath(env, cwd, blocked) : env;
		spawnEnv = runner === "claude-code" ? withoutNodeStartup(safeEnv) : safeEnv;
	} else {
		const looked = lookupCommand(command, cwd, env, [confineRuntimeDir()]);
		if (looked.kind !== "found") {
			return looked.kind === "blocked"
				? insideWorkspace("antigravity")
				: missingProbe(runner);
		}
		command = looked.path;
		spawnEnv = env;
	}
	async function check(args: readonly string[], timeoutMs: number) {
		if (signal.aborted) throw new ProbeAbortedError();
		const outcome = await run({
			command,
			args,
			timeoutMs,
			signal,
			env: spawnEnv,
			cwd,
			blocked,
		});
		if (outcome.kind === "aborted" || signal.aborted) {
			throw new ProbeAbortedError();
		}
		return outcome;
	}
	const version = await check(spec.versionArgs, versionTimeoutMs);
	if (version.kind === "missing") return missingProbe(runner);
	if (version.kind === "timeout") {
		return notReady(runner, false, "timeout");
	}
	if (!looksInstalled(version)) {
		return /not found|enoent|no such file/i.test(textOf(version)) ||
			version.code === 127
			? missingProbe(runner)
			: notReady(runner, true, "broken");
	}
	if (runner === "claude-code" && !claudeVersionSupported(textOf(version))) {
		return outdatedClaude();
	}
	const auth = await check(spec.authArgs, authTimeoutMs);
	if (auth.kind === "missing") return missingProbe(runner);
	if (auth.kind === "timeout") {
		return notReady(runner, true, "timeout");
	}
	const signalOf =
		runner === "antigravity"
			? antigravitySignal(auth)
			: runner === "cursor"
				? grokSignal(auth)
				: loginSignal(auth);
	if (signalOf === "yes") {
		const ready: ProgramProbe = { installed: true, loggedIn: true, hint: null };
		if (runner === "claude-code") return ready;
		const catalog =
			runner === "codex"
				? await check(["debug", "models"], versionTimeoutMs)
				: auth;
		if (catalog.kind !== "exited" || catalog.code !== 0) return ready;
		const models = reportedModelsFor(runner, modelIds(runner, catalog.stdout));
		return models.length === 0 ? ready : { ...ready, models };
	}
	if (signalOf === "no") {
		return notReady(runner, true, "login");
	}
	return notReady(runner, true, "unknown");
};

export const probePrograms = async (
	signal: AbortSignal,
	run: ProbeCommand = runProbeCommand,
	options?: {
		workspacesRoot?: string;
		blockedRoots?: readonly string[];
		env?: NodeJS.ProcessEnv;
	},
): Promise<MachineProgramsReport["programs"]> => {
	const programs: MachineProgramsReport["programs"] = {
		"claude-code": missingProbe("claude-code"),
		codex: missingProbe("codex"),
		cursor: missingProbe("cursor"),
		antigravity: missingProbe("antigravity"),
	};
	const env = options?.env ?? process.env;
	await Promise.all(
		runnerOrder.map(async (runner) => {
			programs[runner] = await probeOne(
				runner,
				run,
				signal,
				options?.workspacesRoot,
				options?.blockedRoots,
				env,
			);
		}),
	);
	return programs;
};
