import { spawn, spawnSync } from "node:child_process";
import {
	accessSync,
	chmodSync,
	constants,
	cpSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
	basename,
	delimiter,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import type { RunRequest } from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import {
	blockedLaunchRoots,
	scratchDirFor,
	unsandboxedStartupVariables,
} from "./confine.ts";

const stderrLimit = 8_000;
const summaryLength = 160;

export type CommandResult = {
	code: number | null;
	stderr: string;
};

export type CommandRun = (options: {
	command: string;
	args: readonly string[];
	cwd: string;
	input: string;
	signal: AbortSignal;
	onLine: (line: string) => void;
	env?: NodeJS.ProcessEnv;
	blocked?: readonly string[];
	childrenDir?: string;
}) => Promise<CommandResult>;

export const taskText = (
	request: Pick<RunRequest, "prompt" | "systemPrompt">,
) =>
	request.systemPrompt === ""
		? request.prompt
		: `${request.systemPrompt}\n\n${request.prompt}`;

export const clipSummary = (text: string) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= summaryLength
		? flat
		: `${flat.slice(0, summaryLength - 1)}…`;
};

export type CliRunnerOptions = {
	command?: string;
	run?: CommandRun;
	env?: NodeJS.ProcessEnv;
	pathBase?: string;
	childrenDir?: string;
};

// Relative PATH entries are resolved from pathBase, the directory the machine
// program started in, so they name the same file the probe ran. Programs that
// resolve inside the delivery directory are still skipped.
export const launchOutsideWorkspace = (
	command: string,
	rootPath: string,
	env: NodeJS.ProcessEnv,
	program: string,
	pathBase = rootPath,
	scratchDir?: string,
): { command: string; env: NodeJS.ProcessEnv; blocked: readonly string[] } => {
	const blocked = blockedLaunchRoots(rootPath, scratchDir);
	const looked = lookupCommand(command, pathBase, env, blocked);
	if (looked.kind === "blocked") {
		throw new RunnerFailedError({
			reason: "agent",
			detail: `PATH 上先找到的 ${command} 在工作目录或 Agent 的临时目录里，Pupa 不会运行它。请把 ${program} 装到这些目录以外，然后再 @ 它一次。`,
		});
	}
	if (looked.kind === "missing") {
		const missing = new Error(`spawn ${command} ENOENT`);
		(missing as NodeJS.ErrnoException).code = "ENOENT";
		throw missing;
	}
	return {
		command: looked.path,
		env: envWithSafePath(env, rootPath, blocked),
		blocked,
	};
};

export const finishCli = (
	program: string,
	finished: { reply?: string; error?: string },
	outcome: CommandResult,
): { reply: string } => {
	if (
		outcome.code === 0 &&
		finished.error === undefined &&
		finished.reply !== undefined
	) {
		return { reply: finished.reply };
	}
	const stderr = outcome.stderr.trim();
	const reason = finished.error ?? `${program} 退出了，没有留下回复。`;
	const status =
		outcome.code === 0 || outcome.code === null
			? ""
			: `（退出码 ${outcome.code}）`;
	const detail =
		stderr === ""
			? `${reason}${status}`
			: `${reason}${status}\n${stderr.slice(0, 2_000)}`;
	throw new Error(detail);
};

export const isMissingCommand = (error: unknown) =>
	error instanceof Error &&
	"code" in error &&
	(error as NodeJS.ErrnoException).code === "ENOENT";

const within = (root: string, path: string) => {
	const from = relative(root, path);
	return (
		from === "" ||
		(from !== ".." &&
			!from.startsWith(`..${sep}`) &&
			!from.startsWith("../") &&
			!isAbsolute(from))
	);
};

const maxLinkHops = 40;

const resolveWithLinks = (path: string, links = 0): string | undefined => {
	if (links > maxLinkHops) return undefined;
	try {
		return realpathSync.native(path);
	} catch {
		// Fall through to inspect dangling symlinks or nonexistent leaves.
	}
	try {
		if (lstatSync(path).isSymbolicLink()) {
			return resolveWithLinks(
				resolve(dirname(path), readlinkSync(path)),
				links + 1,
			);
		}
	} catch {
		// Path itself does not exist; resolve parent and re-attach leaf.
	}
	const parent = dirname(path);
	if (parent === path) return path;
	const resolvedParent = resolveWithLinks(parent, links);
	return resolvedParent === undefined
		? undefined
		: join(resolvedParent, basename(path));
};

