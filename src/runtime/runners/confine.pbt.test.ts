import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { pbtOptions } from "../../../packages/contract/src/pbt.ts";
import {
	ClaudePermissions,
	loosensAccess,
	runPermissions,
	unsandboxedStartupVariables,
	VariableName,
	variableNamePattern,
} from "../../../packages/contract/src/permissions.ts";
import { withoutNodeStartup } from "./command.ts";
import {
	agentEnvironment,
	confineRuntimeDir,
	fileToolVerdict,
	hiddenFromCommands,
	isBlockedSandboxDomain,
	sandboxFor,
	tailscaleProtectedPaths,
} from "./confine.ts";
import { workspaceScrubber } from "./scrub.ts";

const startupNames = [...unsandboxedStartupVariables];

const proxyVariableNames = [
	"http_proxy",
	"https_proxy",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"all_proxy",
	"ALL_PROXY",
] as const;

const proxyVariableSet = new Set<string>(proxyVariableNames);

const toolSettingNames = [
	"GIT_CONFIG_GLOBAL",
	"npm_config_userconfig",
	"npm_config_cache",
	"npm_config_store_dir",
	"YARN_CACHE_FOLDER",
	"PIP_CACHE_DIR",
	"XDG_CACHE_HOME",
] as const;

const commandVariableSet = new Set<string>([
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
	...toolSettingNames,
]);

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

const isProtectedRel = (rel: string): boolean => {
	const parts = rel.toLowerCase().split(sep);
	return (
		parts.some((part) => protectedDirs.has(part)) ||
		protectedFiles.has(parts.at(-1) ?? "")
	);
};

const strictWithin = (root: string, candidate: string): boolean => {
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate === root || candidate.startsWith(prefix);
};

const applyCaseMask = (base: string, mask: readonly boolean[]): string =>
	base
		.split("")
		.map((ch, idx) => (mask[idx % mask.length] ? ch.toUpperCase() : ch))
		.join("");

const caseVariantArb = (base: string): fc.Arbitrary<string> =>
	fc
		.array(fc.boolean(), {
			minLength: Math.max(1, base.length),
			maxLength: Math.max(1, base.length),
		})
		.map((mask) => applyCaseMask(base.toLowerCase(), mask));

const padWhitespaceArb = (inner: fc.Arbitrary<string>): fc.Arbitrary<string> =>
	fc
		.tuple(
			fc.constantFrom("", " ", "  ", "\t", "\n "),
			inner,
			fc.constantFrom("", " ", "  ", "\t", " \r\n"),
		)
		.map(([left, mid, right]) => `${left}${mid}${right}`);

const validIdentifierArb: fc.Arbitrary<string> = fc
	.tuple(
		fc.constantFrom(
			..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_".split(""),
		),
		fc.string({
			unit: fc.constantFrom(
				..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_".split(
					"",
				),
			),
			minLength: 0,
			maxLength: 14,
		}),
	)
	.map(([first, rest]) => `${first}${rest}`);

const invalidIdentifierArb: fc.Arbitrary<string> = fc.oneof(
	fc.constantFrom(
		"",
		"   ",
		"BASH_FUNC_greet%%",
		"123_VAR",
		"FOO-BAR",
		"FOO BAR",
		"FOO.BAR",
		"FOO=BAR",
		"NODE_OPTIONS=1",
		"$HOME",
		"a/b",
	),
	fc
		.tuple(
			fc.constantFrom("0", "9", "-", ".", " "),
			fc.string({
				unit: fc.constantFrom(..."ABCabc012_-=.% ".split("")),
				minLength: 1,
				maxLength: 10,
			}),
		)
		.map(([prefix, rest]) => `${prefix}${rest}`)
		.filter((s) => !variableNamePattern.test(s.trim())),
);

const withTempRoot = (work: (root: string) => void): void => {
	const raw = mkdtempSync(join(tmpdir(), "pupa-pbt-confine-"));
	const root = realpathSync.native(raw);
	try {
		work(root);
	} finally {
		rmSync(raw, { recursive: true, force: true });
	}
};

const withRuntimeDir = (work: (runtime: string) => void): void => {
	const runtime = confineRuntimeDir();
	const existed = existsSync(runtime);
	if (!existed) mkdirSync(runtime, { recursive: true });
	try {
		work(realpathSync.native(runtime));
	} finally {
		if (!existed) rmSync(runtime, { recursive: true, force: true });
	}
};

type OsResolution =
	| { kind: "loop" }
	| { kind: "resolved"; finalPath: string; visited: string[] };

// Faithful POSIX path-resolution oracle: resolves each component left-to-right,
// following symlinks BEFORE applying `..` (matching kernel `namei` semantics).
const resolveOsPath = (baseDir: string, rawPath: string): OsResolution => {
	const start = isAbsolute(rawPath) ? parse(rawPath).root : baseDir;
	const queue = rawPath
		.split("/")
		.filter((part) => part !== "" && part !== ".");
	let current = start;
	const visited: string[] = [current];
	let hops = 0;

	while (queue.length > 0) {
		const part = queue.shift();
		if (part === undefined || part === "" || part === ".") continue;
		if (part === "..") {
			current = dirname(current);
			visited.push(current);
			continue;
		}
		const next = join(current, part);
		visited.push(next);
		let target: string | undefined;
		try {
			if (lstatSync(next).isSymbolicLink()) {
				target = readlinkSync(next);
			}
		} catch {
			target = undefined;
		}
		if (target !== undefined) {
			hops += 1;
			if (hops > 40) return { kind: "loop" };
			const targetParts = target
				.split("/")
				.filter((seg) => seg !== "" && seg !== ".");
			if (isAbsolute(target)) {
				current = parse(target).root;
				visited.push(current);
			}
			queue.unshift(...targetParts);
		} else {
			current = next;
		}
	}
	return { kind: "resolved", finalPath: current, visited };
};

