import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createRotatingFileLogger } from "../runtime/rotating-log.ts";
import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { createCodexRunner } from "../runtime/runners/codex.ts";
import { userDataDir } from "../runtime/runners/command.ts";
import {
	AllowedDomain,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";
import { createCursorRunner } from "../runtime/runners/cursor.ts";
import { readLoginShellEnvironment } from "../runtime/shell-env.ts";
import { askForToken, TokenPromptCancelledError } from "./ask-token.ts";
import { installInBackground, uninstallFromBackground } from "./background.ts";
import { createMachineDiagnostics } from "./diagnostics.ts";
import { probePrograms, runProbeCommand } from "./probe.ts";
import {
	type Installation,
	readInstallation,
	residentDir,
	residentFiles,
} from "./resident.ts";
import {
	MachineOutdatedError,
	MachineReplacedError,
	MachineTokenRejectedError,
	runMachine,
} from "./run-machine.ts";
import {
	savedTokenDir,
	savedTokenFor,
	writePrivateFile,
} from "./saved-token.ts";
import { serviceManager } from "./service-managers.ts";
import { parseMountSpecs } from "./workspace-sync.ts";

let log = createLogger();

const existingDirectory = (path: string) => {
	try {
		const real = realpathSync.native(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
};

const envList = (raw: string | undefined): string[] =>
	(raw ?? "")
		.split(/[,\n]/)
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");

const resolveWorkspacesRoot = ({
	explicitDir,
	startedIn,
	createDefault,
}: {
	explicitDir: string | undefined;
	startedIn: string;
	createDefault: boolean;
}): { ok: true; path: string } | { ok: false; error: string } => {
	if (explicitDir !== undefined && explicitDir !== "") {
		const resolved = existingDirectory(resolve(startedIn, explicitDir));
		return resolved === undefined
			? { ok: false, error: "--dir must be an existing directory." }
			: { ok: true, path: resolved };
	}
	const fallback = join(homedir(), ".pupa", "machine-workspaces");
	if (createDefault) {
		try {
			mkdirSync(fallback, { recursive: true });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				error: `Could not create default workspaces directory ${fallback}: ${message}`,
			};
		}
		const resolved = existingDirectory(fallback);
		return resolved === undefined
			? {
					ok: false,
					error: `Default workspaces path ${fallback} is not a directory.`,
				}
			: { ok: true, path: resolved };
	}
	if (existsSync(fallback)) {
		const resolved = existingDirectory(fallback);
		return resolved === undefined
			? {
					ok: false,
					error: `Default workspaces path ${fallback} is not a directory.`,
				}
			: { ok: true, path: resolved };
	}
	return { ok: true, path: fallback };
};

const Server = z.url({ protocol: /^https?$/ }).transform((raw, ctx) => {
	const url = new URL(raw);
	if (url.username || url.password) {
		ctx.addIssue({
			code: "custom",
			message: "Remove the username and password from the server address.",
		});
		return z.NEVER;
	}
	return url.origin;
});

const Settings = z.object({
	server: Server,
	exitWhenIdleSeconds: z.coerce.number().int().positive().optional(),
	allowRead: z.array(ReadablePath),
	allowDomains: z.array(AllowedDomain),
	allowEnv: z.array(VariableName),
});

const machineHelp = `pnpm machine --server <url> [--dir <workspaces directory>] [--mount <name>=<directory>] [--allow-read <path>] [--allow-domain <host>] [--allow-env <name>] [--exit-when-idle <seconds>]

Connect this computer to one Pupa server and run agents in synced workspaces or declared local mounts.
The token is not a flag. Paste it when asked, pipe it on standard input, or set PUPA_MACHINE_TOKEN.
A pasted token is saved in ~/.pupa/machine-tokens once the server accepts it, and deleted when the server rejects it. Next time, press Enter to use the saved one, or paste another to replace it. Without a terminal the saved one is used.

--server <url>             Pupa's address. PUPA_SERVER replaces this flag.
--dir <directory>          Root directory for synced remote-desk workspaces. Defaults to ~/.pupa/machine-workspaces. PUPA_MACHINE_DIR replaces this flag.
--mount <name>=<directory> Authorize one local directory as a named host mount (or <name>:<label>=<directory>). Repeat for more mounts. PUPA_MACHINE_MOUNTS accepts comma- or newline-separated specs.
--allow-read <path>        An extra path shell commands may read. Absolute, or starting with ~/. Repeat the flag for another path.
--allow-domain <host>      An extra host shell commands may connect to. Repeat the flag for another host.
--allow-env <name>         An extra environment variable shell commands may read. Repeat the flag for another name.
--exit-when-idle <seconds> Exit with status 0 after this many seconds with no run, workspace sync or unsent result, whether or not the server is reachable. Implies --foreground.
--background               Keep the program running in the background, also after this terminal closes and after a restart, then exit. /connect.sh passes this flag. Flags you leave out keep their value from the last time.
--foreground               Run in this terminal and stop with it. This is the default, and it wins over --background.
--uninstall                Stop the background program for this server and delete its settings and its saved token.
--dry-run                  Check the flags, print one JSON object, do not connect, and change nothing. The token is not read.
--help                     Print this text and do nothing else.

If this fails, read the hint on standard error.
machine.token_on_command_line means you passed --token. Start again without it, then paste the token, pipe it, or set PUPA_MACHINE_TOKEN.
machine.invalid_settings means a flag or an environment variable is missing or not usable. The hint names which one.`;

let values: {
	server?: string;
	token?: string;
	dir?: string;
	mount: string[];
	"allow-read": string[];
	"allow-domain": string[];
	"allow-env": string[];
	"exit-when-idle"?: string;
	background: boolean;
	foreground: boolean;
	uninstall: boolean;
	service: boolean;
	"dry-run": boolean;
	help: boolean;
};
try {
	({ values } = parseArgs({
		options: {
			server: { type: "string" },
			token: { type: "string" },
			dir: { type: "string" },
			mount: { type: "string", multiple: true, default: [] },
			"allow-read": { type: "string", multiple: true, default: [] },
			"allow-domain": { type: "string", multiple: true, default: [] },
			"allow-env": { type: "string", multiple: true, default: [] },
			"exit-when-idle": { type: "string" },
			background: { type: "boolean", default: false },
			foreground: { type: "boolean", default: false },
			uninstall: { type: "boolean", default: false },
			// Only the service definition passes this one.
			service: { type: "boolean", default: false },
			"dry-run": { type: "boolean", default: false },
			help: { type: "boolean", default: false },
		},
	}));
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`${message}\n${machineHelp}\n`);
	process.exit(1);
}

// The app sends SIGHUP when it opens, so that a program that was installed or
// signed in to since then becomes usable. A request leads to a check that began
// after it, so one that arrives during a check leads to another.
let environmentRead = Promise.resolve();
let checkAsked = Promise.withResolvers<void>();
if (values.service) {
	// Without a handler the signal ends the process.
	process.on("SIGHUP", () => {
		environmentRead = environmentRead.then(readShellEnvironment);
		checkAsked.resolve();
	});
	// Agents and their commands inherit the environment, and with this variable
	// every Electron app they start would run as Node.js.
	delete process.env.ELECTRON_RUN_AS_NODE;
}
const startedWith = { ...process.env };

async function readShellEnvironment() {
	// A shell that inherited the last result would add to PATH once more.
	const shell = await readLoginShellEnvironment({ env: startedWith });
	if (shell.ok) {
		Object.assign(process.env, shell.env);
	} else {
		log.warn("machine.shell_env_failed", { reason: shell.reason });
	}
}

if (values.token !== undefined) {
	log.error("machine.token_on_command_line", {
		hint: "A token on the command line shows up in the process list and in the shell history. Start again without --token and paste the token when asked, pipe it on stdin, or set PUPA_MACHINE_TOKEN. Delete this machine in 我的机器 and add it again to get a token nobody else has seen.",
	});
	process.exit(1);
}

if (values.help) {
	process.stdout.write(`${machineHelp}\n`);
	process.exit(0);
}

const serverAddress = values.server ?? process.env.PUPA_SERVER;
const server = Server.safeParse(serverAddress).data;

async function printPlan(plan: Record<string, unknown>) {
	const text = `${JSON.stringify(
		{ command: "machine", dryRun: true, changed: false, ...plan },
		null,
		2,
	)}\n`;
	await new Promise<void>((done) => {
		process.stdout.write(text, () => done());
	});
}

if (values.uninstall && server !== undefined) {
	if (values["dry-run"]) {
		await printPlan({
			server,
			would:
				"Stop the background program for this server and delete its settings and its saved token. No token was read.",
		});
		process.exit(0);
	}
	process.exit(await uninstallFromBackground(server));
}

const background =
	values.background &&
	!values.foreground &&
	!values.service &&
	values["exit-when-idle"] === undefined;
let installed: Installation | undefined;
let appEnvironment: NodeJS.ProcessEnv = {};
if (server !== undefined && background) {
	installed = readInstallation(server);
}
if (server !== undefined && values.service) {
	log = createRotatingFileLogger(residentFiles(server).log);
	installed = readInstallation(server);
	if (installed === undefined) {
		log.error("machine.not_installed", { serverUrl: server });
		process.exit(0);
	}
	environmentRead = readShellEnvironment();
	await environmentRead;
	if (installed.launcher.kind === "app") appEnvironment = process.env;
}

const startedIn = process.env.INIT_CWD ?? process.cwd();
const given = values.service ? {} : process.env;
const explicitDir =
	values.dir ?? given.PUPA_MACHINE_DIR ?? installed?.options.dir;

function orInstalled(
	passed: string[],
	option: "mounts" | "allowRead" | "allowDomains" | "allowEnv",
): string[] {
	return passed.length > 0 ? passed : (installed?.options[option] ?? []);
}

const settings = Settings.safeParse({
	server: serverAddress,
	exitWhenIdleSeconds: values["exit-when-idle"],
	allowRead: [
		...orInstalled(values["allow-read"], "allowRead"),
		...envList(appEnvironment.PUPA_AGENT_ALLOW_READ),
	],
	allowDomains: [
		...orInstalled(values["allow-domain"], "allowDomains"),
		...envList(appEnvironment.PUPA_AGENT_ALLOW_DOMAINS),
	],
	allowEnv: [
		...orInstalled(values["allow-env"], "allowEnv"),
		...envList(appEnvironment.PUPA_AGENT_ALLOW_ENV),
	],
});
const parsedMounts = parseMountSpecs(
	orInstalled(
		[...envList(given.PUPA_MACHINE_MOUNTS), ...values.mount],
		"mounts",
	),
	startedIn,
);
const resolvedRoot = resolveWorkspacesRoot({
	explicitDir,
	startedIn,
	createDefault: !values["dry-run"] && settings.success && parsedMounts.ok,
});
if (!settings.success || !resolvedRoot.ok || !parsedMounts.ok) {
	const issues = [
		...(settings.success ? [] : [z.prettifyError(settings.error)]),
		...(resolvedRoot.ok ? [] : [resolvedRoot.error]),
		...(parsedMounts.ok ? [] : [parsedMounts.error]),
	].join("\n");
	log.error("machine.invalid_settings", {
		hint: "Pass --server <url> or set PUPA_SERVER. Pass --dir <directory> or set PUPA_MACHINE_DIR to override ~/.pupa/machine-workspaces. Pass --mount <name>=<directory> (or <name>:<label>=<directory>) for local mounts. --allow-read takes an absolute path or one that starts with ~/, --allow-domain a host name, and --allow-env the name of an environment variable. --exit-when-idle takes a whole number of seconds.",
		issues,
	});
	// A disk that is not mounted yet looks like this. The service manager starts
	// the program again after every failure, so this sets the pace.
	if (values.service) await sleep(60_000);
	process.exit(1);
}

if (values["dry-run"]) {
	await printPlan({
		server: settings.data.server,
		workspacesRoot: resolvedRoot.path,
		mounts: parsedMounts.mounts,
		allowRead: settings.data.allowRead,
		allowDomains: settings.data.allowDomains,
		allowEnv: settings.data.allowEnv,
		exitWhenIdleSeconds: settings.data.exitWhenIdleSeconds ?? null,
		would: `${background ? "Install a background program that connects" : "Connect"} to the server and run agents in their synced workspaces or declared mounts. No token was read.`,
	});
	process.exit(0);
}

const installs = background && (await serviceManager.usable());
if (background && !installs) {
	process.stderr.write(
		"This computer cannot keep a program running in the background, so Pupa stays in this terminal and stops with it.\n",
	);
}

const saved = savedTokenFor(settings.data.server);
const pastes =
	process.env.PUPA_MACHINE_TOKEN === undefined && process.stdin.isTTY;

const tokenOf = async () => {
	const known = saved.read();
	if (values.service) return known;
	const fromEnv = process.env.PUPA_MACHINE_TOKEN;
	if (fromEnv !== undefined) return fromEnv;
	try {
		const entered = await askForToken(process.stdin, process.stderr, {
			hasSaved: known !== undefined,
		});
		return entered === "" && known !== undefined ? known : entered;
	} catch (error) {
		if (!(error instanceof TokenPromptCancelledError)) throw error;
		process.exit(130);
	}
};

const token = MachineToken.safeParse(await tokenOf());
if (!token.success) {
	log.error("machine.invalid_settings", {
		hint: "Paste the pmt_... token when asked, pipe it on stdin, or set PUPA_MACHINE_TOKEN.",
	});
	process.exit(values.service ? 0 : 1);
}
const machineToken = token.data;

if (installs) {
	process.exit(
		await installInBackground({
			server: settings.data.server,
			options: {
				dir: explicitDir ? resolvedRoot.path : undefined,
				// A label with "=" is the name of the folder. It could not be read
				// back, and without it the service finds the same one.
				mounts: parsedMounts.mounts.map(({ name, label, rootPath }) =>
					label.includes("=")
						? `${name}=${rootPath}`
						: `${name}:${label}=${rootPath}`,
				),
				allowRead: settings.data.allowRead,
				allowDomains: settings.data.allowDomains,
				allowEnv: settings.data.allowEnv,
			},
			token: machineToken,
		}),
	);
}

// Only the first connection saves. A later reconnect must not replace a token
// that another machine program saved in the meantime.
let unsaved = pastes;
function keepToken() {
	if (!unsaved) return;
	unsaved = false;
	if (saved.read() === machineToken) return;
	try {
		saved.save(machineToken);
		log.info("machine.token_saved", { path: saved.path });
	} catch (error) {
		log.warn("machine.token_not_saved", {
			path: saved.path,
			hint: "This machine stays connected, but the next start asks for the token again.",
			error,
		});
	}
}

const { connected } = residentFiles(settings.data.server);
function noteConnected() {
	writePrivateFile(connected, "");
}

function restartHelps(error: unknown): boolean {
	if (error instanceof MachineOutdatedError) {
		// The cached script downloads the current program. The app has to be
		// updated first, and then it starts the service itself.
		return installed?.launcher.kind === "command";
	}
	return !(
		error instanceof MachineTokenRejectedError ||
		error instanceof MachineReplacedError
	);
}

const workspaceRoots = [
	resolvedRoot.path,
	...parsedMounts.mounts.map((mount) => mount.rootPath),
];

// macOS asks the person before a background program may read Documents or
// another protected folder, and the read waits for the answer. A check of the
// programs starts in such a folder and would time out meanwhile.
async function waitForFolders() {
	for (const path of workspaceRoots) {
		const slow = setTimeout(() => {
			log.warn("machine.waiting_for_folder", {
				path,
				hint: "If macOS asks whether Pupa may access this folder, click Allow. This computer is offline until the folder can be read.",
			});
		}, 2_000);
		try {
			await readdir(path);
		} catch (error) {
			const { code } = error as NodeJS.ErrnoException;
			if (code === "EPERM" || code === "EACCES") {
				log.error("machine.folder_refused", {
					path,
					code,
					hint: "Agents cannot work in this folder. On macOS, check System Settings > Privacy & Security > Files and Folders.",
				});
			}
		} finally {
			clearTimeout(slow);
		}
	}
}
// A read that waits cannot be cancelled. SIGTERM still ends the process here,
// because it has no handler yet.
if (values.service) await waitForFolders();

const stopping = new AbortController();
const stop = (signal: NodeJS.Signals) => {
	if (stopping.signal.aborted) return;
	log.info("machine.stopping", { signal });
	stopping.abort();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const diagnostics = createMachineDiagnostics({
	mountCount: parsedMounts.mounts.length,
	workspaceRoots,
});

try {
	await runMachine({
		serverUrl: settings.data.server,
		token: machineToken,
		workspacesRoot: resolvedRoot.path,
		mounts: parsedMounts.mounts,
		runners: {
			"claude-code": createClaudeCodeRunner(
				{
					denyRead: [
						savedTokenDir(),
						residentDir(),
						userDataDir(),
						...(process.env.PUPA_DATA_DIR
							? [resolve(process.env.PUPA_DATA_DIR)]
							: []),
					],
					allowRead: settings.data.allowRead,
					allowDomains: settings.data.allowDomains,
					allowEnv: settings.data.allowEnv,
				},
				{ pathBase: resolvedRoot.path },
			),
			codex: createCodexRunner({ pathBase: resolvedRoot.path }),
			cursor: createCursorRunner({ pathBase: resolvedRoot.path }),
			antigravity: createAntigravityRunner({ pathBase: resolvedRoot.path }),
		},
		log,
		diagnostics,
		signal: stopping.signal,
		probe: async (signal) => {
			checkAsked = Promise.withResolvers();
			await environmentRead;
			return probePrograms(signal, runProbeCommand, {
				workspacesRoot: resolvedRoot.path,
				blockedRoots: parsedMounts.mounts.map((mount) => mount.rootPath),
			});
		},
		untilRecheck: () => checkAsked.promise,
		onConnected: values.service ? noteConnected : keepToken,
		...(settings.data.exitWhenIdleSeconds === undefined
			? {}
			: { idleExitMs: settings.data.exitWhenIdleSeconds * 1_000 }),
	});
	process.exit(0);
} catch (error) {
	if (error instanceof MachineTokenRejectedError) saved.forget(machineToken);
	log.error("machine.stopped", { error });
	process.exit(values.service && !restartHelps(error) ? 0 : 1);
}
