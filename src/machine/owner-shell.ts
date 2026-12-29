import { spawn } from "node:child_process";
import { outputSink } from "../runtime/checks.ts";
import {
	forgetChild,
	rememberChild,
} from "../runtime/runners/child-manifest.ts";
import { drainMs, stopChild } from "../runtime/runners/child-process.ts";
import {
	commandProcessor,
	envWithSafePath,
} from "../runtime/runners/command-lookup.ts";
import { stopGroup } from "../runtime/runners/process-group.ts";
import { ownerGitSettings, withGitSettings } from "./owner-git.ts";

const outputLimit = 20_000;

// The machine program's own environment, so the owner's logins work, without
// programs the agent can replace and without what its repository tells git to
// run.
export async function ownerEnvironment(
	rootPath: string,
	cwd: string,
	blocked: readonly string[],
): Promise<NodeJS.ProcessEnv> {
	const own = Object.fromEntries(
		// Pupa's own settings include this computer's machine token.
		Object.entries(process.env).filter(([name]) => !name.startsWith("PUPA_")),
	);
	const env = {
		...envWithSafePath(own, cwd, blocked),
		GIT_TERMINAL_PROMPT: "0",
		GIT_EDITOR: ":",
		GIT_SEQUENCE_EDITOR: ":",
		GIT_PAGER: "cat",
		GIT_PROXY_COMMAND: "",
		// cmd.exe looks in the current directory before PATH.
		...(process.platform === "win32"
			? { NoDefaultCurrentDirectoryInExePath: "1" }
			: {}),
	};
	return withGitSettings(
		env,
		await ownerGitSettings({ rootPath, cwd, env, blocked }),
	);
}

export interface OwnerCommandResult {
	// Null when the command did not exit by itself.
	code: number | null;
	output: string;
	overtime: boolean;
}

export function runOwnerCommand({
	command,
	cwd,
	env,
	blocked,
	signal,
	limitMs,
	childrenDir,
}: {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	blocked: readonly string[];
	signal: AbortSignal;
	limitMs: number;
	childrenDir?: string;
}): Promise<OwnerCommandResult> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const windows = process.platform === "win32";
		const child = spawn(
			windows ? commandProcessor(cwd, env, blocked) : (env.SHELL ?? "/bin/sh"),
			windows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command],
			{
				cwd,
				env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: !windows,
				windowsVerbatimArguments: windows,
				windowsHide: true,
			},
		);
		// A shell replaces itself with a single command, so the command's text is
		// what the process list shows either way.
		if (child.pid !== undefined) rememberChild(child.pid, command, childrenDir);
		const sink = outputSink(outputLimit);
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding("utf8");
			stream.on("data", (chunk: string) => sink.push(chunk));
		}
		let overtime = false;
		let drain: NodeJS.Timeout | undefined;
		async function stop() {
			if (windows) {
				stopChild(child, { cwd, env, blocked });
			} else if (child.pid !== undefined) {
				await stopGroup(child.pid);
			}
		}
		const limit = setTimeout(() => {
			overtime = true;
			void stop();
		}, limitMs);
		signal.addEventListener("abort", stop, { once: true });
		function release() {
			clearTimeout(limit);
			clearTimeout(drain);
			signal.removeEventListener("abort", stop);
		}
		function forget() {
			if (child.pid !== undefined) forgetChild(child.pid, childrenDir);
		}
		child.once("error", (error) => {
			release();
			forget();
			reject(error);
		});
		let ended = false;
		async function finish(code: number | null) {
			if (ended) return;
			ended = true;
			release();
			// What the command left running has nobody to stop it later.
			if (!windows && child.pid !== undefined) await stopGroup(child.pid);
			forget();
			child.stdout.destroy();
			child.stderr.destroy();
			resolve({ code: overtime ? null : code, output: sink.text(), overtime });
		}
		child.once("close", finish);
		// A program that moved to the background, such as an SSH master
		// connection, can hold the pipes open long after the command is over.
		child.once("exit", (code) => {
			drain = setTimeout(finish, drainMs, code);
		});
	});
}
