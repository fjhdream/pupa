import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
	type CheckOutcome,
	checkRunLimits,
} from "../../packages/contract/src/checks.ts";
import type { CheckId } from "../../packages/contract/src/ids.ts";
import type { RunPermissions } from "../../packages/contract/src/permissions.ts";
import { envWithSafePath, withoutNodeStartup } from "./runners/command.ts";
import {
	agentEnvironment,
	blockedLaunchRoots,
	hiddenFromCommands,
	scratchDirFor,
} from "./runners/confine.ts";
import { workspaceScrubber } from "./runners/scrub.ts";
import type { ExecutionWorkspace } from "./workspace.ts";

// A check runs the command a person agreed to, in the delivery's workspace.
// It gets what the agent's own shell commands get and nothing more: the
// command variables, the agent's allowed environment, a PATH that skips every
// directory the agent can write, and no credentials. A command the room runs
// is never one an agent wrote and ran by itself.
export function checkEnvironment(
	env: NodeJS.ProcessEnv,
	{
		rootPath,
		scratchDir = scratchDirFor(rootPath),
		allowEnv = [],
	}: {
		rootPath: string;
		scratchDir?: string;
		allowEnv?: readonly string[];
	},
): NodeJS.ProcessEnv {
	const base = agentEnvironment(env, scratchDir);
	const hidden = new Set(hiddenFromCommands(base, allowEnv));
	const kept = Object.fromEntries(
		Object.entries(base).filter(([name]) => !hidden.has(name)),
	);
	return envWithSafePath(
		withoutNodeStartup(kept),
		rootPath,
		blockedLaunchRoots(rootPath, scratchDir),
	);
}

// Keep the start and the end of the output: a failing command names what it
// wanted at the top and what it got at the bottom.
export function clipOutput(
	text: string,
	limit: number = checkRunLimits.excerpt,
): string {
	if (text.length <= limit) return text;
	const half = Math.floor((limit - 1) / 2);
	const dropped = text.length - half * 2;
	return `${text.slice(0, half)}\n… 省略 ${dropped} 个字符 …\n${text.slice(-half)}`;
}

// Only the Claude Code permissions name environment variables an agent may
// read. Another runner's checks see the command variables and nothing else.
export function allowedEnvOf(
	permissions: RunPermissions | undefined,
): readonly string[] {
	if (permissions === undefined) return [];
	return "allowEnv" in permissions ? permissions.allowEnv : [];
}

export interface AgreedCheck {
	id: CheckId;
	command: string;
}

// Runs the checks a room agreed to, oldest first, until they are done or the
// run's whole budget is gone. A check that never starts is reported as
// nothing, so the room keeps showing what it last knew instead of a guess.
export async function runAgreedChecks({
	checks,
	workspace,
	allowEnv = [],
	env = process.env,
	signal,
	timeoutMs = checkRunLimits.timeoutMs,
	totalMs = checkRunLimits.totalMs,
	now = () => Date.now(),
}: {
	checks: readonly AgreedCheck[];
	workspace: Pick<
		ExecutionWorkspace,
		"rootPath" | "scratchDir" | "redactRoots"
	>;
	allowEnv?: readonly string[];
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
	totalMs?: number;
	now?: () => number;
}): Promise<Array<{ checkId: CheckId; outcome: CheckOutcome }>> {
	const startedAt = now();
	const outcomes: Array<{ checkId: CheckId; outcome: CheckOutcome }> = [];
	for (const check of checks) {
		if (signal?.aborted === true) break;
		const left = totalMs - (now() - startedAt);
		if (left <= 0) break;
		const outcome = await runCheckCommand({
			command: check.command,
			rootPath: workspace.rootPath,
			scratchDir: workspace.scratchDir,
			redactRoots: workspace.redactRoots,
			allowEnv,
			env,
			...(signal === undefined ? {} : { signal }),
			timeoutMs: Math.min(timeoutMs, left),
			now,
		});
		outcomes.push({ checkId: check.id, outcome });
	}
	return outcomes;
}

// Keeps the start and the end of what a command prints, without holding the
// middle. A build or a test suite says why it failed on its last lines, so
// dropping every chunk after the first ones would drop the answer.
export function outputSink(limit: number) {
	const half = Math.max(1, Math.floor((limit - 1) / 2));
	let head = "";
	let tail = "";
	let dropped = 0;
	return {
		push(text: string) {
			let rest = text;
			if (head.length < half) {
				const room = half - head.length;
				head += rest.slice(0, room);
				rest = rest.slice(room);
			}
			if (rest === "") return;
			tail += rest;
			if (tail.length > half) {
				dropped += tail.length - half;
				tail = tail.slice(-half);
			}
		},
		text(): string {
			if (dropped === 0) return `${head}${tail}`;
			return `${head}\n… 省略 ${dropped} 个字符 …\n${tail}`;
		},
	};
}