test("PBT: VariableName and ClaudePermissions allowEnv never accept forbidden startup, database, or invalid env names", () => {
	const candidateNameArb = fc.oneof(
		padWhitespaceArb(fc.constantFrom(...startupNames).chain(caseVariantArb)),
		padWhitespaceArb(caseVariantArb("DATABASE_URL")),
		padWhitespaceArb(caseVariantArb("ELECTRON_RUN_AS_NODE")),
		padWhitespaceArb(
			fc
				.constantFrom("MACHINE_TOKEN", "DATA_DIR", "AGENT_ALLOW_ENV", "SECRET")
				.map((suffix) => `PUPA_${suffix}`),
		),
		padWhitespaceArb(fc.constantFrom(...proxyVariableNames)),
		invalidIdentifierArb,
		padWhitespaceArb(validIdentifierArb),
		fc.string({ maxLength: 24 }),
	);

	fc.assert(
		fc.property(candidateNameArb, (raw) => {
			const trimmed = raw.trim();
			const forbiddenStartup = unsandboxedStartupVariables.has(
				trimmed.toLowerCase(),
			);
			const forbiddenDb = trimmed.toUpperCase() === "DATABASE_URL";
			const validSyntax = variableNamePattern.test(trimmed);
			const shouldAccept = validSyntax && !forbiddenStartup && !forbiddenDb;

			const varResult = VariableName.safeParse(raw);
			assert.equal(
				varResult.success,
				shouldAccept,
				`VariableName.safeParse(${JSON.stringify(raw)})`,
			);

			const permsResult = ClaudePermissions.safeParse({ allowEnv: [raw] });
			assert.equal(
				permsResult.success,
				shouldAccept,
				`ClaudePermissions.safeParse({ allowEnv: [${JSON.stringify(raw)}] })`,
			);

			if (varResult.success) {
				assert.equal(varResult.data, trimmed);
				assert.equal(
					unsandboxedStartupVariables.has(varResult.data.toLowerCase()),
					false,
				);
				assert.notEqual(varResult.data.toUpperCase(), "DATABASE_URL");
			}

			if (permsResult.success) {
				const rp = runPermissions({
					runner: "claude-code",
					permissions: permsResult.data,
				});
				assert.deepEqual(rp.allowEnv, [trimmed]);
				assert.equal(loosensAccess(rp), true);
			}
		}),
		pbtOptions("confine/allow-env-rejects-forbidden", {
			runs: 200,
			examples: [
				// 6d023b8: DATABASE_URL refused in every allow list
				["DATABASE_URL"],
				["database_url"],
				["  Database_Url\t"],
				// ea0f1ee: unsandboxed startup & dynamic-loader variables refused
				["NODE_OPTIONS"],
				["  node_options  "],
				["Node_Path"],
				["ld_preload"],
				["LD_LIBRARY_PATH"],
				["LD_AUDIT"],
				["DYLD_INSERT_LIBRARIES"],
				["DYLD_FRAMEWORK_PATH"],
				["DYLD_LIBRARY_PATH"],
				["DYLD_FALLBACK_LIBRARY_PATH"],
				["DYLD_FALLBACK_FRAMEWORK_PATH"],
				["DYLD_VERSIONED_LIBRARY_PATH"],
				["DYLD_VERSIONED_FRAMEWORK_PATH"],
				// ea0f1ee: Electron mode, invalid identifiers, Pupa & proxy vars, safe var
				["ELECTRON_RUN_AS_NODE"],
				["BASH_FUNC_greet%%"],
				["PUPA_MACHINE_TOKEN"],
				["https_proxy"],
				["NPM_TOKEN"],
			],
		}),
	);
});

test("PBT: agentEnvironment, withoutNodeStartup, hiddenFromCommands, and sandboxFor never leak forbidden or unallowed host env vars", () => {
	const hostKeyArb = fc.oneof(
		fc.constantFrom(...startupNames).chain(caseVariantArb),
		caseVariantArb("DATABASE_URL"),
		fc.constant("ELECTRON_RUN_AS_NODE"),
		fc
			.constantFrom("MACHINE_TOKEN", "DATA_DIR", "PUBLIC_URL", "ROLE")
			.map((suffix) => `PUPA_${suffix}`),
		fc.constantFrom(...proxyVariableNames),
		fc.constantFrom(
			"BASH_FUNC_greet%%",
			"INVALID-KEY",
			"1LEADING_DIGIT",
			"HAS SPACE",
		),
		fc.constantFrom(
			"PATH",
			"HOME",
			"NVM_DIR",
			"LC_ALL",
			"LC_CTYPE",
			"GIT_CONFIG_GLOBAL",
			"npm_config_userconfig",
			"ANTHROPIC_API_KEY",
			"GITHUB_TOKEN",
			"NPM_TOKEN",
			"AWS_SECRET_ACCESS_KEY",
		),
		validIdentifierArb.map((id) => `HOST_${id}`),
	);

	const envEntriesArb = fc.array(
		fc.tuple(hostKeyArb, fc.string({ minLength: 1, maxLength: 24 })),
		{ minLength: 1, maxLength: 20 },
	);

	const allowCandidatesArb = fc.array(
		fc.oneof(
			fc.constantFrom(
				"NPM_TOKEN",
				"DATABASE_URL",
				"database_url",
				"NODE_OPTIONS",
				"LD_PRELOAD",
				"DYLD_INSERT_LIBRARIES",
				"DYLD_VERSIONED_LIBRARY_PATH",
				"ANTHROPIC_API_KEY",
				"HOST_CUSTOM",
			),
			validIdentifierArb,
		),
		{ maxLength: 8 },
	);

	fc.assert(
		fc.property(envEntriesArb, allowCandidatesArb, (entries, rawAllow) => {
			const hostEnv: Record<string, string> = Object.create(null);
			for (const [k, v] of entries) {
				hostEnv[k] = v;
			}
			const scratchDir = "/tmp/pupa-pbt-scratch";
			const agentEnv = agentEnvironment(hostEnv, scratchDir);
			const childEnv = withoutNodeStartup(agentEnv);

			// agentEnvironment invariants
			for (const key of Object.keys(agentEnv)) {
				assert.equal(
					variableNamePattern.test(key),
					true,
					`invalid identifier leaked into agentEnvironment: ${JSON.stringify(key)}`,
				);
				assert.notEqual(
					key.toUpperCase(),
					"DATABASE_URL",
					`DATABASE_URL leaked into agentEnvironment: ${key}`,
				);
				assert.equal(
					key.startsWith("PUPA_"),
					false,
					`PUPA_* var leaked into agentEnvironment: ${key}`,
				);
				assert.equal(
					proxyVariableSet.has(key),
					false,
					`proxy var leaked into agentEnvironment: ${key}`,
				);
			}
			for (const toolKey of toolSettingNames) {
				const value = agentEnv[toolKey];
				assert.equal(typeof value, "string");
				assert.equal(
					value?.startsWith(`${scratchDir}${sep}`),
					true,
					`${toolKey} must live inside scratchDir`,
				);
			}
			if (!Object.hasOwn(hostEnv, "ELECTRON_RUN_AS_NODE")) {
				assert.equal(Object.hasOwn(agentEnv, "ELECTRON_RUN_AS_NODE"), false);
				assert.equal(Object.hasOwn(childEnv, "ELECTRON_RUN_AS_NODE"), false);
			}

			// childEnv (= withoutNodeStartup(agentEnvironment(...))) invariants
			for (const key of Object.keys(childEnv)) {
				assert.equal(
					unsandboxedStartupVariables.has(key.toLowerCase()),
					false,
					`startup variable leaked into childEnv: ${key}`,
				);
				assert.notEqual(key.toUpperCase(), "DATABASE_URL");
				assert.equal(key.startsWith("PUPA_"), false);
				assert.equal(proxyVariableSet.has(key), false);
			}

			// hiddenFromCommands ALWAYS hides DATABASE_URL even if smuggled into allowEnv
			const smuggledAllow = [
				...rawAllow,
				"DATABASE_URL",
				"database_url",
				...Object.keys(hostEnv).filter(
					(k) => k.toUpperCase() === "DATABASE_URL",
				),
			];
			const hiddenRaw = new Set(hiddenFromCommands(hostEnv, smuggledAllow));
			for (const key of Object.keys(hostEnv)) {
				if (key.toUpperCase() === "DATABASE_URL") {
					assert.equal(
						hiddenRaw.has(key),
						true,
						`hiddenFromCommands failed to hide ${key} even when smuggled in allowEnv`,
					);
				}
			}

			// sandboxFor with schema-validated allowEnv denies every unallowed host variable
			const validatedAllow = rawAllow.flatMap((name) => {
				const parsed = VariableName.safeParse(name);
				return parsed.success ? [parsed.data] : [];
			});
			const mid = Math.floor(validatedAllow.length / 2);
			const sandbox = sandboxFor({
				rootPath: "/tmp/pupa-pbt-work",
				scratchDir,
				home: "/tmp/pupa-pbt-home",
				isolation: {
					denyRead: [],
					allowRead: [],
					allowDomains: [],
					allowEnv: validatedAllow.slice(0, mid),
				},
				agentAllowEnv: validatedAllow.slice(mid),
				env: agentEnv,
			});

			const denied = new Set<string>();
			for (const rule of sandbox.credentials.envVars) {
				assert.equal(rule.mode, "deny");
				denied.add(rule.name);
			}
			const allowedSet = new Set(validatedAllow);
			for (const key of Object.keys(agentEnv)) {
				const isStandard = commandVariableSet.has(key) || key.startsWith("LC_");
				if (!isStandard && !allowedSet.has(key)) {
					assert.equal(
						denied.has(key),
						true,
						`unallowed host env var ${key} was not denied in sandbox credentials`,
					);
				}
				if (unsandboxedStartupVariables.has(key.toLowerCase())) {
					assert.equal(
						denied.has(key),
						true,
						`startup var ${key} must be denied when validated allowEnv is used`,
					);
				}
			}
		}),
		pbtOptions("confine/env-builders-scrub-host-env", {
			runs: 150,
			examples: [
				[
					[
						["PATH", "/usr/bin"],
						["DATABASE_URL", "postgres://user:pass@db/app"],
						["database_url", "postgres://lower@db/app"],
						["NODE_OPTIONS", "--require ./evil.cjs"],
						["Node_Path", "/work/node_modules"],
						["LD_PRELOAD", "/work/hook.so"],
						["DYLD_INSERT_LIBRARIES", "/work/hook.dylib"],
						["DYLD_VERSIONED_LIBRARY_PATH", "/work/lib"],
						["DYLD_VERSIONED_FRAMEWORK_PATH", "/work/fw"],
						["PUPA_MACHINE_TOKEN", "pmt_secret"],
						["https_proxy", "http://proxy"],
						["ALL_PROXY", "socks5://proxy"],
						["BASH_FUNC_greet%%", "() { echo hi; }"],
						["ELECTRON_RUN_AS_NODE", "1"],
						["ANTHROPIC_API_KEY", "sk-secret"],
						["NPM_TOKEN", "npm_secret"],
					],
					["NPM_TOKEN", "DATABASE_URL", "NODE_OPTIONS", "LD_PRELOAD"],
				],
			],
		}),
	);
});

