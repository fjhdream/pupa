import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readlinkSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
} from "node:path";
import { z } from "zod";
import {
	AllowedDomain,
	unsandboxedStartupVariables,
	VariableName,
	variableNamePattern,
} from "../../../packages/contract/src/permissions.ts";
import {
	isLoopbackHostname,
	isTailnetFqdn,
	isTailnetIp,
	isTailscaleQuad100,
	normalizeHostname,
} from "../loopback.ts";

export { AllowedDomain, unsandboxedStartupVariables, VariableName };

export type SandboxSettings = {
	enabled: boolean;
	failIfUnavailable: boolean;
	autoAllowBashIfSandboxed: boolean;
	allowUnsandboxedCommands: boolean;
	filesystem: {
		denyRead: string[];
		allowRead: string[];
		allowWrite: string[];
		denyWrite?: string[];
	};
	network: {
		allowedDomains: string[];
		strictAllowlist: boolean;
	};
	credentials: {
		envVars: { name: string; mode: "deny" }[];
	};
};

export const ReadablePath = z
	.string()
	.trim()
	.transform((path) =>
		path.startsWith("~/") ? join(homedir(), path.slice(2)) : path,
	)
	.refine(isAbsolute, "must be an absolute path or start with ~/");

export type Isolation = {
	denyRead: readonly string[];
	allowRead: readonly string[];
	allowDomains: readonly string[];
	allowEnv: readonly string[];
};

export const agentDomains = [
	"registry.npmjs.org",
	"registry.yarnpkg.com",
	"jsr.io",
	"pypi.org",
	"files.pythonhosted.org",
	"crates.io",
	"index.crates.io",
	"static.crates.io",
	"proxy.golang.org",
	"sum.golang.org",
	"rubygems.org",
	"repo.maven.apache.org",
	"github.com",
	"api.github.com",
	"codeload.github.com",
	"*.githubusercontent.com",
];

const toolInstalls = [
	".nvm",
	".volta",
	".bun",
	".deno",
	".cargo",
	".rustup",
	".local",
	".pyenv",
	".rbenv",
	".asdf",
	"Library/pnpm",
];

export const agentTools = [
	"Bash",
	"Read",
	"Edit",
	"Write",
	"NotebookEdit",
	"Glob",
	"Grep",
	"Task",
	"WebSearch",
	"Skill",
];

const maxLinks = 40;

const realpathOf = (path: string) => {
	try {
		return realpathSync.native(path);
	} catch {
		return undefined;
	}
};

const linkTargetOf = (path: string) => {
	try {
		return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
	} catch {
		return undefined;
	}
};

const realOf = (path: string, links = 0): string | undefined => {
	if (links > maxLinks) return undefined;
	const real = realpathOf(path);
	if (real !== undefined) return real;
	const target = linkTargetOf(path);
	if (target !== undefined) {
		return realOf(resolve(dirname(path), target), links + 1);
	}
	const parent = dirname(path);
	if (parent === path) return undefined;
	const realParent = realOf(parent, links);
	return realParent === undefined
		? undefined
		: join(realParent, basename(path));
};

const realOrSelf = (path: string) => realpathOf(path) ?? path;

const splitPathSegments = (input: string) =>
	(sep === "\\" ? input.split(/[\\/]+/) : input.split("/")).filter(
		(part) => part !== "",
	);

const walkPosixPath = (
	rawPath: string,
	workspace: string,
): { real: string; visited: string[] } | undefined => {
	const visited: string[] = [];
	let current: string;
	let rest: string[];
	if (isAbsolute(rawPath)) {
		const root = parse(rawPath).root;
		current = root;
		rest = splitPathSegments(rawPath.slice(root.length));
	} else {
		const realWorkspace = realOf(workspace);
		if (realWorkspace === undefined) return undefined;
		current = realWorkspace;
		rest = splitPathSegments(rawPath);
	}
	let links = 0;
	while (rest.length > 0) {
		const seg = rest.shift();
		if (seg === undefined || seg === "" || seg === ".") continue;
		if (seg === "..") {
			current = dirname(current);
			continue;
		}
		const next = join(current, seg);
		const target = linkTargetOf(next);
		if (target !== undefined) {
			visited.push(next);
			links += 1;
			if (links > maxLinks) return undefined;
			if (isAbsolute(target)) {
				const targetRoot = parse(target).root;
				current = targetRoot;
				rest = [...splitPathSegments(target.slice(targetRoot.length)), ...rest];
			} else {
				rest = [...splitPathSegments(target), ...rest];
			}
			continue;
		}
		current = next;
	}
	visited.push(current);
	return { real: current, visited };
};

