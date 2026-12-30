import { chmodSync, cpSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	blockedRoots,
	commandProcessor,
	insideAny,
	lookupCommand,
	quoteCmd,
} from "./command-lookup.ts";
import { scratchDirFor } from "./confine.ts";

export function selectHookExecutable({
	execPath,
	workspace,
	scratchDir,
	env,
	runtimeDir,
	electron,
}: {
	execPath: string;
	workspace: string;
	scratchDir?: string;
	env: NodeJS.ProcessEnv;
	runtimeDir: string;
	electron: boolean;
}): { executable: string; electron: boolean; copyFrom?: string } {
	let own = execPath;
	try {
		own = realpathSync.native(execPath);
	} catch {
		own = execPath;
	}
	const roots = [
		workspace,
		scratchDirFor(workspace),
		...(scratchDir === undefined ? [] : [scratchDir]),
		runtimeDir,
	];
	if (!insideAny(blockedRoots(roots), own)) {
		return { executable: own, electron };
	}
	const looked = lookupCommand("node", workspace, env, roots);
	if (looked.kind === "found") {
		return { executable: looked.path, electron: false };
	}
	return {
		executable: join(runtimeDir, "node"),
		electron,
		copyFrom: execPath,
	};
}

// A file that already exists is not evidence it is still the copy. The next
// Claude launch recopies this fallback interpreter from Pupa's install. That
// does not protect a concurrent run that already copied it, a poisoned install
// source, or the interpreter and claude on PATH. Most launches use those.
export function refreshHookInterpreter(copyFrom: string, executable: string) {
	mkdirSync(dirname(executable), { recursive: true });
	cpSync(copyFrom, executable);
	chmodSync(executable, 0o755);
}

function quoteSh(value: string) {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function confineHookCommand({
	executable,
	script,
	workspace,
	electron,
	platform = process.platform,
	env = process.env,
	blocked = [workspace],
	allowOutside = false,
}: {
	executable: string;
	script: string;
	workspace: string;
	electron: boolean;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	blocked?: readonly string[];
	allowOutside?: boolean;
}): { command: string; args: string[] } {
	const outside = allowOutside ? ["allow-outside"] : [];
	if (!electron) {
		return { command: executable, args: [script, workspace, ...outside] };
	}
	if (platform === "win32") {
		const extra = allowOutside ? ` ${quoteCmd("allow-outside")}` : "";
		const line = `set ELECTRON_RUN_AS_NODE=1&& ${quoteCmd(executable)} ${quoteCmd(script)} ${quoteCmd(workspace)}${extra}`;
		return {
			command: commandProcessor(workspace, env, blocked),
			args: ["/d", "/s", "/c", `"${line}"`],
		};
	}
	return {
		command: "/bin/sh",
		args: [
			"-c",
			`export ELECTRON_RUN_AS_NODE=1; exec ${quoteSh(executable)} ${quoteSh(script)} "$1"${allowOutside ? ' "$2"' : ""}`,
			"pupa-hook",
			workspace,
			...outside,
		],
	};
}