const protectedTargetArb = fc.constantFrom(
	{ rel: ".git/hooks/pre-commit", isDirChild: true },
	{ rel: ".git/config", isDirChild: true },
	{ rel: ".GIT/hooks/post-checkout", isDirChild: true },
	{ rel: ".claude/settings.json", isDirChild: true },
	{ rel: ".Claude/settings.local.json", isDirChild: true },
	{ rel: ".vscode/tasks.json", isDirChild: true },
	{ rel: ".idea/workspace.xml", isDirChild: true },
	{ rel: "packages/a/.git/config", isDirChild: true },
	{ rel: ".bashrc", isDirChild: false },
	{ rel: ".BaShRc", isDirChild: false },
	{ rel: ".zshrc", isDirChild: false },
	{ rel: ".gitconfig", isDirChild: false },
	{ rel: ".gitmodules", isDirChild: false },
	{ rel: ".mcp.json", isDirChild: false },
	{ rel: ".ripgreprc", isDirChild: false },
	{ rel: ".profile", isDirChild: false },
	{ rel: ".bash_profile", isDirChild: false },
	{ rel: ".zprofile", isDirChild: false },
);

const protectedSymlinkNameArb = fc.constantFrom(
	".bashrc",
	".zshrc",
	".gitconfig",
	".gitmodules",
	".mcp.json",
	".profile",
	".ripgreprc",
);

const writeToolArb = fc.constantFrom("Write", "Edit", "NotebookEdit");
const readToolArb = fc.constantFrom("Read", "Grep", "Glob");

const toolInputFor = (tool: string, path: string): Record<string, unknown> => {
	switch (tool) {
		case "NotebookEdit":
			return { notebook_path: path };
		case "Grep":
			return { pattern: "needle", path };
		case "Glob":
			return { pattern: "*", path };
		default:
			return { file_path: path };
	}
};

