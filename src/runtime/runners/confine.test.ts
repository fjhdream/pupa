import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	agentDomains,
	agentEnvironment,
	blockedLaunchRoots,
	confineRuntimeDir,
	fileToolVerdict,
	hiddenFromCommands,
	isBlockedSandboxDomain,
	prepareScratchDir,
	sandboxFor,
	scratchDirFor,
	tailscaleProtectedPaths,
	VariableName,
} from "./confine.ts";

const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-test-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const layout = () => {
	const root = realpathSync(tempDir());
	const workspace = join(root, "work");
	const other = join(root, "other");
	mkdirSync(join(workspace, "src"), { recursive: true });
	mkdirSync(other);
	writeFileSync(join(workspace, "src", "a.ts"), "");
	writeFileSync(join(other, "secret.txt"), "");
	const allowed = (tool: string, input: unknown) =>
		fileToolVerdict({ tool, input, workspace }).allowed;
	return { root, workspace, other, allowed };
};

test("file tools act on paths inside the working directory", () => {
	const { workspace, allowed } = layout();

	for (const { tool, input } of [
		{ tool: "Read", input: { file_path: join(workspace, "src", "a.ts") } },
		{ tool: "Read", input: { file_path: "src/a.ts" } },
		{
			tool: "Write",
			input: { file_path: join(workspace, "src", "new.ts"), content: "" },
		},
		{
			tool: "Edit",
			input: { file_path: join(workspace, "deep", "er", "new.ts") },
		},
		{
			tool: "NotebookEdit",
			input: { notebook_path: join(workspace, "n.ipynb") },
		},
		{ tool: "Glob", input: { pattern: "**/*.ts" } },
		{ tool: "Glob", input: { pattern: `${workspace}/src/*.ts` } },
		{ tool: "Grep", input: { pattern: "x" } },
		{ tool: "Grep", input: { pattern: "x", path: "src" } },
		{ tool: "Write", input: { file_path: join(workspace, "CLAUDE.md") } },
		{
			tool: "Read",
			input: { file_path: join(workspace, ".claude", "settings.json") },
		},
	] as const) {
		assert.equal(
			allowed(tool, input),
			true,
			`${tool} ${JSON.stringify(input)}`,
		);
	}
});

test("file tools may not reach outside the working directory", () => {
	const { workspace, other, allowed } = layout();

	for (const { tool, input } of [
		{ tool: "Read", input: { file_path: join(other, "secret.txt") } },
		{ tool: "Read", input: { file_path: "../other/secret.txt" } },
		{
			tool: "Read",
			input: { file_path: `${workspace}/src/../../other/secret.txt` },
		},
		{ tool: "Read", input: { file_path: "~/.ssh/id_rsa" } },
		{ tool: "Read", input: { file_path: "/etc/hosts" } },
		{ tool: "Write", input: { file_path: join(other, "new.txt") } },
		{ tool: "Write", input: { file_path: `${workspace}-sibling/x` } },
		{ tool: "Glob", input: { pattern: "/Users/**" } },
		{ tool: "Glob", input: { pattern: "../**" } },
		{ tool: "Glob", input: { pattern: "*/../../other/*" } },
		{ tool: "Glob", input: { pattern: "src/**/../../../other/*" } },
		{ tool: "Glob", input: { pattern: "*", path: other } },
		{ tool: "Grep", input: { pattern: "x", path: ".." } },
		{ tool: "Grep", input: { pattern: "x", path: "/" } },
	] as const) {
		assert.equal(
			allowed(tool, input),
			false,
			`${tool} ${JSON.stringify(input)}`,
		);
	}
});

test("a link that leads out of the working directory is refused, even one whose target does not exist yet", () => {
	const { workspace, other, allowed } = layout();
	symlinkSync(other, join(workspace, "linked"));
	symlinkSync(join(other, "planted.txt"), join(workspace, "dangling"));
	symlinkSync(join(workspace, "src"), join(workspace, "inner"));

	assert.equal(allowed("Read", { file_path: "linked/secret.txt" }), false);
	assert.equal(allowed("Write", { file_path: "linked/new.txt" }), false);
	assert.equal(allowed("Write", { file_path: "dangling" }), false);
	assert.equal(allowed("Glob", { pattern: "linked/*" }), false);
	assert.equal(allowed("Read", { file_path: "inner/a.ts" }), true);
});

