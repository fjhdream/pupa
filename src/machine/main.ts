import { realpathSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createLogger } from "../server/log.ts";
import { claudeCodeRunner } from "../server/runners/claude-code.ts";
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
});

const { values } = parseArgs({
	options: {
		server: { type: "string" },
		token: { type: "string" },
		dir: { type: "string" },
	},
});

const tokenOf = async () => {
	const given = values.token ?? process.env.PUPA_MACHINE_TOKEN;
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
	dir: values.dir ?? process.env.PUPA_MACHINE_DIR ?? process.cwd(),
});
if (!settings.success) {
	log.error("machine.invalid_settings", {
		hint: "Pass --server <url> and --dir <project directory>, or set PUPA_SERVER and PUPA_MACHINE_DIR. Paste the pmt_... token when asked, or pass it with --token or PUPA_MACHINE_TOKEN.",
		issues: z.prettifyError(settings.error),
	});
	process.exit(1);
}

const stopping = new AbortController();
const stop = (signal: NodeJS.Signals) => {
	log.info("machine.stopping", { signal });
	stopping.abort();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
	await runMachine({
		serverUrl: settings.data.server,
		token: settings.data.token,
		workspaceDir: settings.data.dir,
		runners: { "claude-code": claudeCodeRunner },
		log,
		signal: stopping.signal,
	});
	process.exit(0);
} catch (error) {
	log.error("machine.stopped", { error });
	process.exit(1);
}