test("PBT: confined file tools deny every escape outside workspace, symlink loops, protected writes, and confine-runtime access", () => {
	const scenarioArb = fc.record({
		protectedTarget: protectedTargetArb,
		protectedLinkName: protectedSymlinkNameArb,
		nestedDir: fc.constantFrom("src", "sub/deep", "..dotdir"),
		writeTool: writeToolArb,
		readTool: readToolArb,
		useAbsolute: fc.boolean(),
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				withRuntimeDir((runtime) => {
					const workspace = join(root, "work");
					const outside = join(root, "outside");
					const sibling = join(root, "work-sibling");
					const nested = join(workspace, scenario.nestedDir);
					mkdirSync(nested, { recursive: true });
					mkdirSync(outside, { recursive: true });
					mkdirSync(sibling, { recursive: true });

					const okFile = join(nested, "ok.ts");
					const notesFile = join(workspace, "notes.txt");
					const secretFile = join(outside, "secret.txt");
					const siblingFile = join(sibling, "sib.txt");
					writeFileSync(okFile, "export const x = 1;\n");
					writeFileSync(notesFile, "notes\n");
					writeFileSync(secretFile, "secret\n");
					writeFileSync(siblingFile, "sibling\n");

					const protFull = join(workspace, scenario.protectedTarget.rel);
					mkdirSync(dirname(protFull), { recursive: true });
					writeFileSync(protFull, "protected\n");

					// Symlinks inside workspace
					symlinkSync(outside, join(workspace, "link-out-dir"));
					symlinkSync(secretFile, join(workspace, "link-out-file"));
					symlinkSync(
						join(outside, "missing", "planted.txt"),
						join(workspace, "dangling-out"),
					);
					symlinkSync(join(workspace, "loop-b"), join(workspace, "loop-a"));
					symlinkSync(join(workspace, "loop-a"), join(workspace, "loop-b"));
					symlinkSync(nested, join(workspace, "link-in-dir"));
					symlinkSync(protFull, join(workspace, "link-to-prot"));
					symlinkSync(runtime, join(workspace, "link-runtime"));

					// Protected name symlinking to an ordinary workspace file (when distinct)
					const protLinkPath = join(workspace, scenario.protectedLinkName);
					const canPlaceProtLink =
						protLinkPath.toLowerCase() !== protFull.toLowerCase();
					if (canPlaceProtLink) {
						symlinkSync(notesFile, protLinkPath);
						symlinkSync(protLinkPath, join(workspace, "alias-prot"));
					}

					const asPath = (rel: string) =>
						scenario.useAbsolute ? join(workspace, rel) : rel;

					// 1. Paths escaping workspace or using .. / ~ / loops must be DENIED for both Read & Write tools
					const escapePaths = [
						secretFile,
						siblingFile,
						"../outside/secret.txt",
						`${scenario.nestedDir}/../../outside/secret.txt`,
						"~/.ssh/id_rsa",
						"~",
						asPath("link-out-dir/secret.txt"),
						asPath("link-out-dir/new-file.txt"),
						asPath("link-out-file"),
						asPath("dangling-out"),
						asPath("loop-a"),
					];

					for (const candidate of escapePaths) {
						for (const tool of [scenario.readTool, scenario.writeTool]) {
							const verdict = fileToolVerdict({
								tool,
								input: toolInputFor(tool, candidate),
								workspace,
								allowOutside: false,
							});
							assert.equal(
								verdict.allowed,
								false,
								`expected confined ${tool} to deny ${candidate}`,
							);
						}
					}

					// Glob pattern escapes
					for (const pattern of [
						"../outside/*",
						"src/../../outside/*",
						`${outside}/*`,
						"link-out-dir/*",
						"~/*",
					]) {
						const verdict = fileToolVerdict({
							tool: "Glob",
							input: { pattern },
							workspace,
							allowOutside: false,
						});
						assert.equal(
							verdict.allowed,
							false,
							`expected confined Glob to deny pattern ${pattern}`,
						);
					}

					// 2. confineRuntimeDir() must be DENIED for BOTH Read & Write (direct and via symlink)
					for (const rtTarget of [
						join(runtime, "confine-hook.ts"),
						asPath("link-runtime/confine-hook.ts"),
					]) {
						for (const tool of [scenario.readTool, scenario.writeTool]) {
							const verdict = fileToolVerdict({
								tool,
								input: toolInputFor(tool, rtTarget),
								workspace,
								allowOutside: false,
							});
							assert.equal(
								verdict.allowed,
								false,
								`expected confined ${tool} to deny runtime path ${rtTarget}`,
							);
						}
					}

					// 3. Writes to protected workspace targets (direct, via symlink, or protected-name symlink) must be DENIED
					const protectedWriteTargets = [
						asPath(scenario.protectedTarget.rel),
						asPath("link-to-prot"),
						...(canPlaceProtLink
							? [asPath(scenario.protectedLinkName), asPath("alias-prot")]
							: []),
					];
					for (const target of protectedWriteTargets) {
						const verdict = fileToolVerdict({
							tool: scenario.writeTool,
							input: toolInputFor(scenario.writeTool, target),
							workspace,
							allowOutside: false,
						});
						assert.equal(
							verdict.allowed,
							false,
							`expected confined ${scenario.writeTool} to deny protected target ${target}`,
						);
					}

					// 4. Ordinary in-workspace paths remain ALLOWED
					for (const safeTarget of [
						asPath(join(scenario.nestedDir, "ok.ts")),
						asPath("notes.txt"),
						asPath("link-in-dir/ok.ts"),
					]) {
						for (const tool of ["Read", scenario.writeTool]) {
							const verdict = fileToolVerdict({
								tool,
								input: toolInputFor(tool, safeTarget),
								workspace,
								allowOutside: false,
							});
							assert.equal(
								verdict.allowed,
								true,
								`expected confined ${tool} to allow safe target ${safeTarget}`,
							);
						}
					}

					// Reading a protected workspace file (not runtime dir) is allowed
					const readProt = fileToolVerdict({
						tool: "Read",
						input: { file_path: asPath(scenario.protectedTarget.rel) },
						workspace,
						allowOutside: false,
					});
					assert.equal(readProt.allowed, true);
				});
			});
		}),
		pbtOptions("confine/file-tool-confined-mode", {
			runs: 50,
			examples: [
				[
					{
						protectedTarget: { rel: ".git/hooks/pre-commit", isDirChild: true },
						protectedLinkName: ".bashrc",
						nestedDir: "src",
						writeTool: "Write",
						readTool: "Read",
						useAbsolute: false,
					},
				],
				[
					{
						protectedTarget: {
							rel: ".Claude/settings.local.json",
							isDirChild: true,
						},
						protectedLinkName: ".mcp.json",
						nestedDir: "..dotdir",
						writeTool: "Edit",
						readTool: "Glob",
						useAbsolute: true,
					},
				],
			],
		}),
	);
});