test("the agent may not change files that run programs outside the sandbox", () => {
	const { workspace, allowed } = layout();

	for (const path of [
		".claude/settings.json",
		".Claude/settings.local.json",
		".claude/skills/x/SKILL.md",
		".mcp.json",
		".git/hooks/pre-commit",
		"packages/a/.git/config",
		".vscode/tasks.json",
		".bashrc",
		".gitmodules",
	]) {
		assert.equal(
			allowed("Write", { file_path: join(workspace, path) }),
			false,
			path,
		);
		assert.equal(allowed("Edit", { file_path: path }), false, path);
	}
});

test("a protected name that links to an ordinary file in the working directory is still protected", () => {
	const { workspace, allowed } = layout();
	writeFileSync(join(workspace, "notes.txt"), "");
	symlinkSync(join(workspace, "notes.txt"), join(workspace, ".bashrc"));
	symlinkSync(join(workspace, "src"), join(workspace, ".vscode"));

	symlinkSync(join(workspace, ".bashrc"), join(workspace, "alias"));

	assert.equal(allowed("Write", { file_path: ".bashrc" }), false);
	assert.equal(allowed("Write", { file_path: "alias" }), false);
	assert.equal(allowed("Edit", { file_path: ".vscode/a.ts" }), false);
	assert.equal(allowed("Write", { file_path: "notes.txt" }), true);
	assert.equal(allowed("Read", { file_path: ".bashrc" }), true);
});

test("the scratch folder gets git and npm settings once, and never writes through a link an earlier run left", () => {
	const root = realpathSync(tempDir());
	const scratch = join(root, "scratch");
	const planted = join(root, "planted.txt");

	prepareScratchDir(scratch);
	assert.match(readFileSync(join(scratch, "gitconfig"), "utf8"), /Pupa Agent/);
	writeFileSync(join(scratch, "gitconfig"), "[user]\n\tname = Someone\n");
	prepareScratchDir(scratch);
	assert.match(readFileSync(join(scratch, "gitconfig"), "utf8"), /Someone/);

	const second = join(root, "second");
	mkdirSync(second);
	symlinkSync(planted, join(second, "gitconfig"));
	symlinkSync(planted, join(second, "npmrc"));
	prepareScratchDir(second);
	assert.equal(existsSync(planted), false);

	const linkedScratch = join(root, "linked-scratch");
	const outsideDir = join(root, "outside-dir");
	mkdirSync(outsideDir);
	symlinkSync(outsideDir, linkedScratch);
	assert.throws(() => prepareScratchDir(linkedScratch), /symlink/);
	assert.equal(existsSync(join(outsideDir, "gitconfig")), false);
});

test("a file tool call whose path cannot be read is refused, and other tools are left to the sandbox", () => {
	const { allowed } = layout();

	assert.equal(allowed("Read", {}), false);
	assert.equal(allowed("Write", { path: "a.txt" }), false);
	assert.equal(allowed("Bash", { command: "cat ~/.ssh/id_rsa" }), true);
});

test("bypass lets a file tool leave the working directory and still protects the hook and protected files", () => {
	const root = realpathSync(tempDir());
	const workspace = join(root, "work");
	const outside = join(root, "outside.txt");
	mkdirSync(workspace);
	writeFileSync(outside, "x");
	const read = fileToolVerdict({
		tool: "Read",
		input: { file_path: outside },
		workspace,
		allowOutside: true,
	});
	assert.equal(read.allowed, true);
	const runtime = confineRuntimeDir();
	mkdirSync(runtime, { recursive: true });
	const hook = fileToolVerdict({
		tool: "Write",
		input: { file_path: join(runtime, "confine-hook.ts") },
		workspace,
		allowOutside: true,
	});
	assert.equal(hook.allowed, false);
	const git = fileToolVerdict({
		tool: "Write",
		input: { file_path: join(workspace, ".git", "config") },
		workspace,
		allowOutside: true,
	});
	assert.equal(git.allowed, false);
	const limited = fileToolVerdict({
		tool: "Read",
		input: { file_path: outside },
		workspace,
	});
	assert.equal(limited.allowed, false);
	const loop = join(workspace, "loop");
	symlinkSync("loop", loop);
	const unresolved = fileToolVerdict({
		tool: "Read",
		input: { file_path: loop },
		workspace,
		allowOutside: true,
	});
	assert.equal(unresolved.allowed, false);
	if (!unresolved.allowed) {
		assert.doesNotMatch(unresolved.reason, /working directory/);
	}
	symlinkSync(outside, join(workspace, ".bashrc"));
	const throughLink = fileToolVerdict({
		tool: "Write",
		input: { file_path: ".bashrc" },
		workspace,
		allowOutside: true,
	});
	assert.equal(throughLink.allowed, false);
	const plainOutside = fileToolVerdict({
		tool: "Write",
		input: { file_path: outside },
		workspace,
		allowOutside: true,
	});
	assert.equal(plainOutside.allowed, true);
});