export const confineRuntimeDir = () =>
	join(homedir(), ".pupa", "confine-runtime");

const caseInsensitiveFs =
	process.platform === "darwin" || process.platform === "win32";

const withinDir = (root: string, path: string, foldCase = false) => {
	const r = foldCase ? root.toLowerCase() : root;
	const p = foldCase ? path.toLowerCase() : path;
	return p === r || p.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
};

const unique = (items: readonly string[]): string[] => {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const item of items) {
		if (!seen.has(item)) {
			seen.add(item);
			result.push(item);
		}
	}
	return result;
};

const sharedSocketParents = (home: string): Set<string> => {
	const dirs = new Set<string>([
		"/",
		"/tmp",
		"/private/tmp",
		"/var",
		"/private/var",
		"/var/run",
		"/private/var/run",
		"/run",
		"/etc",
		"/private/etc",
		"/Library",
		home,
		tmpdir(),
		realOrSelf(tmpdir()),
	]);
	const realHome = realpathOf(home);
	if (realHome !== undefined) dirs.add(realHome);
	return dirs;
};

export const tailscaleProtectedPaths = (
	home: string,
	env: Record<string, string | undefined> = process.env,
): string[] => {
	const paths: string[] = [
		"/Library/Tailscale",
		join(home, "Library/Group Containers/W5364U7YZB.io.tailscale.ipn.macos"),
		join(home, "Library/Containers/io.tailscale.ipn.macos"),
		"/var/run/tailscale",
		"/run/tailscale",
		"/var/lib/tailscale",
		"/etc/tailscale",
	];
	const socketCandidates = new Set<string>();
	for (const raw of [process.env.TAILSCALE_SOCKET, env.TAILSCALE_SOCKET]) {
		const trimmed = raw?.trim();
		if (trimmed !== undefined && trimmed !== "" && isAbsolute(trimmed)) {
			socketCandidates.add(resolve(trimmed));
		}
	}
	const sharedParents = sharedSocketParents(home);
	for (const socketPath of socketCandidates) {
		const parent = dirname(socketPath);
		if (
			parent !== socketPath &&
			parent !== parse(socketPath).root &&
			!sharedParents.has(parent) &&
			!paths.includes(parent)
		) {
			paths.push(parent);
		}
		if (!paths.includes(socketPath)) {
			paths.push(socketPath);
		}
	}
	return paths;
};

const tailscaleRoots = (
	home: string,
	env: Record<string, string | undefined> = process.env,
) =>
	unique(
		tailscaleProtectedPaths(home, env).flatMap((candidate) => {
			const real = realOf(candidate);
			return real !== undefined && real !== candidate
				? [candidate, real]
				: [candidate];
		}),
	);

const inTailscaleProtected = (path: string) =>
	tailscaleRoots(homedir()).some((root) =>
		withinDir(root, path, caseInsensitiveFs),
	);

const runtimeRoots = () => {
	const named = confineRuntimeDir();
	const real = realOf(named);
	return real !== undefined && real !== named ? [named, real] : [named];
};

const inConfineRuntime = (path: string) =>
	runtimeRoots().some((root) => withinDir(root, path));

export const scratchDirFor = (rootPath: string) =>
	join(
		realOrSelf(tmpdir()),
		"pupa-agent",
		createHash("sha256").update(rootPath).digest("hex").slice(0, 16),
	);

// The sandbox lets the agent write the scratch directory, so a later launch
// must not treat programs placed there as trusted.
export const blockedLaunchRoots = (rootPath: string, scratchDir?: string) => {
	const defaultScratch = scratchDirFor(rootPath);
	const roots = [rootPath, defaultScratch];
	if (
		scratchDir !== undefined &&
		scratchDir !== "" &&
		!roots.includes(scratchDir)
	) {
		roots.push(scratchDir);
	}
	roots.push(confineRuntimeDir());
	return roots;
};

const expandStoredPath = (path: string) =>
	path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

