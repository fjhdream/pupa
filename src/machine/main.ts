import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { createLogger } from "../runtime/log.ts";
import {
	evaluateTailnetUrlPolicy,
	isTailnetHost,
} from "../runtime/loopback.ts";
import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { createCodexRunner } from "../runtime/runners/codex.ts";
import {
	AllowedDomain,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";
import { createCursorRunner } from "../runtime/runners/cursor.ts";
import {
	createLocalApiClient,
	createNodeLocalApiTransport,
	createTailscalePathProbe,
	discoverLocalApiEndpoint,
	type TailscalePathProbe,
} from "../runtime/tailscale/index.ts";
import { askForToken, TokenPromptCancelledError } from "./ask-token.ts";
import { createMachineDiagnostics } from "./diagnostics.ts";
import { runMachine } from "./run-machine.ts";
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

const validateServerUrlPolicy = (
	rawServer: string | undefined,
	allowTailnetHttp: boolean,
): string | undefined => {
	if (rawServer === undefined) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(rawServer);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return undefined;
	}
	const verdict = evaluateTailnetUrlPolicy(parsed, { allowTailnetHttp });
	if (verdict.allowed) return undefined;
	return verdict.reason === "quad100_forbidden"
		? `${rawServer} targets Tailscale Quad100 (100.100.100.100), which is forbidden.`
		: `${rawServer} uses plain http:// on a Tailnet host. Use https:// (Tailscale Serve) or pass --allow-tailnet-http (PUPA_TAILSCALE_ALLOW_HTTP=1).`;
};

const discoverTailscalePathProbe = (
	serverUrl: string,
): TailscalePathProbe | undefined => {
	try {
		const parsed = new URL(serverUrl);
		if (!isTailnetHost(parsed.hostname)) return undefined;
		const endpoint = discoverLocalApiEndpoint();
		if (endpoint === undefined) return undefined;
		const localApi = createLocalApiClient(
			createNodeLocalApiTransport(endpoint),
		);
		return createTailscalePathProbe({
			localApi,
			targetHost: parsed.hostname,
		});
	} catch {
		return undefined;
	}
};

const BaseSettings = z.object({
	server: z.url({ protocol: /^https?$/ }),
	allowRead: z.array(ReadablePath),
	allowDomains: z.array(AllowedDomain),
	allowEnv: z.array(VariableName),
});

const Settings = BaseSettings.extend({
	token: MachineToken,
});