test("file tools cannot change the confinement hook even when its directory is inside the working directory", () => {
	const runtime = confineRuntimeDir();
	mkdirSync(runtime, { recursive: true });
	const hook = join(runtime, "run-hook.sh");
	const verdict = fileToolVerdict({
		tool: "Write",
		input: { file_path: hook },
		workspace: homedir(),
	});
	assert.equal(verdict.allowed, false);
	if (!verdict.allowed) assert.match(verdict.reason, /file tools/);
	const read = fileToolVerdict({
		tool: "Read",
		input: { file_path: hook },
		workspace: homedir(),
	});
	assert.equal(read.allowed, false);
});

test("the sandbox hides the home and data directories, reopens the working directory and tool installs, and reaches only listed domains", () => {
	const root = realpathSync(tempDir());
	const home = join(root, "home");
	const dataDir = join(root, "data");
	const workspace = join(dataDir, "workspaces", "dlv");
	mkdirSync(join(home, ".nvm"), { recursive: true });
	mkdirSync(workspace, { recursive: true });

	const sandbox = sandboxFor({
		rootPath: workspace,
		home,
		isolation: {
			denyRead: [dataDir],
			allowRead: [join(home, ".config", "tool")],
			allowDomains: ["registry.example.com"],
			allowEnv: [],
		},
		env: {},
	});

	assert.equal(sandbox.enabled, true);
	assert.equal(sandbox.failIfUnavailable, true);
	assert.equal(sandbox.allowUnsandboxedCommands, false);
	assert.ok(sandbox.filesystem?.denyRead.includes(home));
	assert.ok(sandbox.filesystem?.denyRead.includes(dataDir));
	for (const protectedPath of tailscaleProtectedPaths(home)) {
		assert.ok(
			sandbox.filesystem?.denyRead.includes(protectedPath),
			`expected denyRead to include ${protectedPath}`,
		);
	}
	assert.deepEqual(sandbox.filesystem?.allowRead, [
		workspace,
		join(home, ".nvm"),
		join(home, ".config", "tool"),
	]);
	assert.deepEqual(sandbox.filesystem?.allowWrite, [scratchDirFor(workspace)]);
	assert.deepEqual(sandbox.network?.allowedDomains, [
		...agentDomains,
		"registry.example.com",
	]);
	assert.equal(sandbox.network?.strictAllowlist, true);
});

test("a startup variable cannot be named as one the agent may read", () => {
	assert.equal(VariableName.safeParse("NPM_TOKEN").success, true);
	assert.equal(VariableName.safeParse("NODE_OPTIONS").success, false);
	assert.equal(VariableName.safeParse("ld_preload").success, false);
	assert.equal(VariableName.safeParse("DYLD_INSERT_LIBRARIES").success, false);
	assert.equal(
		VariableName.safeParse("DYLD_VERSIONED_LIBRARY_PATH").success,
		false,
	);
	assert.equal(
		VariableName.safeParse("DYLD_VERSIONED_FRAMEWORK_PATH").success,
		false,
	);
});

