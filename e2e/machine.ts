import { parseArgs } from "node:util";
import { z } from "zod";
import { askForToken } from "../src/machine/ask-token.ts";
import { runMachine } from "../src/machine/run-machine.ts";
import { createLogger } from "../src/server/log.ts";
import { createScriptedRunner } from "../src/server/runners/scripted.ts";
import { MachineToken } from "../src/shared/api.ts";
import { readyReport } from "../src/shared/programs.ts";
import { e2e } from "./contract.ts";

const Settings = z.object({
	server: z.url({ protocol: /^https?$/ }),
	token: MachineToken,
	dir: z.string().min(1),
});

const { values } = parseArgs({
	options: {
		server: { type: "string" },
		dir: { type: "string" },
		log: { type: "boolean", default: false },
	},
});
const settings = Settings.parse({
	server: values.server,
	token:
		process.env.PUPA_MACHINE_TOKEN ??
		(await askForToken(process.stdin, process.stderr)),
	dir: values.dir,
});

const stopping = new AbortController();
process.once("SIGINT", () => stopping.abort());
process.once("SIGTERM", () => stopping.abort());

await runMachine({
	serverUrl: settings.server,
	token: settings.token,
	workspaceDir: settings.dir,
	runners: {
		"claude-code": createScriptedRunner({
			steps: [
				{ kind: "note", text: "我在 Ben 的电脑上看一下项目目录。" },
				{ kind: "tool", callId: "machine-1", tool: "Bash", summary: "ls" },
				{ kind: "tool-result", callId: "machine-1", ok: true },
			],
			reply: e2e.machineReply,
			stepDelayMs: e2e.machineStepDelayMs,
		}),
	},
	log: values.log ? createLogger() : createLogger(() => {}),
	signal: stopping.signal,
	probe: async () => readyReport(),
});
process.exit(0);
