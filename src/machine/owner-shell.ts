import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { outputSink } from "../runtime/checks.ts";
import {
	commandProcessor,
	envWithSafePath,
	forgetChild,
	lookupCommand,
	rememberChild,
	stopChild,
} from "../runtime/runners/command.ts";

type GitPair = readonly [key: string, value: string];
type NamedGitPair = readonly [key: RegExp, value: string];

const outputLimit = 20_000;
const stopGraceMs = 2_000;
const drainMs = 1_000;

// What git does with a repository's own setting while an owner's command runs:
// the owner's value when there is one, or this value. The agent can write the
// repository's configuration, and these settings name programs git starts.
const pinnedSettings: readonly GitPair[] = [
	["core.fsmonitor", "false"],
	["core.askpass", ""],
	["core.alternaterefscommand", "true"],
	["gpg.program", "gpg"],
	["gpg.ssh.program", "ssh-keygen"],
	["gpg.x509.program", "gpgsm"],
	["gpg.ssh.defaultkeycommand", "false"],
	["protocol.ext.allow", "never"],
	// Pushing to a directory runs that repository's hooks for the owner, and the
	// agent can make such a directory.
	["protocol.file.allow", "never"],
	// A submodule has settings of its own, and nothing here has read them.
	// This also covers the settings for push and fetch, because it comes later.
	["submodule.recurse", "false"],
];

// The same for settings whose names the repository chooses. An empty value,
// `true` and `cat` do nothing. `false` makes git stop with an error.
const namedSettings: readonly NamedGitPair[] = [
	[/^hook\..+\.command$/, "true"],
	[/^filter\..+\.(clean|smudge|process)$/, ""],
	[/^diff\..+\.textconv$/, "cat"],
	[/^diff\.(.+\.command|external)$/, "false"],
	[/^merge\..+\.driver$/, "false"],
	[/^trailer\..+\.(command|cmd)$/, "true"],
	[/^alias\./, "!false"],
	[/^submodule\..+\.update$/, "checkout"],
	// These start nothing, but would send the owner's login to someone else.
	[/^http\.(.+\.)?sslverify$/, "true"],
	[/^http\.(.+\.)?sslca(info|path)$/, ""],
];

interface GitSetting {
	fromRepository: boolean;
	key: string;
	value: string;
}

async function gitSettings(
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
): Promise<GitSetting[] | undefined> {
	const git = lookupCommand("git", cwd, env, blocked);
	if (git.kind !== "found") return undefined;
	const { stdout } = await promisify(execFile)(
		git.path,
		["config", "--list", "--show-scope", "-z"],
		{
			cwd,
			env: withGitSettings(env, [["pupa.pinned", "true"]]),
			timeout: 10_000,
			maxBuffer: 8 * 1024 * 1024,
			windowsHide: true,
		},
	);
	const fields = stdout.split("\0");
	const settings: GitSetting[] = [];
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const entry = fields[index + 1] ?? "";
		const end = entry.indexOf("\n");
		settings.push({
			fromRepository: ["local", "worktree"].includes(fields[index] ?? ""),
			key: end === -1 ? entry : entry.slice(0, end),
			value: end === -1 ? "true" : entry.slice(end + 1),
		});
	}
	// Git before 2.31 ignores settings from the environment, so nothing here
	// would hold.
	if (!settings.some(({ key }) => key === "pupa.pinned")) {
		throw new Error("git 2.31 or newer is needed.");
	}
	return settings;
}

function withGitSettings(
	env: NodeJS.ProcessEnv,
	settings: readonly GitPair[],
): NodeJS.ProcessEnv {
	const first = Number(env.GIT_CONFIG_COUNT) || 0;
	const next = { ...env, GIT_CONFIG_COUNT: String(first + settings.length) };
	for (const [index, [key, value]] of settings.entries()) {
		Object.assign(next, {
			[`GIT_CONFIG_KEY_${first + index}`]: key,
			[`GIT_CONFIG_VALUE_${first + index}`]: value,
		});
	}
	return next;
}

function pinned(
	settings: readonly GitSetting[],
	env: NodeJS.ProcessEnv,
): GitPair[] {
	// Git takes the first value it reads for these, so a later one cannot win.
	const program = settings.find(
		({ fromRepository, key }) =>
			fromRepository && /^remote\..+\.(receivepack|uploadpack)$/.test(key),
	);
	if (program !== undefined) {
		throw new Error(
			`This repository sets ${program.key}, which would run a program for the owner. Remove that setting and call the tool again.`,
		);
	}
	const owners = settings.filter(({ fromRepository }) => !fromRepository);
	const values = new Map(owners.map(({ key, value }) => [key, value]));
	const pins: GitPair[] = [
		// The owner's own hook directory often calls the repository's hooks.
		["core.hookspath", "/dev/null"],
		[
			"core.sshcommand",
			values.get("core.sshcommand") ??
				(env.GIT_SSH === undefined ? "ssh" : `"${env.GIT_SSH}"`),
		],
	];
	for (const [key, value] of pinnedSettings) {
		pins.push([key, values.get(key) ?? value]);
	}
	for (const { fromRepository, key } of settings) {
		const named = namedSettings.find(([pattern]) => pattern.test(key));
		if (!fromRepository || named === undefined) continue;
		pins.push([key, values.get(key) ?? named[1]]);
	}
	// An empty helper drops every helper read so far, also those for one host.
	pins.push(["credential.helper", ""]);
	for (const { key, value } of owners) {
		if (key.startsWith("credential.")) pins.push([key, value]);
	}
	return pins;
}

// The machine program's own environment, so the owner's logins work, without
// programs the agent can replace and without what its repository tells git to
// run.
export async function ownerEnvironment(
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
	const settings = await gitSettings(cwd, env, blocked);
	return settings === undefined
		? env
		: withGitSettings(env, pinned(settings, env));
}

export interface OwnerCommandResult {
	// Null when the command did not exit by itself.
	code: number | null;
	output: string;
	overtime: boolean;
}

async function endGroup(pid: number): Promise<void> {
	try {
		process.kill(-pid, "SIGTERM");
		const deadline = Date.now() + stopGraceMs;
		while (Date.now() < deadline) {
			await sleep(50);
			process.kill(-pid, 0);
		}
		process.kill(-pid, "SIGKILL");
	} catch {
		// Nothing is left in the group.
	}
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
				await endGroup(child.pid);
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
			if (child.pid !== undefined) forgetChild(child.pid, childrenDir);
		}
		child.once("error", (error) => {
			release();
			reject(error);
		});
		let ended = false;
		async function finish(code: number | null) {
			if (ended) return;
			ended = true;
			release();
			// What the command left running has nobody to stop it later.
			if (!windows && child.pid !== undefined) await endGroup(child.pid);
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
