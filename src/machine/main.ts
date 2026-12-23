import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { createCodexRunner } from "../runtime/runners/codex.ts";
import {
	AllowedDomain,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";
import { createCursorRunner } from "../runtime/runners/cursor.ts";
import { askForToken, TokenPromptCancelledError } from "./ask-token.ts";
import { createMachineDiagnostics } from "./diagnostics.ts";
import { MachineTokenRejectedError, runMachine } from "./run-machine.ts";
import { savedTokenDir, savedTokenFor } from "./saved-token.ts";
import { parseMountSpecs } from "./workspace-sync.ts";

const log = createLogger();

const existingDirectory = (path: string) => {
	try {
		const real = realpathSync.native(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
};

const envMountSpecs = (raw: string | undefined): string[] =>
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

const Settings = z.object({
	server: z.url({ protocol: /^https?$/ }).transform((raw, ctx) => {
		const url = new URL(raw);
		if (url.username || url.password) {
			ctx.addIssue({
				code: "custom",
				message: "Remove the username and password from the server address.",
			});
			return z.NEVER;
		}
		return url.origin;
	}),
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
--exit-when-idle <seconds> Exit with status 0 after this many seconds with no run, workspace sync or unsent result, whether or not the server is reachable.
--dry-run                  Check the flags, print one JSON object, and do not connect. The token is not read.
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
			"dry-run": { type: "boolean", default: false },
			help: { type: "boolean", default: false },
		},
	}));
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`${message}\n${machineHelp}\n`);
	process.exit(1);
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

const startedIn = process.env.INIT_CWD ?? process.cwd();
const explicitDir = values.dir ?? process.env.PUPA_MACHINE_DIR;
const mountSpecs = [
	...envMountSpecs(process.env.PUPA_MACHINE_MOUNTS),
	...values.mount,
];

const settings = Settings.safeParse({
	server: values.server ?? process.env.PUPA_SERVER,
	exitWhenIdleSeconds: values["exit-when-idle"],
	allowRead: values["allow-read"],
	allowDomains: values["allow-domain"],
	allowEnv: values["allow-env"],
});
const parsedMounts = parseMountSpecs(mountSpecs, startedIn);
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
	process.exit(1);
}

if (values["dry-run"]) {
	const plan = `${JSON.stringify(
		{
			command: "machine",
			dryRun: true,
			changed: false,
			server: settings.data.server,
			workspacesRoot: resolvedRoot.path,
			mounts: parsedMounts.mounts,
			allowRead: settings.data.allowRead,
			allowDomains: settings.data.allowDomains,
			allowEnv: settings.data.allowEnv,
			exitWhenIdleSeconds: settings.data.exitWhenIdleSeconds ?? null,
			would:
				"Connect to the server and run agents in their synced workspaces or declared mounts. No token was read.",
		},
		null,
		2,
	)}\n`;
	await new Promise<void>((done) => {
		process.stdout.write(plan, () => done());
	});
	process.exit(0);
}

const saved = savedTokenFor(settings.data.server);
const pastes =
	process.env.PUPA_MACHINE_TOKEN === undefined && process.stdin.isTTY;

const tokenOf = async () => {
	const given = process.env.PUPA_MACHINE_TOKEN;
	if (given !== undefined) return given;
	const known = saved.read();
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
	process.exit(1);
}
const machineToken = token.data;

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
	workspaceRoots: [
		resolvedRoot.path,
		...parsedMounts.mounts.map((mount) => mount.rootPath),
	],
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
					denyRead: [savedTokenDir()],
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
		onConnected: keepToken,
		...(settings.data.exitWhenIdleSeconds === undefined
			? {}
			: { idleExitMs: settings.data.exitWhenIdleSeconds * 1_000 }),
	});
	process.exit(0);
} catch (error) {
	if (error instanceof MachineTokenRejectedError) saved.forget(machineToken);
	log.error("machine.stopped", { error });
	process.exit(1);
}