const executableFile = (path: string) => {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

export type CommandLookup =
	| { kind: "found"; path: string }
	| { kind: "missing" }
	| { kind: "blocked" };

const envKey = (env: NodeJS.ProcessEnv, name: string) =>
	Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());

const pathValue = (env: NodeJS.ProcessEnv) => {
	const key = envKey(env, "PATH");
	return (key === undefined ? undefined : env[key]) ?? "";
};

const envValue = (env: NodeJS.ProcessEnv, name: string) => {
	const key = envKey(env, name);
	return key === undefined ? undefined : env[key];
};

export const commandNames = (
	command: string,
	env: NodeJS.ProcessEnv,
	platform = process.platform,
) => {
	if (platform !== "win32" || extname(command) !== "") return [command];
	// npm also writes an extensionless Bash shim. On Windows, X_OK only checks
	// that the file exists, so trying that shim first would skip claude.cmd.
	const key = envKey(env, "PATHEXT");
	const raw =
		(key === undefined ? undefined : env[key]) ?? ".COM;.EXE;.BAT;.CMD";
	return raw
		.split(";")
		.filter((ext) => ext !== "")
		.map((ext) => `${command}${ext.startsWith(".") ? ext : `.${ext}`}`);
};

const blockedRoots = (blocked: readonly string[]) =>
	blocked.flatMap((root) => {
		try {
			const real = realpathSync.native(root);
			return real === root ? [root] : [root, real];
		} catch {
			return [root];
		}
	});

export const pathOutside = (
	env: NodeJS.ProcessEnv,
	cwd: string,
	blocked: readonly string[],
) => {
	const roots = blockedRoots(blocked);
	const kept: string[] = [];
	for (const dir of pathValue(env).split(delimiter)) {
		if (dir === "") continue;
		const absolute = isAbsolute(dir) ? dir : resolve(cwd, dir);
		const real = resolveWithLinks(absolute);
		if (
			real === undefined ||
			roots.some((root) => within(root, real) || within(root, absolute))
		) {
			continue;
		}
		// `#!/usr/bin/env node` runs whatever `node` this directory holds.
		// A symlink here can point at a file the agent is allowed to replace.
		if (nodeResolvesInside(absolute, env, roots)) continue;
		kept.push(dir);
	}
	return kept.join(delimiter);
};

const isSymlink = (path: string) => {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
};

const nodeResolvesInside = (
	dir: string,
	env: NodeJS.ProcessEnv,
	roots: readonly string[],
) =>
	commandNames("node", env).some((name) => {
		const candidate = join(dir, name);
		if (!executableFile(candidate) && !isSymlink(candidate)) return false;
		const real = resolveWithLinks(candidate);
		return real === undefined || roots.some((root) => within(root, real));
	});

