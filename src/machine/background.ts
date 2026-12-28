import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connectCommand } from "../../packages/contract/src/connect.ts";
import type { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { readRedactedLogTailFile } from "../runtime/diagnostics/index.ts";
import { installResident, uninstallResident } from "./install-resident.ts";
import {
	downloadLimitSeconds,
	type Installation,
	type ResidentOptions,
	readInstallation,
	residentFiles,
} from "./resident.ts";
import { savedTokenFor } from "./saved-token.ts";
import { createPooledMachineTransport } from "./transport.ts";
import { whoseToken } from "./whose-token.ts";

function say(...lines: string[]) {
	process.stdout.write(`${lines.join("\n")}\n`);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// curl and Node.js read these when they start, so the login shell, which the
// program reads later, cannot supply them.
const certificateVariables = [
	"NODE_EXTRA_CA_CERTS",
	"CURL_CA_BUNDLE",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
];

// The app keeps starting the program it installed, for as long as it is there.
function launcherFor(server: string): Installation["launcher"] {
	const launcher = readInstallation(server)?.launcher;
	if (launcher?.kind === "app" && existsSync(launcher.executable)) {
		return launcher;
	}
	const { PATH = "", PUPA_NODE_MIRROR } = process.env;
	const environment: Record<string, string> = { PATH };
	if (PUPA_NODE_MIRROR !== undefined) {
		environment.PUPA_NODE_MIRROR = PUPA_NODE_MIRROR;
	}
	for (const name of certificateVariables) {
		const path = process.env[name];
		// The service starts in another folder than this command.
		if (path) environment[name] = resolve(path);
	}
	return { kind: "command", environment };
}

// The first start downloads the program before it connects.
const connectTimeoutMs = downloadLimitSeconds * 1_000 + 30_000;

async function connects(server: string): Promise<boolean> {
	const startedAt = Date.now();
	let explained = false;
	while (!existsSync(residentFiles(server).connected)) {
		const waitedMs = Date.now() - startedAt;
		if (waitedMs > connectTimeoutMs) return false;
		if (waitedMs >= 10_000 && !explained) {
			explained = true;
			say(
				"The background program is still starting. This can take a few minutes.",
				...(process.platform === "darwin"
					? ["If macOS asks for access to a folder, click Allow."]
					: []),
				"You do not have to wait. After Ctrl-C the program goes on in the background.",
			);
		}
		await sleep(200);
	}
	return true;
}

/** Resolves with the exit code of the command the person ran. */
export async function installInBackground({
	server,
	options,
	token,
}: {
	server: string;
	options: ResidentOptions;
	token: MachineToken;
}): Promise<0 | 1> {
	const transport = createPooledMachineTransport();
	const owner = await whoseToken(transport, server, token);
	await transport.close();
	switch (owner.kind) {
		case "known":
			break;
		case "rejected":
			savedTokenFor(server).forget(token);
			say(
				`${server} rejected this machine token. It may have been revoked.`,
				"Create a new machine in Pupa, run this command again and paste its token.",
			);
			return 1;
		case "unsupported":
			say(`${server} is older than this program. Update the server first.`);
			return 1;
		case "unreachable":
			say(
				`Could not ask ${server} about this machine token: ${owner.reason}.`,
				"Check the address and the network, then run this command again.",
			);
			return 1;
		default: {
			const unreachable: never = owner;
			return unreachable;
		}
	}

	let outlivesLogin: boolean;
	try {
		({ outlivesLogin } = await installResident(
			{ server, launcher: launcherFor(server), options },
			token,
		));
	} catch (error) {
		say(`Could not start the background program. ${messageOf(error)}`);
		return 1;
	}
	const { log } = residentFiles(server);
	if (!(await connects(server))) {
		say(
			"The program is installed and keeps trying, but it has not connected yet.",
			`The end of its log, ${log}:`,
			...readRedactedLogTailFile(log, {
				maxLines: 20,
				maxReadBytes: 32 * 1024,
			}),
		);
		return 1;
	}
	say(
		`Connected as ${owner.machine.name}.`,
		outlivesLogin
			? "Pupa keeps running in the background and starts again after a restart. You can close this terminal."
			: "Pupa keeps running in the background. You can close this terminal.",
		`Log: ${log}`,
		`To stop it and remove it: ${connectCommand(server)} -s -- --uninstall`,
		...(outlivesLogin
			? []
			: [
					"",
					"It stops when you log out, because your account may not keep programs running.",
					`To keep it running, run: sudo loginctl enable-linger ${userInfo().username}`,
				]),
	);
	return 0;
}

/** Resolves with the exit code of the command the person ran. */
export async function uninstallFromBackground(server: string): Promise<0 | 1> {
	try {
		await uninstallResident(server);
	} catch (error) {
		say(`Could not remove the background program. ${messageOf(error)}`);
		return 1;
	}
	say(
		"Pupa no longer runs in the background on this computer, and its token is deleted.",
		"To take the machine off your list as well, revoke it in My machines.",
	);
	return 0;
}
