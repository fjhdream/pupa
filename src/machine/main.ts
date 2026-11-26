import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createLogger } from "../server/log.ts";
import { createClaudeCodeRunner } from "../server/runners/claude-code.ts";
import { createCodexRunner } from "../server/runners/codex.ts";
import {
	AllowedDomain,
	ReadablePath,
	VariableName,
} from "../server/runners/confine.ts";
import { createCursorRunner } from "../server/runners/cursor.ts";
import { MachineToken } from "../shared/api.ts";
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

const { values } = parseArgs({
	options: {
		server: { type: "string" },
		token: { type: "string" },
		dir: { type: "string" },
		"allow-read": { type: "string", multiple: true, default: [] },
		"allow-domain": { type: "string", multiple: true, default: [] },
		"allow-env": { type: "string", multiple: true, default: [] },
	},
});

if (values.token !== undefined) {
	log.error("machine.token_on_command_line", {
		hint: "A token on the command line shows up in the process list and in the shell history. Start again without --token and paste the token when asked, pipe it on stdin, or set PUPA_MACHINE_TOKEN. Delete this machine in 我的机器 and add it again to get a token nobody else has seen.",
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

const startedIn = process.env.INIT_CWD ?? process.cwd();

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
		},
		log,
		signal: stopping.signal,
	});
	process.exit(0);
} catch (error) {
	log.error("machine.stopped", { error });
	process.exit(1);
}