type ReadShield = {
	root: string;
	blockInside: boolean;
	foldCase?: boolean;
};

// Claude's allow list punches a hole through a broader deny. An agent path
// must not name a denied directory, something inside it, or a parent of it.
const reopensDeniedRead = (path: string, shield: ReadShield) => {
	const real = realOf(shield.root);
	const roots =
		real !== undefined && real !== shield.root
			? [shield.root, real]
			: [shield.root];
	const fold = shield.foldCase ?? false;
	return roots.some((root) => {
		if (withinDir(path, root, fold)) return true;
		return shield.blockInside && withinDir(root, path, fold);
	});
};

const blocksTailscaleRead = (
	path: string,
	shields: readonly ReadShield[],
): boolean => {
	const resolved = realOf(expandStoredPath(path));
	if (resolved === undefined) return true;
	return shields.some((shield) => reopensDeniedRead(resolved, shield));
};

const agentReadPaths = (
	paths: readonly string[],
	home: string,
	denyRead: readonly string[],
	protectedRead: readonly string[],
	extraShields: readonly ReadShield[],
) => {
	const shields: ReadShield[] = [
		{ root: home, blockInside: false },
		...denyRead.map((root) => ({ root, blockInside: true })),
		{ root: confineRuntimeDir(), blockInside: true },
		...protectedRead.map((root) => ({ root, blockInside: true })),
		...extraShields,
	];
	const kept: string[] = [];
	for (const stored of paths) {
		// realpath stops at a dangling link. Walk the link and the deepest
		// existing ancestor so the target is what the shield sees.
		const resolved = realOf(expandStoredPath(stored));
		if (resolved === undefined) continue;
		if (shields.some((shield) => reopensDeniedRead(resolved, shield))) continue;
		if (!kept.includes(resolved)) kept.push(resolved);
	}
	return kept;
};

const stripSandboxHostDecorations = (raw: string): string => {
	let value = raw.trim().toLowerCase();
	if (value.startsWith("*.")) {
		value = value.slice(2);
	} else if (value.startsWith(".")) {
		value = value.slice(1);
	}
	const slash = value.indexOf("/");
	if (slash !== -1) {
		value = value.slice(0, slash);
	}
	if (value.startsWith("[")) {
		const close = value.indexOf("]");
		if (close !== -1) {
			const tail = value.slice(close + 1);
			if (tail === "" || /^:\d+$/.test(tail)) {
				value = value.slice(0, close + 1);
			}
		}
	} else {
		const firstColon = value.indexOf(":");
		const lastColon = value.lastIndexOf(":");
		if (
			firstColon !== -1 &&
			firstColon === lastColon &&
			/^\d+$/.test(value.slice(firstColon + 1))
		) {
			value = value.slice(0, firstColon);
		}
	}
	return value;
};

const blockedDomainSuffixes = [
	"localhost",
	"quad100",
	"local-tailscaled.sock",
	"ts.net",
	"beta.tailscale.net",
	"tailscale.com",
] as const;

export const isBlockedSandboxDomain = (domain: string): boolean => {
	const host = stripSandboxHostDecorations(domain);
	if (host === "" || host === "*") return true;
	const withoutTrailingDot =
		host.length > 1 && host.endsWith(".") && !host.endsWith("..")
			? host.slice(0, -1)
			: host;
	for (const candidate of [host, withoutTrailingDot]) {
		const norm = normalizeHostname(candidate);
		if (norm === "" || norm === "*" || norm === "0.0.0.0" || norm === "::") {
			return true;
		}
		if (
			isLoopbackHostname(candidate) ||
			isTailscaleQuad100(candidate) ||
			isTailnetIp(candidate, { allowQuad100: true }) ||
			isTailnetFqdn(candidate)
		) {
			return true;
		}
		if (
			blockedDomainSuffixes.some(
				(suffix) => norm === suffix || norm.endsWith(`.${suffix}`),
			)
		) {
			return true;
		}
		if (
			/^127\.(?:\d{1,3}|\*)(?:\.(?:\d{1,3}|\*)){0,2}$/.test(norm) ||
			/^100\.\*(?:\.(?:\d{1,3}|\*)){0,2}$/.test(norm) ||
			/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,3}|\*)(?:\.(?:\d{1,3}|\*))?$/.test(
				norm,
			)
		) {
			return true;
		}
	}
	return false;
};