export const withoutNodeStartup = (
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => {
	const next = { ...env };
	for (const key of Object.keys(next)) {
		if (unsandboxedStartupVariables.has(key.toLowerCase())) delete next[key];
	}
	return next;
};

export const envWithSafePath = (
	env: NodeJS.ProcessEnv,
	cwd: string,
	blocked: readonly string[],
): NodeJS.ProcessEnv => {
	const key = envKey(env, "PATH") ?? "PATH";
	return { ...env, [key]: pathOutside(env, cwd, blocked) };
};

// Skip a PATH entry whose file sits inside a directory the agent can write.
// Node resolves a relative PATH entry against the working directory.
export const grokAgentPath = (path: string) =>
	path.split(/[\\/]/).includes(".grok");

export const lookupCommand = (
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
	platform = process.platform,
	skip: (realPath: string) => boolean = () => false,
): CommandLookup => {
	const roots = blockedRoots(blocked);
	const blockedAt = (path: string) => roots.some((root) => within(root, path));
	const consider = (candidate: string): CommandLookup | undefined => {
		if (!executableFile(candidate)) return undefined;
		let real: string;
		try {
			real = realpathSync.native(candidate);
		} catch {
			return undefined;
		}
		return blockedAt(real) || shimReachesBlocked(real, roots)
			? { kind: "blocked" }
			: { kind: "found", path: real };
	};
	if (command.includes("/") || command.includes("\\")) {
		const candidate = isAbsolute(command) ? command : resolve(cwd, command);
		const found = consider(candidate);
		if (found?.kind === "found" && (skip(candidate) || skip(found.path))) {
			return { kind: "missing" };
		}
		return found ?? { kind: "missing" };
	}
	let sawBlocked = false;
	for (const dir of pathValue(env).split(delimiter)) {
		if (dir === "") continue;
		for (const name of commandNames(command, env, platform)) {
			const candidate = isAbsolute(dir)
				? join(dir, name)
				: resolve(cwd, dir, name);
			const found = consider(candidate);
			if (found?.kind === "found") {
				if (skip(candidate) || skip(found.path)) continue;
				return found;
			}
			if (found?.kind === "blocked") sawBlocked = true;
		}
	}
	return sawBlocked ? { kind: "blocked" } : { kind: "missing" };
};

// Cursor's installer provides `cursor-agent` and `agent`. Prefer
// `cursor-agent`. An `agent` PATH entry under `.grok/` is Grok, not Cursor,
// including when that entry is a symlink to a file outside `.grok/`.
export const lookupCursorCommand = (
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
	platform = process.platform,
): CommandLookup => {
	const named = lookupCommand("cursor-agent", cwd, env, blocked, platform);
	if (named.kind === "found") return named;
	const agent = lookupCommand(
		"agent",
		cwd,
		env,
		blocked,
		platform,
		grokAgentPath,
	);
	if (agent.kind === "found") return agent;
	if (named.kind === "blocked" || agent.kind === "blocked") {
		return { kind: "blocked" };
	}
	return { kind: "missing" };
};

// npm's .cmd runs a path relative to the shim, not the shim itself.
// That path can be a link into a directory the agent can replace.
const shimReachesBlocked = (shimPath: string, roots: readonly string[]) => {
	const ext = extname(shimPath).toLowerCase();
	if (ext !== ".cmd" && ext !== ".bat") return false;
	let text: string;
	try {
		text = readFileSync(shimPath, "utf8");
	} catch {
		return true;
	}
	const dir = dirname(shimPath);
	const inside = (path: string) => roots.some((root) => within(root, path));
	const reaches = (candidate: string) => {
		if (inside(candidate)) return true;
		const resolved = resolveWithLinks(candidate);
		return resolved === undefined || inside(resolved);
	};
	for (const match of text.matchAll(/%dp0%\\([^"%\r\n]*)/gi)) {
		const parts = (match[1] ?? "")
			.split(/[\\/]+/)
			.filter((part) => part !== "");
		const target = parts.length === 0 ? dir : join(dir, ...parts);
		if (reaches(target)) return true;
	}
	return false;
};

// Prefer a PATH hit outside the blocked roots. Otherwise use the copy in
// System32, and only when that copy is outside them too.
export const trustedCommand = (
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
	systemName?: string,
): string | undefined => {
	const looked = lookupCommand(command, cwd, env, blocked);
	if (looked.kind === "found") return looked.path;
	if (systemName === undefined) return undefined;
	const root = envValue(env, "SystemRoot");
	if (root === undefined || root === "") return undefined;
	const candidate = join(root, "System32", systemName);
	if (!executableFile(candidate)) return undefined;
	let real: string;
	try {
		real = realpathSync.native(candidate);
	} catch {
		return undefined;
	}
	const roots = blockedRoots(blocked);
	if (roots.some((item) => within(item, real) || within(item, candidate))) {
		return undefined;
	}
	return real;
};

export const selectHookExecutable = ({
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
}): { executable: string; electron: boolean; copyFrom?: string } => {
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
	const inside = (path: string) =>
		roots.some((root) => {
			let base = root;
			try {
				base = realpathSync.native(root);
			} catch {
				base = root;
			}
			return within(base, path) || within(root, path);
		});
	if (!inside(own)) return { executable: own, electron };
	const looked = lookupCommand("node", workspace, env, roots);
	if (looked.kind === "found") {
		return { executable: looked.path, electron: false };
	}
	return {
		executable: join(runtimeDir, "node"),
		electron,
		copyFrom: execPath,
	};
};

// A file that already exists is not evidence it is still the copy. The next
// Claude launch recopies this fallback interpreter from Pupa's install. That
// does not protect a concurrent run that already copied it, a poisoned install
// source, or the interpreter and claude on PATH. Most launches use those.
export const refreshHookInterpreter = (
	copyFrom: string,
	executable: string,
) => {
	mkdirSync(dirname(executable), { recursive: true });
	cpSync(copyFrom, executable);
	chmodSync(executable, 0o755);
};

type ChildRecord = {
	pid: number;
	command: string;
	startedAt: string;
	notedAt: number;
};

const childRecordLifetimeMs = 24 * 60 * 60 * 1000;

const userDataDir = () => {
	if (process.platform === "darwin") {
		return join(homedir(), "Library", "Application Support", "Pupa");
	}
	if (process.platform === "win32") {
		const base = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
		return join(base, "Pupa");
	}
	return join(
		process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
		"pupa",
	);
};

const manifestDir = (dir?: string) => dir ?? userDataDir();

const childrenPath = (dir?: string) =>
	join(manifestDir(dir), "machine-children.json");

const isRecord = (item: unknown): item is ChildRecord =>
	item !== null &&
	typeof item === "object" &&
	typeof (item as { pid?: unknown }).pid === "number" &&
	typeof (item as { command?: unknown }).command === "string" &&
	typeof (item as { startedAt?: unknown }).startedAt === "string" &&
	typeof (item as { notedAt?: unknown }).notedAt === "number";

const readChildren = (dir?: string): ChildRecord[] => {
	try {
		const parsed = JSON.parse(
			readFileSync(childrenPath(dir), "utf8"),
		) as unknown;
		return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
	} catch {
		return [];
	}
};

const writeChildren = (children: ChildRecord[], dir = userDataDir()) => {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const temp = join(dir, `.machine-children.${process.pid}.tmp`);
	writeFileSync(temp, `${JSON.stringify(children)}\n`, { mode: 0o600 });
	renameSync(temp, childrenPath(dir));
	chmodSync(childrenPath(dir), 0o600);
};

type ProcessIdentity = { ppid: number; startedAt: string; command: string };

const identityOf = (pid: number): ProcessIdentity | undefined => {
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const commandEnd = stat.lastIndexOf(")");
			const fields = stat.slice(commandEnd + 2).split(" ");
			const ppid = Number(fields[1]);
			const startedAt = fields[19];
			if (!Number.isFinite(ppid) || startedAt === undefined) return undefined;
			const command = readFileSync(`/proc/${pid}/cmdline`)
				.toString("utf8")
				.replaceAll("\0", " ")
				.trim();
			return { ppid, startedAt, command };
		} catch {
			return undefined;
		}
	}
	const listed = spawnSync(
		"ps",
		["-o", "ppid=,lstart=,command=", "-p", String(pid)],
		{ encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
	);
	if (listed.status !== 0) return undefined;
	const line = listed.stdout.trim();
	const match = /^(\d+)\s+(.+?\d{4})\s+(.*)$/.exec(line);
	if (match === null) return undefined;
	const ppid = Number(match[1]);
	const startedAt = match[2];
	const command = match[3];
	if (
		!Number.isFinite(ppid) ||
		startedAt === undefined ||
		command === undefined
	) {
		return undefined;
	}
	return { ppid, startedAt: startedAt.trim(), command };
};

export const rememberChild = (pid: number, command: string, dir?: string) => {
	try {
		const live = identityOf(pid);
		const children = readChildren(dir).filter((child) => child.pid !== pid);
		children.push({
			pid,
			command,
			startedAt: live?.startedAt ?? "",
			notedAt: Date.now(),
		});
		writeChildren(children, manifestDir(dir));
	} catch {
		// The manifest is optional. The caller already watches the child.
	}
};

export const forgetChild = (pid: number, dir?: string) => {
	try {
		writeChildren(
			readChildren(dir).filter((child) => child.pid !== pid),
			manifestDir(dir),
		);
	} catch {
		// Closing a child must not fail because the manifest cannot be updated.
	}
};

const sameChild = (record: ChildRecord, live: ProcessIdentity) =>
	live.startedAt === record.startedAt &&
	(live.command.includes(record.command) ||
		record.command.includes(live.command));

// A crashed machine leaves detached children. The next start stops only a
// process that is still the one we spawned: same pid, start time, and command,
// and already reparented. A recycled pid or a child of a live machine is kept.
export const stopRememberedChildren = (dir?: string) => {
	const left: ChildRecord[] = [];
	const now = Date.now();
	for (const child of readChildren(dir)) {
		const live = identityOf(child.pid);
		const expired = now - child.notedAt > childRecordLifetimeMs;
		if (live === undefined) continue;
		if (!sameChild(child, live)) {
			if (!expired) left.push(child);
			continue;
		}
		if (live.ppid !== 1) {
			left.push(child);
			continue;
		}
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			try {
				process.kill(child.pid, "SIGTERM");
			} catch {
				// already gone
			}
		}
	}
	try {
		writeChildren(left, manifestDir(dir));
	} catch {
		// Stopping the orphans already happened. A later start can try again.
	}
};

export const windowsStopArgs = (pid: number) =>
	["/pid", String(pid), "/t", "/f"] as const;

export const stopChild = (
	child: ReturnType<typeof spawn>,
	options?: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		blocked?: readonly string[];
	},
) => {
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
};

const quoteCmd = (value: string) =>
	`"${value.replace(/%/g, "%%").replace(/"/g, '""')}"`;

const quoteSh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const commandProcessor = (
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
) => {
	const given = envValue(env, "ComSpec");
	return (
		trustedCommand(
			given !== undefined && given !== "" ? given : "cmd.exe",
			cwd,
			env,
			blocked,
			"cmd.exe",
		) ?? "cmd.exe"
	);
};

export const confineHookCommand = ({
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
}): { command: string; args: string[] } => {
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
};

const commandExtensions = new Set([".cmd", ".bat"]);

export const spawnTarget = (
	command: string,
	args: readonly string[],
	platform = process.platform,
	options?: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		blocked?: readonly string[];
	},
): { command: string; args: string[]; verbatim: boolean } => {
	if (
		platform !== "win32" ||
		!commandExtensions.has(extname(command).toLowerCase())
	) {
		return { command, args: [...args], verbatim: false };
	}
	const cwd = options?.cwd ?? process.cwd();
	const env = options?.env ?? process.env;
	const blocked = options?.blocked ?? [cwd];
	const line = [command, ...args].map(quoteCmd).join(" ");
	return {
		command: commandProcessor(cwd, env, blocked),
		args: ["/d", "/s", "/c", `"${line}"`],
		verbatim: true,
	};
};

