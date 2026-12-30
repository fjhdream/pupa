import {
	accessSync,
	constants,
	lstatSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
} from "node:fs";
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
import { unsandboxedStartupVariables } from "./confine.ts";

export function within(root: string, path: string) {
	const from = relative(root, path);
	return (
		from === "" ||
		(from !== ".." &&
			!from.startsWith(`..${sep}`) &&
			!from.startsWith("../") &&
			!isAbsolute(from))
	);
}

const maxLinkHops = 40;

function resolveWithLinks(path: string, links = 0): string | undefined {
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
}

function executableFile(path: string) {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export type CommandLookup =
	| { kind: "found"; path: string }
	| { kind: "missing" }
	| { kind: "blocked" };

function envKey(env: NodeJS.ProcessEnv, name: string) {
	return Object.keys(env).find(
		(key) => key.toLowerCase() === name.toLowerCase(),
	);
}

function pathValue(env: NodeJS.ProcessEnv) {
	const key = envKey(env, "PATH");
	return (key === undefined ? undefined : env[key]) ?? "";
}

function envValue(env: NodeJS.ProcessEnv, name: string) {
	const key = envKey(env, name);
	return key === undefined ? undefined : env[key];
}

export function commandNames(
	command: string,
	env: NodeJS.ProcessEnv,
	platform = process.platform,
) {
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
}

export function insideAny(roots: readonly string[], path: string) {
	return roots.some((root) => within(root, path));
}

// Each root as it was given and as the file system names it.
export function blockedRoots(blocked: readonly string[]) {
	return blocked.flatMap((root) => {
		try {
			const real = realpathSync.native(root);
			return real === root ? [root] : [root, real];
		} catch {
			return [root];
		}
	});
}

export function pathOutside(
	env: NodeJS.ProcessEnv,
	cwd: string,
	blocked: readonly string[],
) {
	const roots = blockedRoots(blocked);
	const kept: string[] = [];
	for (const dir of pathValue(env).split(delimiter)) {
		if (dir === "") continue;
		const absolute = isAbsolute(dir) ? dir : resolve(cwd, dir);
		const real = resolveWithLinks(absolute);
		if (
			real === undefined ||
			insideAny(roots, real) ||
			insideAny(roots, absolute)
		) {
			continue;
		}
		// `#!/usr/bin/env node` runs whatever `node` this directory holds.
		// A symlink here can point at a file the agent is allowed to replace.
		if (nodeResolvesInside(absolute, env, roots)) continue;
		kept.push(dir);
	}
	return kept.join(delimiter);
}

function isSymlink(path: string) {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

function nodeResolvesInside(
	dir: string,
	env: NodeJS.ProcessEnv,
	roots: readonly string[],
) {
	return commandNames("node", env).some((name) => {
		const candidate = join(dir, name);
		if (!executableFile(candidate) && !isSymlink(candidate)) return false;
		const real = resolveWithLinks(candidate);
		return real === undefined || insideAny(roots, real);
	});
}

export function withoutNodeStartup(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const next = { ...env };
	for (const key of Object.keys(next)) {
		if (unsandboxedStartupVariables.has(key.toLowerCase())) delete next[key];
	}
	return next;
}

export function envWithSafePath(
	env: NodeJS.ProcessEnv,
	cwd: string,
	blocked: readonly string[],
): NodeJS.ProcessEnv {
	const key = envKey(env, "PATH") ?? "PATH";
	return { ...env, [key]: pathOutside(env, cwd, blocked) };
}

// Skip a PATH entry whose file sits inside a directory the agent can write.
// Node resolves a relative PATH entry against the working directory.
export function lookupCommand(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
	platform = process.platform,
): CommandLookup {
	const roots = blockedRoots(blocked);
	function consider(candidate: string): CommandLookup | undefined {
		if (!executableFile(candidate)) return undefined;
		let real: string;
		try {
			real = realpathSync.native(candidate);
		} catch {
			return undefined;
		}
		return insideAny(roots, real) || shimReachesBlocked(real, roots)
			? { kind: "blocked" }
			: { kind: "found", path: real };
	}
	if (command.includes("/") || command.includes("\\")) {
		const candidate = isAbsolute(command) ? command : resolve(cwd, command);
		return consider(candidate) ?? { kind: "missing" };
	}
	let sawBlocked = false;
	for (const dir of pathValue(env).split(delimiter)) {
		if (dir === "") continue;
		for (const name of commandNames(command, env, platform)) {
			const candidate = isAbsolute(dir)
				? join(dir, name)
				: resolve(cwd, dir, name);
			const found = consider(candidate);
			if (found?.kind === "found") return found;
			if (found?.kind === "blocked") sawBlocked = true;
		}
	}
	return sawBlocked ? { kind: "blocked" } : { kind: "missing" };
}

// npm's .cmd runs a path relative to the shim, not the shim itself.
// That path can be a link into a directory the agent can replace.
function shimReachesBlocked(shimPath: string, roots: readonly string[]) {
	const ext = extname(shimPath).toLowerCase();
	if (ext !== ".cmd" && ext !== ".bat") return false;
	let text: string;
	try {
		text = readFileSync(shimPath, "utf8");
	} catch {
		return true;
	}
	const dir = dirname(shimPath);
	function reaches(candidate: string) {
		if (insideAny(roots, candidate)) return true;
		const resolved = resolveWithLinks(candidate);
		return resolved === undefined || insideAny(roots, resolved);
	}
	for (const match of text.matchAll(/%dp0%\\([^"%\r\n]*)/gi)) {
		const parts = (match[1] ?? "")
			.split(/[\\/]+/)
			.filter((part) => part !== "");
		const target = parts.length === 0 ? dir : join(dir, ...parts);
		if (reaches(target)) return true;
	}
	return false;
}

// Prefer a PATH hit outside the blocked roots. Otherwise use the copy in
// System32, and only when that copy is outside them too.
export function trustedCommand(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
	systemName?: string,
): string | undefined {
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
	if (insideAny(roots, real) || insideAny(roots, candidate)) {
		return undefined;
	}
	return real;
}

export function quoteCmd(value: string) {
	return `"${value.replace(/%/g, "%%").replace(/"/g, '""')}"`;
}

export function commandProcessor(
	cwd: string,
	env: NodeJS.ProcessEnv,
	blocked: readonly string[],
) {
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
}

const commandExtensions = new Set([".cmd", ".bat"]);

export function spawnTarget(
	command: string,
	args: readonly string[],
	platform = process.platform,
	options?: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		blocked?: readonly string[];
	},
): { command: string; args: string[]; verbatim: boolean } {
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
}
