import type { RunRequest } from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import type { ExecutionWorkspace } from "../workspace.ts";
import { type ChildOptions, superviseChild } from "./child-process.ts";
import { envWithSafePath, lookupCommand } from "./command-lookup.ts";
import { blockedLaunchRoots } from "./confine.ts";

export {
	forgetChild,
	rememberChild,
	stopRememberedChildren,
	userDataDir,
} from "./child-manifest.ts";
export { stopChild } from "./child-process.ts";
export {
	commandProcessor,
	envWithSafePath,
	lookupCommand,
	spawnTarget,
	within,
	withoutNodeStartup,
} from "./command-lookup.ts";

const summaryLength = 160;

export interface CommandResult {
	code: number | null;
	stderr: string;
}

export interface CommandOptions extends ChildOptions {
	input: string;
	onLine: (line: string) => void;
}

export type CommandRun = (options: CommandOptions) => Promise<CommandResult>;

export function taskText(request: Pick<RunRequest, "prompt" | "systemPrompt">) {
	return request.systemPrompt === ""
		? request.prompt
		: `${request.systemPrompt}\n\n${request.prompt}`;
}

export function clipSummary(text: string) {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= summaryLength
		? flat
		: `${flat.slice(0, summaryLength - 1)}…`;
}

export interface CliRunnerOptions {
	command?: string;
	run?: CommandRun;
	env?: NodeJS.ProcessEnv;
	pathBase?: string;
	childrenDir?: string;
}

// Relative PATH entries are resolved from pathBase, the directory the machine
// program started in, so they name the same file the probe ran. Programs that
// resolve inside the delivery directory are still skipped.
export function launchOutsideWorkspace(
	command: string,
	rootPath: string,
	env: NodeJS.ProcessEnv,
	program: string,
	pathBase = rootPath,
	scratchDir?: string,
): { command: string; env: NodeJS.ProcessEnv; blocked: readonly string[] } {
	const blocked = blockedLaunchRoots(rootPath, scratchDir);
	const looked = lookupCommand(command, pathBase, env, blocked);
	if (looked.kind === "blocked") {
		throw new RunnerFailedError({
			reason: "agent",
			detail: `PATH 上先找到的 ${command} 在工作目录或 Agent 的临时目录里，Pupa 不会运行它。请把 ${program} 装到这些目录以外，然后再 @ 它一次。`,
		});
	}
	if (looked.kind === "missing") {
		const missing: NodeJS.ErrnoException = new Error(`spawn ${command} ENOENT`);
		missing.code = "ENOENT";
		missing.syscall = `spawn ${command}`;
		missing.path = command;
		throw missing;
	}
	return {
		command: looked.path,
		env: envWithSafePath(env, rootPath, blocked),
		blocked,
	};
}

function isMissingCommand(error: unknown) {
	if (!(error instanceof Error)) return false;
	const { code, syscall } = error as NodeJS.ErrnoException;
	return (
		code === "ENOENT" &&
		typeof syscall === "string" &&
		(syscall === "spawn" || syscall.startsWith("spawn "))
	);
}

// Names the program when the reason is that it is not installed.
export function cliError(error: unknown, program: string, command: string) {
	if (!isMissingCommand(error)) return error;
	return new RunnerFailedError({
		reason: "agent",
		detail: `这台电脑上找不到 ${program}（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
	});
}

interface CliLaunch {
	command: string;
	env?: NodeJS.ProcessEnv;
	blocked?: readonly string[];
}

// Finds the program for a run and does `work` with it. A test that brings its
// own process (`injected`) gets the command as it was given.
export async function withCli<T>(
	{
		program,
		command,
		env,
		pathBase,
		injected,
		workspace,
	}: {
		program: string;
		command: string;
		env: NodeJS.ProcessEnv | undefined;
		pathBase: string | undefined;
		injected: boolean;
		workspace: ExecutionWorkspace;
	},
	work: (launch: CliLaunch) => Promise<T>,
): Promise<T> {
	try {
		return await work(
			injected
				? { command, env }
				: launchOutsideWorkspace(
						command,
						workspace.rootPath,
						env ?? process.env,
						program,
						pathBase,
						workspace.scratchDir,
					),
		);
	} catch (error) {
		throw cliError(error, program, command);
	}
}

export function cliFailure(
	{ code, stderr }: CommandResult,
	reason: string,
): Error {
	const status = code === 0 || code === null ? "" : `（退出码 ${code}）`;
	const detail = stderr.trim().slice(0, 2_000);
	return new Error(
		detail === "" ? `${reason}${status}` : `${reason}${status}\n${detail}`,
	);
}

export function finishCli(
	program: string,
	{ reply, error }: { reply?: string; error?: string },
	outcome: CommandResult,
): { reply: string } {
	if (outcome.code === 0 && error === undefined && reply !== undefined) {
		return { reply };
	}
	throw cliFailure(outcome, error ?? `${program} 退出了，没有留下回复。`);
}

// Runs a program to its end. Rejects only when it cannot start.
export async function runCommand({
	input,
	onLine,
	...options
}: CommandOptions): Promise<CommandResult> {
	options.signal.throwIfAborted();
	const child = superviseChild(options, onLine);
	child.stdin.end(input);
	const { code, stderr, error } = await child.ended;
	if (error !== undefined) throw error;
	return { code, stderr };
}