test("commands see the variables that find tools and the ones the operator names, and nothing else the agent's process inherited", () => {
	const env = agentEnvironment(
		{
			PATH: "/usr/bin",
			HOME: "/home/a",
			LC_ALL: "en_US.UTF-8",
			NVM_DIR: "/home/a/.nvm",
			ANTHROPIC_API_KEY: "sk-ant-secret",
			GITHUB_TOKEN: "ghp_secret",
			NPM_TOKEN: "npm_secret",
			DATABASE_URL: "postgres://user:pass@db/app",
			NODE_OPTIONS: "--max-old-space-size=4096",
		},
		"/scratch/abc",
	);

	assert.equal("DATABASE_URL" in env, false);
	assert.deepEqual(hiddenFromCommands(env, ["NPM_TOKEN", "DATABASE_URL"]), [
		"ANTHROPIC_API_KEY",
		"GITHUB_TOKEN",
		"NODE_OPTIONS",
	]);
	assert.ok(
		hiddenFromCommands(
			{ DATABASE_URL: "postgres://user:pass@db/app" },
			[],
		).includes("DATABASE_URL"),
	);
	assert.deepEqual(
		sandboxFor({
			rootPath: "/work",
			home: "/home/a",
			isolation: {
				denyRead: [],
				allowRead: [],
				allowDomains: [],
				allowEnv: ["NPM_TOKEN", "DATABASE_URL"],
			},
			env,
		}).credentials?.envVars,
		[
			{ name: "ANTHROPIC_API_KEY", mode: "deny" },
			{ name: "GITHUB_TOKEN", mode: "deny" },
			{ name: "NODE_OPTIONS", mode: "deny" },
		],
	);
});

test("the agent's environment drops a variable whose name is not a plain name", () => {
	const environment = agentEnvironment(
		{ PATH: "/usr/bin", "BASH_FUNC_greet%%": "() { echo hi; }" },
		"/scratch/abc",
	);

	assert.equal(environment.PATH, "/usr/bin");
	assert.equal("BASH_FUNC_greet%%" in environment, false);
});