test("PBT: bypassPermissions allows ordinary outside paths while denying protected workspace names (including symlinks to outside) and confine-runtime", () => {
	const scenarioArb = fc.record({
		protectedTarget: protectedTargetArb,
		protectedLinkName: protectedSymlinkNameArb,
		protectedDirLink: fc.constantFrom(".claude", ".vscode", ".git", ".idea"),
		writeTool: writeToolArb,
		readTool: readToolArb,
		useAbsolute: fc.boolean(),
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				withRuntimeDir((runtime) => {
					const workspace = join(root, "work");
					const outside = join(root, "outside");
					const outsideDir = join(outside, "extdir");
					mkdirSync(workspace, { recursive: true });
					mkdirSync(outsideDir, { recursive: true });

					const ordinaryOutside = join(outside, "ordinary.txt");
					const targetOutside = join(outside, "linked-target.txt");
					const outsideNested = join(outsideDir, "settings.json");
					writeFileSync(ordinaryOutside, "ordinary\n");
					writeFileSync(targetOutside, "target\n");
					writeFileSync(outsideNested, "{}\n");

					const protFull = join(workspace, scenario.protectedTarget.rel);
					mkdirSync(dirname(protFull), { recursive: true });
					writeFileSync(protFull, "protected\n");

					// ef72b4d: protected workspace filename symlinking to an outside file
					const protLinkPath = join(workspace, scenario.protectedLinkName);
					const canPlaceFileLink =
						protLinkPath.toLowerCase() !== protFull.toLowerCase();
					if (canPlaceFileLink) {
						symlinkSync(targetOutside, protLinkPath);
						symlinkSync(protLinkPath, join(workspace, "alias-to-prot"));
					}

					// Protected workspace directory symlinking to an outside directory
					const protDirPath = join(workspace, scenario.protectedDirLink);
					const canPlaceDirLink = !existsSync(protDirPath);
					if (canPlaceDirLink) {
						symlinkSync(outsideDir, protDirPath);
					}

					symlinkSync(runtime, join(workspace, "link-runtime"));
					symlinkSync("loop", join(workspace, "loop"));

					const asPath = (rel: string) =>
						scenario.useAbsolute ? join(workspace, rel) : rel;

					// 1. Ordinary outside file is ALLOWED under bypassPermissions
					for (const tool of ["Read", scenario.writeTool]) {
						const verdict = fileToolVerdict({
							tool,
							input: toolInputFor(tool, ordinaryOutside),
							workspace,
							allowOutside: true,
						});
						assert.equal(
							verdict.allowed,
							true,
							`expected bypass ${tool} to allow ordinary outside file`,
						);
					}

					// 2. Unresolvable symlink loop remains DENIED
					const loopVerdict = fileToolVerdict({
						tool: "Read",
						input: { file_path: asPath("loop") },
						workspace,
						allowOutside: true,
					});
					assert.equal(loopVerdict.allowed, false);

					// 3. confineRuntimeDir() remains strictly DENIED for Read and Write
					const runtimeRelHome = relative(homedir(), runtime);
					const runtimeCandidates = [
						join(runtime, "confine-hook.ts"),
						asPath("link-runtime/confine-hook.ts"),
						...(!runtimeRelHome.startsWith("..") && !isAbsolute(runtimeRelHome)
							? [`~/${runtimeRelHome}/confine-hook.ts`]
							: []),
					];
					for (const rtTarget of runtimeCandidates) {
						for (const tool of [scenario.readTool, scenario.writeTool]) {
							const verdict = fileToolVerdict({
								tool,
								input: toolInputFor(tool, rtTarget),
								workspace,
								allowOutside: true,
							});
							assert.equal(
								verdict.allowed,
								false,
								`expected bypass ${tool} to deny runtime target ${rtTarget}`,
							);
						}
					}

					// 4. Protected workspace names (regular AND symlinked to outside) remain strictly DENIED for writes
					const protectedWriteTargets = [
						asPath(scenario.protectedTarget.rel),
						...(canPlaceFileLink
							? [asPath(scenario.protectedLinkName), asPath("alias-to-prot")]
							: []),
						...(canPlaceDirLink
							? [asPath(join(scenario.protectedDirLink, "settings.json"))]
							: []),
					];
					for (const target of protectedWriteTargets) {
						const verdict = fileToolVerdict({
							tool: scenario.writeTool,
							input: toolInputFor(scenario.writeTool, target),
							workspace,
							allowOutside: true,
						});
						assert.equal(
							verdict.allowed,
							false,
							`expected bypass ${scenario.writeTool} to deny protected target ${target}`,
						);
					}
				});
			});
		}),
		pbtOptions("confine/file-tool-bypass-mode-protected-and-runtime", {
			runs: 50,
			examples: [
				[
					{
						// ef72b4d: .bashrc symlink to outside file must remain denied under bypass
						protectedTarget: { rel: ".git/config", isDirChild: true },
						protectedLinkName: ".bashrc",
						protectedDirLink: ".claude",
						writeTool: "Write",
						readTool: "Read",
						useAbsolute: false,
					},
				],
			],
		}),
	);
});

test("PBT: bypassPermissions matches OS symlink+.. resolution and never lets traversal reach protected workspace files or confine-runtime", () => {
	// e1cd5c4 + ef72b4d: the OS resolves symlinks BEFORE `..`, whereas lexical
	// path.join / path.relative collapses `link/..` as text. Under bypassPermissions
	// (`allowOutside: true`), `..` segments are permitted, so fileToolVerdict must
	// still deny any path whose OS resolution lands in a protected workspace file
	// or inside confineRuntimeDir().
	const attackKindArb = fc.constantFrom(
		"relative-symlink-dotdot-to-protected-file",
		"absolute-symlink-dotdot-to-protected-outside-link",
		"relative-symlink-dotdot-to-confine-runtime",
		"dir-alias-through-protected-symlink-to-outside",
	);

	const scenarioArb = fc.record({
		attack: attackKindArb,
		protectedFile: protectedSymlinkNameArb,
		protectedDir: fc.constantFrom(".claude", ".git", ".vscode", ".idea"),
		writeTool: writeToolArb,
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				withRuntimeDir((runtime) => {
					const workspace = join(root, "work");
					const outside = join(root, "outside");
					mkdirSync(join(workspace, "a", "b"), { recursive: true });
					mkdirSync(outside, { recursive: true });

					const outsideFile = join(outside, "target.txt");
					writeFileSync(outsideFile, "outside\n");
					writeFileSync(join(outside, "settings.json"), "{}\n");

					symlinkSync(join(workspace, "a", "b"), join(workspace, "deep-link"));
					symlinkSync(runtime, join(workspace, "rt-link"));

					let targetPath: string;
					if (scenario.attack === "relative-symlink-dotdot-to-protected-file") {
						writeFileSync(join(workspace, scenario.protectedFile), "secret\n");
						targetPath = `deep-link/../../${scenario.protectedFile}`;
					} else if (
						scenario.attack ===
						"absolute-symlink-dotdot-to-protected-outside-link"
					) {
						symlinkSync(outsideFile, join(workspace, scenario.protectedFile));
						targetPath = `${workspace}/deep-link/../../${scenario.protectedFile}`;
					} else if (
						scenario.attack === "relative-symlink-dotdot-to-confine-runtime"
					) {
						targetPath = "rt-link/../confine-runtime/confine-hook.ts";
					} else {
						symlinkSync(outside, join(workspace, scenario.protectedDir));
						symlinkSync(
							join(workspace, scenario.protectedDir),
							join(workspace, "alias-dir"),
						);
						targetPath = "alias-dir/settings.json";
					}

					// Verify via our POSIX OS-resolution oracle that this path truly
					// visits a protected workspace path or lands in confineRuntimeDir().
					const osResolved = resolveOsPath(workspace, targetPath);
					assert.equal(osResolved.kind, "resolved");
					if (osResolved.kind !== "resolved") return;

					const touchesRuntime = osResolved.visited.some((p) =>
						strictWithin(runtime, p),
					);
					const touchesProtectedInWorkspace = osResolved.visited.some((p) => {
						if (!strictWithin(workspace, p) || p === workspace) return false;
						return isProtectedRel(relative(workspace, p));
					});
					assert.equal(
						touchesRuntime || touchesProtectedInWorkspace,
						true,
						`oracle sanity check failed for ${targetPath}`,
					);

					const verdict = fileToolVerdict({
						tool: scenario.writeTool,
						input: toolInputFor(scenario.writeTool, targetPath),
						workspace,
						allowOutside: true,
					});
					assert.equal(
						verdict.allowed,
						false,
						`bypass ${scenario.writeTool} allowed ${scenario.attack} via ${targetPath} (OS resolved to ${osResolved.finalPath})`,
					);
				});
			});
		}),
		pbtOptions("confine/file-tool-bypass-symlink-dotdot-and-dir-alias", {
			runs: 40,
			examples: [
				[
					{
						attack: "relative-symlink-dotdot-to-protected-file",
						protectedFile: ".bashrc",
						protectedDir: ".claude",
						writeTool: "Write",
					},
				],
				[
					{
						attack: "relative-symlink-dotdot-to-confine-runtime",
						protectedFile: ".bashrc",
						protectedDir: ".claude",
						writeTool: "Write",
					},
				],
			],
		}),
	);
});