export const runCommand: CommandRun = ({
	command,
	args,
	cwd,
	input,
	signal,
	onLine,
	env,
	blocked = [cwd],
	childrenDir,
}) =>
	new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason ?? new Error("aborted"));
			return;
		}
		const childEnv = env ?? process.env;
		const target = spawnTarget(command, args, process.platform, {
			cwd,
			env: childEnv,
			blocked,
		});
		const child = spawn(target.command, target.args, {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: childEnv,
			detached: process.platform !== "win32",
			windowsVerbatimArguments: target.verbatim,
		});
		let stderr = "";
		let buffer = "";
		let settled = false;
		const finish = (settle: () => void) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", stop);
			settle();
		};
		const stop = () => stopChild(child, { cwd, env: childEnv, blocked });
		signal.addEventListener("abort", stop, { once: true });
		if (child.pid !== undefined) rememberChild(child.pid, command, childrenDir);
		child.once("error", (error) => finish(() => reject(error)));
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			for (
				let end = buffer.indexOf("\n");
				end !== -1;
				end = buffer.indexOf("\n")
			) {
				const line = buffer.slice(0, end).replace(/\r$/, "");
				buffer = buffer.slice(end + 1);
				if (line.trim() !== "") onLine(line);
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-stderrLimit);
		});
		child.once("close", (code) => {
			if (child.pid !== undefined) forgetChild(child.pid, childrenDir);
			if (buffer.trim() !== "") onLine(buffer);
			finish(() => resolve({ code, stderr }));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