const machineHelp = `pnpm machine --server <url> [--dir <workspaces directory>] [--mount <name>=<directory>] [--allow-read <path>] [--allow-domain <host>] [--allow-env <name>] [--allow-tailnet-http]

Connect this computer to one Pupa server and run agents in synced workspaces or declared local mounts.
The token is not a flag. Paste it when asked, pipe it on standard input, or set PUPA_MACHINE_TOKEN.

--server <url>             Pupa's address. PUPA_SERVER replaces this flag.
--dir <directory>          Root directory for synced remote-desk workspaces. Defaults to ~/.pupa/machine-workspaces. PUPA_MACHINE_DIR replaces this flag.
--mount <name>=<directory> Authorize one local directory as a named host mount (or <name>:<label>=<directory>). Repeat for more mounts. PUPA_MACHINE_MOUNTS accepts comma- or newline-separated specs.
--allow-read <path>        An extra path shell commands may read. Absolute, or starting with ~/. Repeat the flag for another path.
--allow-domain <host>      An extra host shell commands may connect to. Repeat the flag for another host.
--allow-env <name>         An extra environment variable shell commands may read. Repeat the flag for another name.
--allow-tailnet-http       Allow plain http:// to a Tailnet host (WireGuard-encrypted only, without TLS). PUPA_TAILSCALE_ALLOW_HTTP=1 replaces this flag.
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
	"allow-tailnet-http": boolean;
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
			"allow-tailnet-http": { type: "boolean", default: false },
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
const allowTailnetHttp =
	values["allow-tailnet-http"] || process.env.PUPA_TAILSCALE_ALLOW_HTTP === "1";
const mountSpecs = [
	...envMountSpecs(process.env.PUPA_MACHINE_MOUNTS),
	...values.mount,
];

if (values["dry-run"]) {
	const server = values.server ?? process.env.PUPA_SERVER;
	const checked = BaseSettings.safeParse({
		server,
		allowRead: values["allow-read"],
		allowDomains: values["allow-domain"],
		allowEnv: values["allow-env"],
	});
	const policyIssue = validateServerUrlPolicy(server, allowTailnetHttp);
	const resolvedRoot = resolveWorkspacesRoot({
		explicitDir,
		startedIn,
		createDefault: false,
	});
	const parsedMounts = parseMountSpecs(mountSpecs, startedIn);
	if (
		!checked.success ||
		policyIssue !== undefined ||
		!resolvedRoot.ok ||
		!parsedMounts.ok
	) {
		const issues = [
			...(checked.success ? [] : [z.prettifyError(checked.error)]),
			...(policyIssue === undefined ? [] : [policyIssue]),
			...(resolvedRoot.ok ? [] : [resolvedRoot.error]),
			...(parsedMounts.ok ? [] : [parsedMounts.error]),
		].join("\n");
		log.error("machine.invalid_settings", {
			hint: "Pass --server <url> or set PUPA_SERVER. Pass --dir <directory> or set PUPA_MACHINE_DIR to override ~/.pupa/machine-workspaces. Pass --mount <name>=<directory> (or <name>:<label>=<directory>) for local mounts. --allow-read takes an absolute path or one that starts with ~/, --allow-domain a host name, and --allow-env the name of an environment variable. Pass --allow-tailnet-http or set PUPA_TAILSCALE_ALLOW_HTTP=1 to explicitly allow plain http:// to a Tailnet host. --dry-run does not read a token and does not connect.",
			issues,
		});
		process.exit(1);
	}
	const plan = `${JSON.stringify(
		{
			command: "machine",
			dryRun: true,
			changed: false,
			server: checked.data.server,
			allowTailnetHttp,
			workspacesRoot: resolvedRoot.path,
			mounts: parsedMounts.mounts,
			allowRead: checked.data.allowRead,
			allowDomains: checked.data.allowDomains,
			allowEnv: checked.data.allowEnv,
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

const rawServer = values.server ?? process.env.PUPA_SERVER;
const serverPolicyIssue = validateServerUrlPolicy(rawServer, allowTailnetHttp);
if (serverPolicyIssue !== undefined) {
	log.error("machine.invalid_settings", {
		hint: "Use https:// (Tailscale Serve) for Tailnet hosts, or pass --allow-tailnet-http (PUPA_TAILSCALE_ALLOW_HTTP=1) to explicitly allow WireGuard-only HTTP. Quad100 (100.100.100.100) is always forbidden.",
		issues: serverPolicyIssue,
	});
	process.exit(1);
}

const tokenOf = async () => {
	const given = process.env.PUPA_MACHINE_TOKEN;
	if (given !== undefined) return given;
	try {
		return await askForToken(process.stdin, process.stderr);
	} catch (error) {
		if (!(error instanceof TokenPromptCancelledError)) throw error;
		process.exit(130);
	}
};

const settings = Settings.safeParse({
	server: rawServer,
	token: await tokenOf(),
	allowRead: values["allow-read"],
	allowDomains: values["allow-domain"],
	allowEnv: values["allow-env"],
});
const resolvedRoot = resolveWorkspacesRoot({
	explicitDir,
	startedIn,
	createDefault: true,
});
const parsedMounts = parseMountSpecs(mountSpecs, startedIn);
if (!settings.success || !resolvedRoot.ok || !parsedMounts.ok) {
	const issues = [
		...(settings.success ? [] : [z.prettifyError(settings.error)]),
		...(resolvedRoot.ok ? [] : [resolvedRoot.error]),
		...(parsedMounts.ok ? [] : [parsedMounts.error]),
	].join("\n");
	log.error("machine.invalid_settings", {
		hint: "Pass --server <url> or set PUPA_SERVER. Paste the pmt_... token when asked, pipe it on stdin, or set PUPA_MACHINE_TOKEN. Pass --dir <directory> or set PUPA_MACHINE_DIR to override ~/.pupa/machine-workspaces, and --mount <name>=<directory> for local mounts.",
		issues,
	});
	process.exit(1);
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

const tailscaleProbe = discoverTailscalePathProbe(settings.data.server);

try {
	await runMachine({
		serverUrl: settings.data.server,
		token: settings.data.token,
		workspacesRoot: resolvedRoot.path,
		mounts: parsedMounts.mounts,
		runners: {
			"claude-code": createClaudeCodeRunner(
				{
					denyRead: [],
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
		allowTailnetHttp,
		...(tailscaleProbe === undefined ? {} : { tailscaleProbe }),
	});
	process.exit(0);
} catch (error) {
	log.error("machine.stopped", { error });
	process.exit(1);
}