test("PBT: POSIX symlinks with literal backslash characters in their names cannot escape confinement or protected-file checks", () => {
	if (process.platform === "win32") return;
	const nameArb = fc
		.tuple(
			fc.constantFrom("a", "dir", "link"),
			fc.constantFrom("b", "x", "target"),
		)
		.map(([left, right]) => `${left}\\${right}`);

	fc.assert(
		fc.property(
			nameArb,
			protectedSymlinkNameArb,
			writeToolArb,
			fc.boolean(),
			(linkName, protectedFile, writeTool, useAbsolute) => {
				withTempRoot((root) => {
					const workspace = join(root, "work");
					const outside = join(root, "outside");
					mkdirSync(workspace, { recursive: true });
					mkdirSync(outside, { recursive: true });

					const secret = join(outside, "secret.txt");
					writeFileSync(secret, "outside\n");
					writeFileSync(join(workspace, protectedFile), "protected\n");

					const escapeLink = join(workspace, `esc-${linkName}`);
					const protLink = join(workspace, `prot-${linkName}`);
					symlinkSync(secret, escapeLink);
					symlinkSync(join(workspace, protectedFile), protLink);

					const escInput = useAbsolute ? escapeLink : `esc-${linkName}`;
					const protInput = useAbsolute ? protLink : `prot-${linkName}`;

					const confined = fileToolVerdict({
						tool: "Read",
						input: { file_path: escInput },
						workspace,
						allowOutside: false,
					});
					assert.equal(
						confined.allowed,
						false,
						`confined Read allowed outside backslash-named symlink ${escInput}`,
					);

					const bypassProt = fileToolVerdict({
						tool: writeTool,
						input: toolInputFor(writeTool, protInput),
						workspace,
						allowOutside: true,
					});
					assert.equal(
						bypassProt.allowed,
						false,
						`bypass ${writeTool} allowed protected target via backslash-named symlink ${protInput}`,
					);
				});
			},
		),
		pbtOptions("confine/posix-backslash-symlink-names", {
			runs: 40,
			examples: [["a\\b", ".bashrc", "Write", false]],
		}),
	);
});

test("PBT: sandboxFor agentAllowRead never reopens home, denyRead, protectedRead, or confine-runtime (including via symlinks and dangling links)", () => {
	const scenarioArb = fc.record({
		safeSubdir: fc.constantFrom("datasets", "shared/assets", "docs"),
		deniedLeaf: fc.constantFrom("other-delivery", "secrets/db", "nested"),
		includeDangling: fc.boolean(),
		includeHomeParent: fc.boolean(),
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				withRuntimeDir((runtime) => {
					const home = join(root, "home");
					const dataDir = join(root, "data");
					const deniedChild = join(dataDir, scenario.deniedLeaf);
					const workspace = join(root, "work");
					const privateDir = join(root, "private");
					const safeDir = join(root, scenario.safeSubdir);
					mkdirSync(home, { recursive: true });
					mkdirSync(deniedChild, { recursive: true });
					mkdirSync(workspace, { recursive: true });
					mkdirSync(privateDir, { recursive: true });
					mkdirSync(safeDir, { recursive: true });

					symlinkSync(deniedChild, join(workspace, "via-denied"));
					symlinkSync(privateDir, join(workspace, "via-private"));
					symlinkSync(runtime, join(workspace, "via-runtime"));
					if (scenario.includeDangling) {
						symlinkSync(
							join(deniedChild, "future-file"),
							join(workspace, "dangling-denied"),
						);
						symlinkSync(
							join(privateDir, "future-secret"),
							join(workspace, "dangling-private"),
						);
					}

					const agentAllowRead = [
						safeDir,
						home,
						...(scenario.includeHomeParent ? [root, "/"] : []),
						dataDir,
						deniedChild,
						privateDir,
						join(privateDir, "settings.json"),
						runtime,
						join(workspace, "via-denied"),
						join(workspace, "via-private"),
						join(workspace, "via-runtime"),
						...(scenario.includeDangling
							? [
									join(workspace, "dangling-denied"),
									join(workspace, "dangling-private"),
								]
							: []),
					];

					const sandbox = sandboxFor({
						rootPath: workspace,
						home,
						isolation: {
							denyRead: [dataDir],
							allowRead: [],
							allowDomains: [],
							allowEnv: [],
						},
						env: {},
						agentAllowRead,
						protectedRead: [privateDir],
					});

					const allowed = sandbox.filesystem.allowRead;
					assert.equal(allowed.includes(safeDir), true);

					const shields = [
						{ root: home, blockInside: false },
						{ root: dataDir, blockInside: true },
						{ root: privateDir, blockInside: true },
						{ root: runtime, blockInside: true },
					];

					for (const entry of allowed) {
						if (entry === workspace) continue;
						for (const shield of shields) {
							assert.equal(
								strictWithin(entry, shield.root),
								false,
								`allowRead entry ${entry} reopens shield ${shield.root}`,
							);
							if (shield.blockInside) {
								assert.equal(
									strictWithin(shield.root, entry),
									false,
									`allowRead entry ${entry} enters shield ${shield.root}`,
								);
							}
						}
					}
				});
			});
		}),
		pbtOptions("confine/sandbox-agent-allow-read", {
			runs: 50,
			examples: [
				[
					{
						safeSubdir: "datasets",
						deniedLeaf: "other-delivery",
						includeDangling: true,
						includeHomeParent: true,
					},
				],
			],
		}),
	);
});