export interface CheckCommandOptions {
	command: string;
	rootPath: string;
	scratchDir?: string;
	allowEnv?: readonly string[];
	redactRoots?: readonly string[];
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
	now?: () => number;
}

// Runs one check and reports what happened. It never throws: a command that
// cannot start is a failing check, not a failing run.
export async function runCheckCommand({
	command,
	rootPath,
	scratchDir = scratchDirFor(rootPath),
	allowEnv = [],
	redactRoots = [],
	env = process.env,
	signal,
	timeoutMs = checkRunLimits.timeoutMs,
	now = () => Date.now(),
}: CheckCommandOptions): Promise<CheckOutcome> {
	const startedAt = now();
	const scrub = workspaceScrubber([rootPath, scratchDir, ...redactRoots]);
	function finish(
		exitCode: number | null,
		output: string,
		note?: string,
	): CheckOutcome {
		return {
			status: exitCode === 0 ? "passed" : "failed",
			exitCode,
			excerpt: clipOutput(
				scrub([note, output.trim()].filter(Boolean).join("\n").trim()),
			),
			durationMs: Math.max(0, now() - startedAt),
		};
	}
	return await new Promise<CheckOutcome>((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("/bin/sh", ["-c", command], {
				cwd: rootPath,
				env: checkEnvironment(env, { rootPath, scratchDir, allowEnv }),
				stdio: ["ignore", "pipe", "pipe"],
				// Its own process group, so stopping the check stops what the
				// command started. A command's child holds the output pipe open,
				// and signalling the shell alone would leave the check waiting
				// for it, past every budget.
				detached: true,
			});
		} catch (error) {
			resolve(finish(null, String(error), "命令没能启动。"));
			return;
		}
		const sink = outputSink(checkRunLimits.excerpt);
		function keep(chunk: Buffer) {
			sink.push(chunk.toString("utf8"));
		}
		child.stdout?.on("data", keep);
		child.stderr?.on("data", keep);
		let note: string | undefined;
		let killer: NodeJS.Timeout | undefined;
		function signalGroup(signal: NodeJS.Signals) {
			const pid = child.pid;
			try {
				if (pid === undefined) {
					child.kill(signal);
				} else {
					process.kill(-pid, signal);
				}
			} catch {
				// Gone already, or never started.
			}
		}
		function stop(why: string) {
			note ??= why;
			signalGroup("SIGTERM");
			killer = setTimeout(() => signalGroup("SIGKILL"), 2_000);
			killer.unref?.();
		}
		const timer = setTimeout(
			() => stop(`命令超过 ${Math.round(timeoutMs / 1000)} 秒，已经停掉。`),
			timeoutMs,
		);
		timer.unref?.();
		function onAbort() {
			stop("这次运行被取消了，检查没跑完。");
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		function groupAlive(): boolean {
			const pid = child.pid;
			if (pid === undefined) return false;
			try {
				process.kill(-pid, 0);
				return true;
			} catch {
				return false;
			}
		}
		// A command we stopped is not over when its shell closes: a child that
		// ignores SIGTERM and holds no pipe outlives it, and would still be in
		// the workspace while the room publishes it. Wait for the group, and
		// send SIGKILL again if the first one was not enough.
		async function groupGone(): Promise<boolean> {
			const deadline = Date.now() + checkRunLimits.stopMs;
			while (Date.now() < deadline) {
				if (!groupAlive()) return true;
				await delay(100);
			}
			signalGroup("SIGKILL");
			for (let tries = 0; tries < 20; tries += 1) {
				if (!groupAlive()) return true;
				await delay(100);
			}
			return false;
		}
		function done(exitCode: number | null) {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (note === undefined) {
				if (killer !== undefined) clearTimeout(killer);
				resolve(finish(exitCode, sink.text()));
				return;
			}
			void groupGone().then((gone) => {
				if (killer !== undefined) clearTimeout(killer);
				resolve(
					finish(
						null,
						sink.text(),
						gone ? note : `${note}（有进程没能停下。）`,
					),
				);
			});
		}
		child.on("error", (error) => {
			note ??= "命令没能启动。";
			done(null);
			void error;
		});
		child.on("close", (code) => done(code));
	});
}