export const sandboxFor = ({
	rootPath,
	scratchDir = scratchDirFor(rootPath),
	home,
	isolation,
	env,
	agentAllowRead = [],
	agentAllowDomains = [],
	agentAllowEnv = [],
	protectedRead = [],
	enabled = true,
}: {
	rootPath: string;
	scratchDir?: string;
	home: string;
	isolation: Isolation;
	env: Record<string, string | undefined>;
	agentAllowRead?: readonly string[];
	agentAllowDomains?: readonly string[];
	agentAllowEnv?: readonly string[];
	protectedRead?: readonly string[];
	enabled?: boolean;
}): SandboxSettings => {
	const tailscalePaths = tailscaleProtectedPaths(home, env);
	const tailscaleDeny = tailscaleRoots(home, env);
	const tailscaleShields: ReadShield[] = tailscalePaths.map((root) => ({
		root,
		blockInside: true,
		foldCase: caseInsensitiveFs,
	}));
	const denyRead = unique([
		home,
		...isolation.denyRead.map(realOrSelf),
		...tailscaleDeny,
	]);
	const needsScratchRead =
		!withinDir(rootPath, scratchDir) &&
		denyRead.some(
			(denied) => scratchDir !== denied && withinDir(denied, scratchDir),
		) &&
		!denyRead.some((denied) => withinDir(scratchDir, denied));
	return {
		enabled,
		failIfUnavailable: enabled,
		autoAllowBashIfSandboxed: true,
		allowUnsandboxedCommands: !enabled,
		filesystem: {
			denyRead,
			allowRead: [
				rootPath,
				...(needsScratchRead ? [scratchDir] : []),
				...toolInstalls.map((dir) => join(home, dir)).filter(existsSync),
				...isolation.allowRead
					.filter((path) => !blocksTailscaleRead(path, tailscaleShields))
					.map(realOrSelf),
				...agentReadPaths(
					agentAllowRead,
					home,
					isolation.denyRead,
					protectedRead,
					tailscaleShields,
				),
			],
			allowWrite: [scratchDir],
		},
		network: {
			allowedDomains: [
				...agentDomains,
				...isolation.allowDomains,
				...agentAllowDomains,
			].filter((domain) => !isBlockedSandboxDomain(domain)),
			strictAllowlist: true,
		},
		credentials: {
			envVars: hiddenFromCommands(env, [
				...isolation.allowEnv,
				...agentAllowEnv,
			]).map((name) => ({
				name,
				mode: "deny",
			})),
		},
	};
};

const proxyVariables = new Set([
	"http_proxy",
	"https_proxy",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"all_proxy",
	"ALL_PROXY",
]);

const toolSettings = (scratchDir: string) => ({
	GIT_CONFIG_GLOBAL: join(scratchDir, "gitconfig"),
	npm_config_userconfig: join(scratchDir, "npmrc"),
	npm_config_cache: join(scratchDir, "npm"),
	npm_config_store_dir: join(scratchDir, "pnpm-store"),
	YARN_CACHE_FOLDER: join(scratchDir, "yarn"),
	PIP_CACHE_DIR: join(scratchDir, "pip"),
	XDG_CACHE_HOME: join(scratchDir, "cache"),
});

const gitIdentity =
	"[user]\n\tname = Pupa Agent\n\temail = agent@pupa.invalid\n";

const createIfMissing = (path: string, content: string) => {
	try {
		writeFileSync(path, content, { flag: "wx" });
	} catch (error) {
		if (
			!(error instanceof Error && "code" in error && error.code === "EEXIST")
		) {
			throw error;
		}
	}
};

export const prepareScratchDir = (scratchDir: string) => {
	try {
		if (lstatSync(scratchDir).isSymbolicLink()) {
			throw new Error(`Scratch directory cannot be a symlink: ${scratchDir}`);
		}
	} catch (error) {
		if (
			!(error instanceof Error && "code" in error && error.code === "ENOENT")
		) {
			throw error;
		}
	}
	mkdirSync(scratchDir, { recursive: true });
	const settings = toolSettings(scratchDir);
	createIfMissing(settings.GIT_CONFIG_GLOBAL, gitIdentity);
	createIfMissing(settings.npm_config_userconfig, "");
};

