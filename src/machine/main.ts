import { parseArgs } from "node:util";
import { z } from "zod";
import { createLogger } from "../server/log.ts";
import { claudeCodeRunner } from "../server/runners/claude-code.ts";
import { MachineToken } from "../shared/api.ts";
import { runMachine } from "./run-machine.ts";

const log = createLogger();

const Settings = z.object({
	server: z.url({ protocol: /^https?$/ }),
	token: MachineToken,
});

const { values } = parseArgs({
	options: {
		server: { type: "string" },
		token: { type: "string" },
	},
});

const settings = Settings.safeParse({
	server: values.server ?? process.env.PUPA_SERVER,
	token: values.token ?? process.env.PUPA_MACHINE_TOKEN,
});
if (!settings.success) {
	log.error("machine.invalid_settings", {
		hint: "Pass --server <url> and --token <pmt_...>, or set PUPA_SERVER and PUPA_MACHINE_TOKEN.",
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
		workspaceDir: process.cwd(),
		runners: { "claude-code": claudeCodeRunner },
		log,
		signal: stopping.signal,
	});
	process.exit(0);
} catch (error) {
	log.error("machine.stopped", { error });
	process.exit(1);
}