test("the agent's environment has no proxy and no Pupa variable, and sends git and package tools to its scratch folder", () => {
	const environment = agentEnvironment(
		{
			PATH: "/usr/bin",
			HOME: "/home/a",
			https_proxy: "http://proxy",
			ALL_PROXY: "socks5://proxy",
			PUPA_MACHINE_TOKEN: "pmt_secret",
			PUPA_DATA_DIR: "/data",
			GIT_CONFIG_GLOBAL: "/home/a/.gitconfig",
		},
		"/scratch/abc",
	);

	assert.deepEqual(
		Object.keys(environment).filter(
			(name) => /proxy/i.test(name) || name.startsWith("PUPA_"),
		),
		[],
	);
	assert.equal(environment.PATH, "/usr/bin");
	assert.equal(environment.HOME, "/home/a");
	for (const name of [
		"GIT_CONFIG_GLOBAL",
		"npm_config_userconfig",
		"npm_config_cache",
		"npm_config_store_dir",
		"YARN_CACHE_FOLDER",
		"PIP_CACHE_DIR",
		"XDG_CACHE_HOME",
	]) {
		assert.match(environment[name] ?? "", /^\/scratch\/abc\//, name);
	}
});

test("an agent read path cannot reopen a denied directory, even through a symlink", () => {
	const root = realpathSync(tempDir());
	const home = join(root, "home");
	const dataDir = join(root, "data");
	const other = join(dataDir, "other-delivery");
	const workspace = join(root, "work");
	const outside = join(root, "datasets");
	const operator = join(outside, "operator");
	const operatorInside = join(dataDir, "operator-kept");
	const runtime = join(root, "confine-runtime");
	const privateDir = join(root, "private");
	mkdirSync(home, { recursive: true });
	mkdirSync(other, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	mkdirSync(operator, { recursive: true });
	mkdirSync(operatorInside, { recursive: true });
	mkdirSync(runtime, { recursive: true });
	mkdirSync(privateDir, { recursive: true });
	symlinkSync(other, join(workspace, "via-link"));
	symlinkSync(join(other, "not-yet"), join(workspace, "dangling"));
	symlinkSync(other, join(workspace, "gate"));

	const sandbox = sandboxFor({
		rootPath: workspace,
		home,
		isolation: {
			denyRead: [dataDir],
			allowRead: [operator, operatorInside],
			allowDomains: [],
			allowEnv: [],
		},
		env: {},
		agentAllowRead: [
			other,
			dataDir,
			root,
			join(workspace, "via-link"),
			join(workspace, "dangling"),
			join(workspace, "gate", "future-file"),
			outside,
			runtime,
			join(privateDir, "settings.json"),
			home,
		],
		protectedRead: [privateDir, runtime],
	});
	const allowed = sandbox.filesystem?.allowRead ?? [];
	assert.ok(allowed.includes(workspace));
	assert.ok(allowed.includes(outside));
	assert.ok(allowed.includes(operator));
	assert.ok(allowed.includes(operatorInside));
	for (const blocked of [
		other,
		dataDir,
		root,
		realpathSync(join(workspace, "via-link")),
		join(workspace, "dangling"),
		join(other, "not-yet"),
		join(workspace, "gate", "future-file"),
		runtime,
		privateDir,
		join(privateDir, "settings.json"),
		home,
	]) {
		assert.equal(allowed.includes(blocked), false, blocked);
	}
});

test("inbox reads and outbox writes are allowed inside workspace root, and custom scratchDir is confined", () => {
	const root = realpathSync(tempDir());
	const home = join(root, "home");
	const dataDir = join(root, "data");
	const workspace = join(dataDir, "workspaces", "wsp_1");
	const customScratch = join(dataDir, "scratch", "wsp_1");
	mkdirSync(join(workspace, "inbox"), { recursive: true });
	mkdirSync(join(workspace, "outbox"), { recursive: true });
	mkdirSync(customScratch, { recursive: true });
	mkdirSync(home, { recursive: true });
	writeFileSync(join(workspace, "inbox", "brief.md"), "hello");

	assert.equal(
		fileToolVerdict({
			tool: "Read",
			input: { file_path: join(workspace, "inbox", "brief.md") },
			workspace,
		}).allowed,
		true,
	);
	assert.equal(
		fileToolVerdict({
			tool: "Write",
			input: { file_path: join(workspace, "outbox", "deck.pptx") },
			workspace,
		}).allowed,
		true,
	);

	const sandbox = sandboxFor({
		rootPath: workspace,
		scratchDir: customScratch,
		home,
		isolation: {
			denyRead: [dataDir],
			allowRead: [],
			allowDomains: [],
			allowEnv: [],
		},
		env: {},
	});
	assert.deepEqual(sandbox.filesystem.allowWrite, [customScratch]);
	assert.ok(sandbox.filesystem.allowRead.includes(workspace));
	assert.ok(sandbox.filesystem.allowRead.includes(customScratch));
	assert.ok(
		blockedLaunchRoots(workspace, customScratch).includes(customScratch),
	);
});

test("tailscaleProtectedPaths covers daemon sockets, macOS proof paths, and absolute TAILSCALE_SOCKET", () => {
	const root = realpathSync(tempDir());
	const home = join(root, "home");
	const customSocketDir = join(root, "custom-ts");
	const customSocket = join(customSocketDir, "tailscaled.sock");

	const prev = process.env.TAILSCALE_SOCKET;
	try {
		delete process.env.TAILSCALE_SOCKET;
		const defaults = tailscaleProtectedPaths(home);
		for (const required of [
			"/Library/Tailscale",
			join(home, "Library/Group Containers/W5364U7YZB.io.tailscale.ipn.macos"),
			join(home, "Library/Containers/io.tailscale.ipn.macos"),
			"/var/run/tailscale",
			"/run/tailscale",
			"/var/lib/tailscale",
			"/etc/tailscale",
		]) {
			assert.ok(defaults.includes(required), `missing ${required}`);
		}

		process.env.TAILSCALE_SOCKET = customSocket;
		const withCustom = tailscaleProtectedPaths(home);
		assert.ok(withCustom.includes(customSocketDir));
		assert.ok(withCustom.includes(customSocket));

		process.env.TAILSCALE_SOCKET = "relative/tailscaled.sock";
		const withRelative = tailscaleProtectedPaths(home);
		assert.equal(withRelative.includes("relative/tailscaled.sock"), false);

		process.env.TAILSCALE_SOCKET = "/tmp/tailscaled.sock";
		const inSharedTmp = tailscaleProtectedPaths(home);
		assert.ok(inSharedTmp.includes("/tmp/tailscaled.sock"));
		assert.equal(inSharedTmp.includes("/tmp"), false);
	} finally {
		if (prev === undefined) delete process.env.TAILSCALE_SOCKET;
		else process.env.TAILSCALE_SOCKET = prev;
	}
});

test("Tailscale paths cannot be reopened by isolation.allowRead, agentAllowRead, or bypass file tools", () => {
	const root = realpathSync(tempDir());
	const home = join(root, "home");
	const workspace = join(root, "work");
	const customSocketDir = join(root, "ts-sock");
	const customSocket = join(customSocketDir, "tailscaled.sock");
	const safeDir = join(root, "safe-data");
	mkdirSync(home, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	mkdirSync(customSocketDir, { recursive: true });
	mkdirSync(safeDir, { recursive: true });
	writeFileSync(join(customSocketDir, "sameuserproof-41112"), "secret-proof");
	symlinkSync("/Library/Tailscale", join(workspace, "link-ts-mac"));
	symlinkSync(customSocketDir, join(workspace, "link-ts-sock"));
	symlinkSync(
		"/var/run/tailscale/tailscaled.sock",
		join(workspace, "dangling-ts-sock"),
	);

	const prev = process.env.TAILSCALE_SOCKET;
	try {
		process.env.TAILSCALE_SOCKET = customSocket;
		const macGroup = join(
			home,
			"Library/Group Containers/W5364U7YZB.io.tailscale.ipn.macos",
		);
		const macContainer = join(
			home,
			"Library/Containers/io.tailscale.ipn.macos",
		);
		const sandbox = sandboxFor({
			rootPath: workspace,
			home,
			isolation: {
				denyRead: [],
				allowRead: [
					safeDir,
					"/Library/Tailscale",
					"/Library",
					"/",
					macGroup,
					join(home, "Library/Group Containers"),
					customSocketDir,
					customSocket,
					join(workspace, "link-ts-mac"),
					join(workspace, "link-ts-sock"),
				],
				allowDomains: [],
				allowEnv: [],
			},
			agentAllowRead: [
				"/Library/Tailscale",
				"/Library/Tailscale/ipnport",
				"/var/run/tailscale",
				"/run/tailscale",
				"/var/lib/tailscale",
				"/etc/tailscale",
				macGroup,
				macContainer,
				customSocketDir,
				join(workspace, "link-ts-mac"),
				join(workspace, "dangling-ts-sock"),
			],
			env: {},
		});

		assert.ok(sandbox.filesystem.allowRead.includes(safeDir));
		for (const blocked of [
			"/Library/Tailscale",
			"/Library",
			"/",
			macGroup,
			join(home, "Library/Group Containers"),
			macContainer,
			"/var/run/tailscale",
			"/run/tailscale",
			"/var/lib/tailscale",
			"/etc/tailscale",
			customSocketDir,
			customSocket,
		]) {
			assert.equal(
				sandbox.filesystem.allowRead.includes(blocked),
				false,
				`allowRead leaked ${blocked}`,
			);
		}

		for (const toolCall of [
			{
				tool: "Read",
				input: { file_path: "/Library/Tailscale/sameuserproof-41112" },
			},
			{
				tool: "Write",
				input: { file_path: "/Library/Tailscale/ipnport" },
			},
			{
				tool: "Edit",
				input: { file_path: "/etc/tailscale/tailscaled.conf" },
			},
			{
				tool: "Read",
				input: { file_path: "/var/run/tailscale/tailscaled.sock" },
			},
			{
				tool: "Read",
				input: { file_path: "/run/tailscale/tailscaled.sock" },
			},
			{
				tool: "Read",
				input: { file_path: "/var/lib/tailscale/tailscaled.state" },
			},
			{
				tool: "Read",
				input: {
					file_path:
						"~/Library/Group Containers/W5364U7YZB.io.tailscale.ipn.macos/ipnport",
				},
			},
			{
				tool: "Read",
				input: {
					file_path: "~/Library/Containers/io.tailscale.ipn.macos/Data/state",
				},
			},
			{
				tool: "Read",
				input: { file_path: join(customSocketDir, "sameuserproof-41112") },
			},
			{
				tool: "Read",
				input: {
					file_path: join(workspace, "link-ts-sock/sameuserproof-41112"),
				},
			},
			{
				tool: "Glob",
				input: { pattern: "*", path: "/Library/Tailscale" },
			},
			{
				tool: "Glob",
				input: { pattern: "Tailscale/*", path: "/Library" },
			},
			{
				tool: "Grep",
				input: { pattern: "proof", path: customSocketDir },
			},
		] as const) {
			const verdict = fileToolVerdict({
				...toolCall,
				workspace,
				allowOutside: true,
			});
			assert.equal(
				verdict.allowed,
				false,
				`bypass ${toolCall.tool} allowed ${JSON.stringify(toolCall.input)}`,
			);
		}
	} finally {
		if (prev === undefined) delete process.env.TAILSCALE_SOCKET;
		else process.env.TAILSCALE_SOCKET = prev;
	}
});

test("Tailscale daemon and auth env vars are stripped and cannot be allowed back", () => {
	const hostEnv = {
		PATH: "/usr/bin",
		TZ: "UTC",
		TERM: "xterm-256color",
		TS_NODE_PROJECT: "tsconfig.json",
		TAILSCALE_SOCKET: "/var/run/tailscale/tailscaled.sock",
		tailscale_authkey: "tskey-auth-secret",
		TS_AUTHKEY: "tskey-auth-123",
		TS_SOCKET: "/tmp/ts.sock",
		TS_STATE_DIR: "/var/lib/tailscale",
		TS_STATEDIR: "/var/lib/tailscale",
		TS_HOSTNAME: "pupa-host",
		TS_USERSPACE: "true",
		TS_EXTRA_ARGS: "--advertise-tags=tag:pupa-machine",
		TS_TAILSCALED_EXTRA_ARGS: "--tun=userspace-networking",
		TS_ROUTES: "10.0.0.0/24",
		TS_CERT_DOMAIN: "pupa.tail.ts.net",
		TS_API_KEY: "tskey-api-secret",
		TS_OAUTH_CLIENT_SECRET: "tskey-client-secret",
	};

	const env = agentEnvironment(hostEnv, "/scratch/ts");
	assert.equal(env.PATH, "/usr/bin");
	assert.equal(env.TZ, "UTC");
	assert.equal(env.TERM, "xterm-256color");
	assert.equal(env.TS_NODE_PROJECT, "tsconfig.json");

	const blockedNames = [
		"TAILSCALE_SOCKET",
		"tailscale_authkey",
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
	];
	for (const name of blockedNames) {
		assert.equal(name in env, false, `agentEnvironment leaked ${name}`);
	}

	const hidden = new Set(hiddenFromCommands(hostEnv, blockedNames));
	for (const name of blockedNames) {
		assert.equal(
			hidden.has(name),
			true,
			`hiddenFromCommands failed to hide ${name}`,
		);
	}
	assert.equal(hidden.has("TZ"), false);
	assert.equal(hidden.has("TERM"), false);
});

test("isBlockedSandboxDomain and sandboxFor block Quad100, loopback, LocalAPI, and Tailnet addresses", () => {
	const blocked = [
		"100.100.100.100",
		"100.100.100.100:80",
		"[::ffff:100.100.100.100]",
		"[::ffff:6464:6464]",
		"quad100",
		"localhost",
		"sub.localhost",
		"127.0.0.1",
		"127.0.0.1:41112",
		"127.*",
		"::1",
		"[::1]",
		"local-tailscaled.sock",
		"100.64.0.1",
		"100.127.255.254",
		"[::ffff:100.64.1.2]",
		"fd7a:115c:a1e0::1",
		"[fd7a:115c:a1e0::1]:443",
		"*.ts.net",
		"ts.net",
		"pupa.tail1234.ts.net",
		"*.beta.tailscale.net",
		"control.tailscale.com",
		"*.tailscale.com",
	];
	for (const domain of blocked) {
		assert.equal(
			isBlockedSandboxDomain(domain),
			true,
			`expected blocked: ${domain}`,
		);
	}

	const allowed = [
		"registry.npmjs.org",
		"*.githubusercontent.com",
		"registry.example.com",
		"100.63.255.255",
		"100.128.0.1",
		"notts.net",
		"faketailscale.com",
	];
	for (const domain of allowed) {
		assert.equal(
			isBlockedSandboxDomain(domain),
			false,
			`expected allowed: ${domain}`,
		);
	}

	const sandbox = sandboxFor({
		rootPath: "/work",
		home: "/home/a",
		isolation: {
			denyRead: [],
			allowRead: [],
			allowDomains: ["registry.example.com", ...blocked.slice(0, 12)],
			allowEnv: [],
		},
		agentAllowDomains: ["packages.example.org", ...blocked.slice(12)],
		env: {},
	});

	assert.equal(sandbox.network.strictAllowlist, true);
	assert.ok(sandbox.network.allowedDomains.includes("registry.example.com"));
	assert.ok(sandbox.network.allowedDomains.includes("packages.example.org"));
	for (const domain of blocked) {
		assert.equal(
			sandbox.network.allowedDomains.includes(domain),
			false,
			`sandbox allowed blocked domain ${domain}`,
		);
	}
});
