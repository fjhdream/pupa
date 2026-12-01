import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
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
import { runMachine } from "./run-machine.ts";

const log = createLogger();

const existingDirectory = (path: string) => {
	try {
		const real = realpathSync.native(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
};

const Settings = z.object({
	server: z.url({ protocol: /^https?$/ }),
	token: MachineToken,
	dir: z
		.string()
		.transform(existingDirectory)
		.pipe(z.string({ error: "--dir must be an existing directory." })),
	allowRead: z.array(ReadablePath),
	allowDomains: z.array(AllowedDomain),
	allowEnv: z.array(VariableName),
});

const machineHelp = `pnpm machine --server <url> [--dir <project directory>] [--allow-read <path>] [--allow-domain <host>] [--allow-env <name>]

Connect this computer to one Pupa server and run agents in the project directory.
The token is not a flag. Paste it when asked, pipe it on standard input, or set PUPA_MACHINE_TOKEN.

--server <url>       Pupa's address. PUPA_SERVER replaces this flag.
--dir <directory>    Where agents work. A relative path starts from the directory you started in. PUPA_MACHINE_DIR replaces this flag.
--allow-read <path>  An extra path shell commands may read. Absolute, or starting with ~/. Repeat the flag for another path.
--allow-domain <host> An extra host shell commands may connect to. Repeat the flag for another host.
--allow-env <name>   An extra environment variable shell commands may read. Repeat the flag for another name.
--dry-run            Check the flags, print one JSON object, and do not connect. The token is not read.
--help               Print this text and do nothing else.

If this fails, read the hint on standard error.
machine.token_on_command_line means you passed --token. Start again without it, then paste the token, pipe it, or set PUPA_MACHINE_TOKEN.
machine.invalid_settings means a flag or an environment variable is missing or not usable. The hint names which one.`;

let values: {
	server?: string;
	token?: string;
	dir?: string;
	"allow-read": string[];
	"allow-domain": string[];
	"allow-env": string[];
	"dry-run": boolean;
	help: boolean;
};
try {
	({ values } = parseArgs({
		options: {
			server: { type: "string" },
			token: { type: "string" },
			dir: { type: "string" },
			"allow-read": { type: "string", multiple: true, default: [] },
			"allow-domain": { type: "string", multiple: true, default: [] },
			"allow-env": { type: "string", multiple: true, default: [] },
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

if (values["dry-run"]) {
	const server = values.server ?? process.env.PUPA_SERVER;
	const dir = resolve(
		startedIn,
		values.dir ?? process.env.PUPA_MACHINE_DIR ?? ".",
	);
	const checked = z
		.object({
			server: z.url({ protocol: /^https?$/ }),
			dir: z
				.string()
				.transform(existingDirectory)
				.pipe(z.string({ error: "--dir must be an existing directory." })),
			allowRead: z.array(ReadablePath),
			allowDomains: z.array(AllowedDomain),
			allowEnv: z.array(VariableName),
		})
		.safeParse({
			server,
			dir,
			allowRead: values["allow-read"],
			allowDomains: values["allow-domain"],
			allowEnv: values["allow-env"],
		});
	if (!checked.success) {
		log.error("machine.invalid_settings", {
			hint: "Pass --server <url> or set PUPA_SERVER. Pass --dir <project directory> or set PUPA_MACHINE_DIR when the start directory is wrong. A relative path counts from where you started. --allow-read takes an absolute path or one that starts with ~/, --allow-domain a host name, and --allow-env the name of an environment variable. All three repeat. --dry-run does not read a token and does not connect.",
			issues: z.prettifyError(checked.error),
		});
		process.exit(1);
	}
	const plan = `${JSON.stringify(
		{
			command: "machine",
			dryRun: true,
			changed: false,
			server: checked.data.server,
			dir: checked.data.dir,
			allowRead: checked.data.allowRead,
			allowDomains: checked.data.allowDomains,
			allowEnv: checked.data.allowEnv,
			would:
				"Connect to the server and run agents in that directory. No token was read.",
		},
		null,
		2,
	)}\n`;
	await new Promise<void>((done) => {
		process.stdout.write(plan, () => done());
	});
	process.exit(0);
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
	server: values.server ?? process.env.PUPA_SERVER,
	token: await tokenOf(),
	dir: resolve(startedIn, values.dir ?? process.env.PUPA_MACHINE_DIR ?? "."),
	allowRead: values["allow-read"],
	allowDomains: values["allow-domain"],
	allowEnv: values["allow-env"],
});
if (!settings.success) {
	log.error("machine.invalid_settings", {
		hint: "Pass --server <url> or set PUPA_SERVER. The agent works in the delivery's directory on this computer. Paste the pmt_... token when asked, pipe it on stdin, or set PUPA_MACHINE_TOKEN. --allow-read takes an absolute path or one that starts with ~/, --allow-domain a host name and --allow-env the name of an environment variable; all three repeat.",
		issues: z.prettifyError(settings.error),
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

try {
	await runMachine({
		serverUrl: settings.data.server,
		token: settings.data.token,
		workspaceDir: settings.data.dir,
		runners: {
			"claude-code": createClaudeCodeRunner(
				{
					denyRead: [],
					allowRead: settings.data.allowRead,
					allowDomains: settings.data.allowDomains,
					allowEnv: settings.data.allowEnv,
				},
				{ pathBase: settings.data.dir },
			),
			codex: createCodexRunner({ pathBase: settings.data.dir }),
			cursor: createCursorRunner({ pathBase: settings.data.dir }),
			antigravity: createAntigravityRunner({ pathBase: settings.data.dir }),
		},
		log,
		signal: stopping.signal,
	});
	process.exit(0);
} catch (error) {
	log.error("machine.stopped", { error });
	process.exit(1);
}