const tailscaleExactEnvVars = new Set([
	"TS_AUTHKEY",
	"TS_SOCKET",
	"TS_STATE_DIR",
	"TS_STATEDIR",
	"TS_HOSTNAME",
	"TS_USERSPACE",
	"TS_EXTRA_ARGS",
	"TS_TAILSCALED_EXTRA_ARGS",
	"TS_ROUTES",
	"TS_CERT_DOMAIN",
	"TS_API_KEY",
	"TS_OAUTH_CLIENT_SECRET",
]);

const isTailscaleEnvVar = (name: string): boolean => {
	const upper = name.toUpperCase();
	return (
		upper.startsWith("TAILSCALE_") ||
		upper.startsWith("TS_STATE") ||
		upper.startsWith("TS_CERT") ||
		tailscaleExactEnvVars.has(upper)
	);
};

export const agentEnvironment = (
	env: NodeJS.ProcessEnv,
	scratchDir: string,
): Record<string, string | undefined> => ({
	...Object.fromEntries(
		Object.entries(env).filter(
			([name]) =>
				variableNamePattern.test(name) &&
				!proxyVariables.has(name) &&
				!name.startsWith("PUPA_") &&
				name.toUpperCase() !== "DATABASE_URL" &&
				!isTailscaleEnvVar(name),
		),
	),
	...toolSettings(scratchDir),
});

const commandVariables = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"COLORTERM",
	"TMPDIR",
	"TZ",
	"LANG",
	"LANGUAGE",
	"PWD",
	"OLDPWD",
	"SHLVL",
	"MANPATH",
	"INFOPATH",
	"NVM_DIR",
	"NVM_BIN",
	"NVM_INC",
	"PNPM_HOME",
	"VOLTA_HOME",
	"BUN_INSTALL",
	"DENO_INSTALL",
	"CARGO_HOME",
	"RUSTUP_HOME",
	"GOPATH",
	"GOROOT",
	"GOBIN",
	"JAVA_HOME",
	"PYENV_ROOT",
	"RBENV_ROOT",
	"ASDF_DIR",
	"ASDF_DATA_DIR",
	"HOMEBREW_PREFIX",
	"HOMEBREW_CELLAR",
	"HOMEBREW_REPOSITORY",
	...Object.keys(toolSettings("")),
]);

export const hiddenFromCommands = (
	env: Record<string, string | undefined>,
	allowEnv: readonly string[],
): string[] =>
	Object.keys(env).filter(
		(name) =>
			name.toUpperCase() === "DATABASE_URL" ||
			isTailscaleEnvVar(name) ||
			(!commandVariables.has(name) &&
				!name.startsWith("LC_") &&
				!allowEnv.includes(name)),
	);

const protectedDirs = new Set([".git", ".claude", ".vscode", ".idea"]);
const protectedFiles = new Set([
	".gitconfig",
	".gitmodules",
	".bashrc",
	".bash_profile",
	".zshrc",
	".zprofile",
	".profile",
	".ripgreprc",
	".mcp.json",
]);

const isProtected = (within: string) => {
	const parts = within.toLowerCase().split(sep);
	return (
		parts.some((part) => protectedDirs.has(part)) ||
		protectedFiles.has(parts.at(-1) ?? "")
	);
};

const globChars = /[*?[\]{}]/;

const literalRoot = (pattern: string) => {
	const parts = pattern.split("/");
	const firstGlob = parts.findIndex((part) => globChars.test(part));
	if (firstGlob === -1) return pattern;
	const root = parts.slice(0, firstGlob).join("/");
	if (root !== "") return root;
	return isAbsolute(pattern) ? "/" : ".";
};

const FilePath = z.object({ file_path: z.string() });
const NotebookPath = z.object({ notebook_path: z.string() });
const GrepInput = z.object({ path: z.string().optional() });
const GlobInput = z.object({
	pattern: z.string(),
	path: z.string().optional(),
});

type Access =
	| { kind: "none" }
	| { kind: "unreadable" }
	| { kind: "outside" }
	| { kind: "files"; paths: string[]; write: boolean };

const climbs = (path: string) => path.split(/[\\/]/).includes("..");

const files = <T>(
	schema: z.ZodType<T>,
	input: unknown,
	paths: (parsed: T) => string[],
	write: boolean,
): Access => {
	const parsed = schema.safeParse(input);
	return parsed.success
		? { kind: "files", paths: paths(parsed.data), write }
		: { kind: "unreadable" };
};