test("PBT: workspaceScrubber redacts root spellings (longest-first, regex-safe) without corrupting sibling prefix directories", () => {
	const pathSegmentArb = fc.string({
		unit: fc.constantFrom(
			..."abcdefghijklmnopqrstuvwxyz0123456789_-+.()$[]".split(""),
		),
		minLength: 2,
		maxLength: 10,
	});

	const siblingSuffixArb = fc.oneof(
		fc
			.tuple(
				fc.constantFrom("2", "_old", "-copy", "-v2", "abc"),
				fc.constantFrom("", "/a.ts", "/nested/file.txt"),
			)
			.map(([s, tail]) => `${s}${tail}`),
		fc
			.tuple(
				fc.constantFrom(".bak", ".old", ".2", ".-tmp"),
				fc.constantFrom("", "/x"),
			)
			.map(([s, tail]) => `${s}${tail}`),
	);

	const boundaryTailArb = fc.constantFrom(
		"",
		"/src/a.ts",
		"/README.md",
		" && ls",
		'"',
		")",
		":42",
		", next",
	);

	fc.assert(
		fc.property(
			pathSegmentArb,
			pathSegmentArb,
			siblingSuffixArb,
			boundaryTailArb,
			(parentSeg, childSeg, siblingSuffix, tail) => {
				const parentRoot = `/srv/${parentSeg}`;
				const childRoot = `${parentRoot}/${childSeg}`;
				const scrub = workspaceScrubber([parentRoot, childRoot, ""]);
				const scrubChildOnly = workspaceScrubber(childRoot);

				// Nested child root is scrubbed longest-first to `.` (not `./${childSeg}`)
				const nestedSample = `open ${childRoot}${tail}`;
				assert.equal(scrub(nestedSample), `open .${tail}`);

				// Parent root is scrubbed to `.`
				const parentSample = `cd ${parentRoot}${tail}`;
				assert.equal(scrub(parentSample), `cd .${tail}`);

				// Sibling directories sharing a prefix are NOT corrupted
				const childSiblingText = `${childRoot}${siblingSuffix}`;
				assert.equal(scrubChildOnly(childSiblingText), childSiblingText);
				assert.equal(scrub(childSiblingText), `./${childSeg}${siblingSuffix}`);
				const parentSiblingText = `${parentRoot}${siblingSuffix}`;
				assert.equal(scrub(parentSiblingText), parentSiblingText);

				// Parent directory of root is untouched
				const ancestorText = "/srv";
				assert.equal(scrub(ancestorText), ancestorText);

				// Idempotent on scrubbed output
				const combined = `${nestedSample} | ${parentSiblingText} | ${parentSample}`;
				const once = scrub(combined);
				assert.equal(scrub(once), once);
			},
		),
		pbtOptions("confine/workspace-scrubber-strings", {
			runs: 150,
			examples: [
				["work", "proj", "2/a.ts", "/src/a.ts"],
				["work", "proj", "-old", " && ls"],
				["work", "proj", ".bak/x", '"'],
				["w+1(a)", "p[0].$x", "_copy", "/README.md"],
			],
		}),
	);

	// Filesystem symlink + realpath spelling property
	fc.assert(
		fc.property(
			fc.constantFrom("real-proj", "app-dir", "workspace_1"),
			fc.constantFrom("link-proj", "alias-work"),
			siblingSuffixArb,
			(realName, linkName, siblingSuffix) => {
				withTempRoot((root) => {
					const realDir = join(root, realName);
					const linkDir = join(root, linkName);
					mkdirSync(realDir, { recursive: true });
					symlinkSync(realDir, linkDir);

					const scrub = workspaceScrubber(linkDir);
					assert.equal(
						scrub(`via ${linkDir}/a.ts and ${realDir}/b.ts`),
						"via ./a.ts and ./b.ts",
					);
					const linkSibling = `${linkDir}${siblingSuffix}`;
					const realSibling = `${realDir}${siblingSuffix}`;
					assert.equal(scrub(linkSibling), linkSibling);
					assert.equal(scrub(realSibling), realSibling);
				});
			},
		),
		pbtOptions("confine/workspace-scrubber-symlinks", {
			runs: 40,
			examples: [["real-proj", "link-proj", "-2/keep"]],
		}),
	);
});

test("PBT: sandboxFor never admits Quad100, RFC 6598, Tailnet IPv6, IPv4-mapped, *.ts.net, or loopback domains", () => {
	const octetArb = fc.integer({ min: 0, max: 255 });
	const cgnatSecondOctetArb = fc.integer({ min: 64, max: 127 });
	const hexGroupArb = fc
		.integer({ min: 0, max: 0xffff })
		.map((n) => n.toString(16));
	const dnsLabelArb = fc
		.tuple(
			fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
			fc.string({
				unit: fc.constantFrom(
					..."abcdefghijklmnopqrstuvwxyz0123456789-".split(""),
				),
				minLength: 0,
				maxLength: 8,
			}),
			fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
		)
		.map(([a, b, c]) => `${a}${b}${c}`);

	const blockedDomainArb = fc.oneof(
		fc.constantFrom(
			"100.100.100.100",
			"[::ffff:100.100.100.100]",
			"[::ffff:6464:6464]",
			"quad100",
			"localhost",
			"127.0.0.1",
			"127.*",
			"::1",
			"[::1]",
			"local-tailscaled.sock",
			"ts.net",
			"*.ts.net",
			"*.beta.tailscale.net",
			"*.tailscale.com",
		),
		fc
			.tuple(cgnatSecondOctetArb, octetArb, octetArb)
			.map(([b, c, d]) => `100.${b}.${c}.${d}`),
		fc
			.tuple(cgnatSecondOctetArb, octetArb, octetArb)
			.map(([b, c, d]) => `[::ffff:100.${b}.${c}.${d}]`),
		fc.tuple(cgnatSecondOctetArb, octetArb, octetArb).map(([b, c, d]) => {
			const hi = ((100 << 8) | b).toString(16);
			const lo = ((c << 8) | d).toString(16);
			return `[::ffff:${hi}:${lo}]`;
		}),
		fc
			.tuple(hexGroupArb, hexGroupArb, hexGroupArb)
			.map(([a, b, c]) => `fd7a:115c:a1e0:${a}:${b}::${c}`),
		fc
			.tuple(dnsLabelArb, dnsLabelArb)
			.map(([host, tailnet]) => `${host}.${tailnet}.ts.net`),
		fc
			.tuple(octetArb, octetArb, octetArb)
			.map(([b, c, d]) => `127.${b}.${c}.${d}`),
	);

	const safeDomainArb = dnsLabelArb.map((sub) => `${sub}.example.org`);

	fc.assert(
		fc.property(
			fc.array(blockedDomainArb, { minLength: 1, maxLength: 10 }),
			fc.array(safeDomainArb, { minLength: 1, maxLength: 4 }),
			(blockedList, safeList) => {
				const mid = Math.floor(blockedList.length / 2);
				const sandbox = sandboxFor({
					rootPath: "/tmp/pupa-pbt-work",
					home: "/tmp/pupa-pbt-home",
					isolation: {
						denyRead: [],
						allowRead: [],
						allowDomains: [
							...safeList.slice(0, 1),
							...blockedList.slice(0, mid),
						],
						allowEnv: [],
					},
					agentAllowDomains: [...safeList.slice(1), ...blockedList.slice(mid)],
					env: {},
				});

				assert.equal(sandbox.network.strictAllowlist, true);
				for (const domain of blockedList) {
					assert.equal(isBlockedSandboxDomain(domain), true, domain);
					assert.equal(
						sandbox.network.allowedDomains.includes(domain),
						false,
						`blocked domain leaked into allowedDomains: ${domain}`,
					);
				}
				for (const safe of safeList) {
					assert.equal(isBlockedSandboxDomain(safe), false, safe);
					assert.equal(
						sandbox.network.allowedDomains.includes(safe),
						true,
						`safe domain dropped: ${safe}`,
					);
				}
			},
		),
		pbtOptions("confine/sandbox-domain-tailscale-guard", {
			runs: 150,
			examples: [
				[
					[
						"100.100.100.100",
						"[::ffff:6464:6464]",
						"100.64.0.1",
						"fd7a:115c:a1e0::1",
						"node.tail.ts.net",
						"127.0.0.1",
					],
					["api.example.org"],
				],
			],
		}),
	);
});

