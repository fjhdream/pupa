import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { forgetChild, rememberChild } from "./child-manifest.ts";
import {
	envWithSafePath,
	spawnTarget,
	trustedCommand,
} from "./command-lookup.ts";
import { groupGone } from "./process-group.ts";

const stderrLimit = 8_000;
// How long to go on reading after a process has exited. A helper it left
// behind can hold its output open for as long as that helper runs.
export const drainMs = 1_000;

export function windowsStopArgs(pid: number) {
	return ["/pid", String(pid), "/t", "/f"] as const;
}

export function stopChild(
	child: ReturnType<typeof spawn>,
	options?: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		blocked?: readonly string[];
	},
) {
	if (process.platform === "win32") {
		if (child.pid === undefined) {
			child.kill();
			return;
		}
		const cwd = options?.cwd ?? process.cwd();
		const env = options?.env ?? process.env;
		const blocked = options?.blocked ?? [cwd];
		// cmd.exe does not take its Node child with it. /t kills that tree.
		// A bare name would follow PATH into the workspace.
		const command = trustedCommand(
			"taskkill",
			cwd,
			env,
			blocked,
			"taskkill.exe",
		);
		if (command === undefined) {
			child.kill();
			return;
		}
		const killer = spawn(command, [...windowsStopArgs(child.pid)], {
			cwd,
			env: envWithSafePath(env, cwd, blocked),
			windowsHide: true,
			stdio: "ignore",
		});
		killer.once("error", () => {
			child.kill();
		});
		return;
	}
	if (child.pid === undefined) {
		child.kill("SIGTERM");
		return;
	}
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		child.kill("SIGTERM");
	}
}

export interface ChildOptions {
	command: string;
	args: readonly string[];
	cwd: string;
	signal: AbortSignal;
	env?: NodeJS.ProcessEnv;
	blocked?: readonly string[];
	childrenDir?: string;
}

export interface ChildOutcome {
	code: number | null;
	stderr: string;
	error?: Error;
}

export interface SupervisedChild {
	readonly stdin: Writable;
	// Resolves after the last line, when the process has ended, and with it
	// everything in its group if it was stopped. Never rejects.
	readonly ended: Promise<ChildOutcome>;
	stop(): void;
}

type ChildState =
	| { kind: "running" }
	| { kind: "stopping"; gone: Promise<boolean> }
	| { kind: "ended" };

// Starts a program in its own process group, hands over its output line by
// line, and stops it when the signal aborts.
export function superviseChild(
	{
		command,
		args,
		cwd,
		signal,
		env = process.env,
		blocked = [cwd],
		childrenDir,
	}: ChildOptions,
	onLine: (line: string) => void,
): SupervisedChild {
	const target = spawnTarget(command, args, process.platform, {
		cwd,
		env,
		blocked,
	});
	const child = spawn(target.command, target.args, {
		cwd,
		stdio: ["pipe", "pipe", "pipe"],
		env,
		detached: process.platform !== "win32",
		windowsVerbatimArguments: target.verbatim,
	});
	const { pid } = child;
	let state: ChildState = { kind: "running" };
	let stderr = "";
	let unfinished = "";

	function takeLine(line: string) {
		if (line.trim() !== "") onLine(line.replace(/\r$/, ""));
	}

	function stop() {
		if (state.kind === "ended") return;
		stopChild(child, { cwd, env, blocked });
		if (state.kind === "running" && pid !== undefined) {
			state = { kind: "stopping", gone: groupGone(pid) };
		}
	}

	const { promise: ended, resolve } = Promise.withResolvers<ChildOutcome>();
	async function end(code: number | null, error?: Error) {
		if (state.kind === "ended") return;
		const gone = state.kind === "stopping" ? state.gone : undefined;
		state = { kind: "ended" };
		signal.removeEventListener("abort", stop);
		child.stdout.destroy();
		child.stderr.destroy();
		takeLine(unfinished);
		await gone;
		if (pid !== undefined) forgetChild(pid, childrenDir);
		resolve({ code, stderr, error });
	}

	signal.addEventListener("abort", stop, { once: true });
	if (pid !== undefined) rememberChild(pid, command, childrenDir);
	child.on("error", (error) => end(null, error));
	child.once("close", (code) => end(code));
	child.once("exit", (code) => {
		const drain = setTimeout(() => {
			// Timers run before input. On a busy computer the time can be up with
			// the last output still unread, and this reads it first.
			setImmediate(end, code);
		}, drainMs);
		child.once("close", () => clearTimeout(drain));
	});
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		const lines = (unfinished + chunk).split("\n");
		unfinished = lines.pop() ?? "";
		lines.forEach(takeLine);
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-stderrLimit);
	});
	child.stdin.on("error", () => {
		// The program can end without reading its input.
	});
	return { stdin: child.stdin, ended, stop };
}