const accessOf = (
	tool: string,
	input: unknown,
	allowOutside: boolean,
): Access => {
	switch (tool) {
		case "Read":
			return files(FilePath, input, ({ file_path }) => [file_path], false);
		case "Write":
		case "Edit":
			return files(FilePath, input, ({ file_path }) => [file_path], true);
		case "NotebookEdit":
			return files(
				NotebookPath,
				input,
				({ notebook_path }) => [notebook_path],
				true,
			);
		case "Grep":
			return files(GrepInput, input, ({ path }) => [path ?? "."], false);
		case "Glob": {
			const glob = GlobInput.safeParse(input);
			if (!allowOutside && glob.success && climbs(glob.data.pattern)) {
				return { kind: "outside" };
			}
			return files(
				GlobInput,
				input,
				({ pattern, path = "." }) => [
					path,
					isAbsolute(pattern)
						? literalRoot(pattern)
						: join(path, literalRoot(pattern)),
				],
				false,
			);
		}
		default:
			return { kind: "none" };
	}
};

export type ToolVerdict =
	| { allowed: true }
	| { allowed: false; reason: string };

const outside: ToolVerdict = {
	allowed: false,
	reason:
		"Pupa keeps this agent's file tools inside its working directory. Use a path inside it, written without ~ or .. segments.",
};

const homePath = (path: string) =>
	path === "~" ? homedir() : expandStoredPath(path);

const verdictFor = (
	path: string,
	write: boolean,
	workspace: string,
	allowOutside: boolean,
): ToolVerdict => {
	if (!allowOutside && (path.startsWith("~") || climbs(path))) return outside;
	const expanded = allowOutside ? homePath(path) : path;
	const walked = walkPosixPath(expanded, workspace);
	if (walked === undefined) {
		return allowOutside
			? {
					allowed: false,
					reason:
						"Pupa could not resolve this path, so the file tool was refused.",
				}
			: outside;
	}
	const { real, visited } = walked;
	if (visited.some((name) => inConfineRuntime(name))) {
		return {
			allowed: false,
			reason:
				"Pupa does not let the agent change the program that checks its file tools.",
		};
	}
	if (visited.some((name) => inTailscaleProtected(name))) {
		return {
			allowed: false,
			reason:
				"Pupa does not let the agent access Tailscale sockets or daemon credentials.",
		};
	}
	const realWorkspace = realOf(workspace);
	const workspaceRoots =
		realWorkspace !== undefined && realWorkspace !== workspace
			? [workspace, realWorkspace]
			: [workspace];
	const outsideOf = (root: string, name: string) => {
		const within = relative(root, name);
		return (
			within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)
		);
	};
	if (workspaceRoots.every((root) => outsideOf(root, real)) && !allowOutside) {
		return outside;
	}
	if (write) {
		let blocked: string | undefined;
		for (const root of workspaceRoots) {
			for (const name of visited) {
				const within = relative(root, name);
				if (
					within !== ".." &&
					!within.startsWith(`..${sep}`) &&
					!isAbsolute(within) &&
					isProtected(within)
				) {
					blocked = within;
					break;
				}
			}
			if (blocked !== undefined) break;
		}
		if (blocked !== undefined) {
			return {
				allowed: false,
				reason: `Pupa does not let the agent change ${blocked}, because programs run it outside the sandbox.`,
			};
		}
	}
	return { allowed: true };
};

export const fileToolVerdict = ({
	tool,
	input,
	workspace,
	allowOutside = false,
}: {
	tool: string;
	input: unknown;
	workspace: string;
	allowOutside?: boolean;
}): ToolVerdict => {
	const access = accessOf(tool, input, allowOutside);
	switch (access.kind) {
		case "none":
			return { allowed: true };
		case "unreadable":
			return {
				allowed: false,
				reason: `Pupa could not find the path in this ${tool} call.`,
			};
		case "outside":
			return outside;
		case "files":
			return (
				access.paths
					.map((path) =>
						verdictFor(path, access.write, workspace, allowOutside),
					)
					.find((verdict) => !verdict.allowed) ?? { allowed: true }
			);
		default: {
			const _exhaustive: never = access;
			return _exhaustive;
		}
	}
};