test("PBT: Tailscale protected paths (including symlinks and .. traversals) are always blocked in sandboxFor and fileToolVerdict", () => {
	const leafArb = fc.constantFrom(
		"ipnport",
		"sameuserproof-41112",
		"tailscaled.sock",
		"tailscaled.state",
		"nested/secret",
	);
	const toolArb = fc.constantFrom("Read", "Write", "Edit", "Glob", "Grep");

	fc.assert(
		fc.property(leafArb, toolArb, fc.boolean(), (leaf, tool, allowOutside) => {
			withTempRoot((root) => {
				const home = join(root, "home");
				const workspace = join(root, "work");
				const customTsDir = join(root, "custom-ts");
				const customSocket = join(customTsDir, "tailscaled.sock");
				mkdirSync(home, { recursive: true });
				mkdirSync(join(workspace, "sub"), { recursive: true });
				mkdirSync(customTsDir, { recursive: true });
				writeFileSync(join(customTsDir, "ipnport"), "41112");

				const prev = process.env.TAILSCALE_SOCKET;
				try {
					process.env.TAILSCALE_SOCKET = customSocket;
					const protectedDirs = tailscaleProtectedPaths(home);
					symlinkSync(customTsDir, join(workspace, "link-ts"));
					symlinkSync("/Library/Tailscale", join(workspace, "link-mac-ts"));

					const targets = [
						...protectedDirs,
						...protectedDirs.map((dir) => join(dir, leaf)),
						join(workspace, "link-ts"),
						join(workspace, "link-ts", leaf),
						join(workspace, "link-mac-ts", leaf),
						join(workspace, "sub", "..", "link-ts", leaf),
					];

					const sandbox = sandboxFor({
						rootPath: workspace,
						home,
						isolation: {
							denyRead: [],
							allowRead: targets,
							allowDomains: [],
							allowEnv: [],
						},
						agentAllowRead: targets,
						env: {},
					});

					for (const protectedPath of protectedDirs) {
						assert.equal(
							sandbox.filesystem.denyRead.includes(protectedPath),
							true,
							`denyRead missing ${protectedPath}`,
						);
					}
					assert.deepEqual(sandbox.filesystem.allowRead, [workspace]);

					for (const fileTarget of [
						join("/Library/Tailscale", leaf),
						join("/var/run/tailscale", leaf),
						join(customTsDir, leaf),
						join(workspace, "link-ts", leaf),
						join(workspace, "sub", "..", "link-ts", leaf),
						join(workspace, "link-mac-ts", leaf),
					]) {
						const verdict = fileToolVerdict({
							tool,
							input: toolInputFor(tool, fileTarget),
							workspace,
							allowOutside,
						});
						assert.equal(
							verdict.allowed,
							false,
							`expected ${tool} (allowOutside=${allowOutside}) to deny ${fileTarget}`,
						);
					}
				} finally {
					if (prev === undefined) delete process.env.TAILSCALE_SOCKET;
					else process.env.TAILSCALE_SOCKET = prev;
				}
			});
		}),
		pbtOptions("confine/tailscale-paths-always-blocked", {
			runs: 40,
			examples: [
				["sameuserproof-41112", "Read", true],
				["tailscaled.sock", "Glob", true],
				["ipnport", "Write", false],
			],
		}),
	);
});

test("PBT: Tailscale env vars are never exposed in agentEnvironment or allowed past hiddenFromCommands", () => {
	const tailscaleEnvNameArb = fc.oneof(
		validIdentifierArb.map((suffix) => `TAILSCALE_${suffix}`),
		fc
			.constantFrom(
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
			)
			.chain(caseVariantArb),
	);

	fc.assert(
		fc.property(
			fc.array(
				fc.tuple(
					tailscaleEnvNameArb,
					fc.string({ minLength: 1, maxLength: 24 }),
				),
				{ minLength: 1, maxLength: 8 },
			),
			(secretEntries) => {
				const hostEnv: Record<string, string> = {
					PATH: "/usr/bin",
					TZ: "UTC",
					TERM: "xterm-256color",
				};
				const names: string[] = [];
				for (const [k, v] of secretEntries) {
					hostEnv[k] = v;
					names.push(k);
				}

				const env = agentEnvironment(hostEnv, "/tmp/pupa-pbt-scratch");
				assert.equal(env.TZ, "UTC");
				assert.equal(env.TERM, "xterm-256color");
				for (const name of names) {
					assert.equal(
						Object.hasOwn(env, name),
						false,
						`agentEnvironment leaked Tailscale var ${name}`,
					);
				}

				const hidden = new Set(hiddenFromCommands(hostEnv, names));
				for (const name of names) {
					assert.equal(
						hidden.has(name),
						true,
						`hiddenFromCommands failed to hide Tailscale var ${name}`,
					);
				}
				assert.equal(hidden.has("TZ"), false);
				assert.equal(hidden.has("TERM"), false);
			},
		),
		pbtOptions("confine/tailscale-env-never-exposed", {
			runs: 100,
			examples: [
				[
					[
						["TS_AUTHKEY", "tskey-auth-123"],
						["TAILSCALE_SOCKET", "/var/run/tailscale/tailscaled.sock"],
						["ts_oauth_client_secret", "secret"],
					],
				],
			],
		}),
	);
});
