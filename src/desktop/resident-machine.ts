import { existsSync, realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	installResident,
	uninstallResident,
} from "../machine/install-resident.ts";
import type { LocalMachineLink } from "../machine/link.ts";
import {
	type AppLauncher,
	type Installation,
	readInstallation,
	readInstallations,
	writeInstallation,
} from "../machine/resident.ts";
import { savedTokenFor } from "../machine/saved-token.ts";
import {
	launchd,
	launchdDefinitionPath,
	serviceManager,
} from "../machine/service-managers.ts";
import { createPooledMachineTransport } from "../machine/transport.ts";
import { whoseToken } from "../machine/whose-token.ts";
import type { Logger } from "../runtime/log.ts";
import { checkBundleReplaceable } from "./install-update.ts";

/** How launchd starts this copy of the app, if it stays where it is. */
export function thisAppLauncher({
	isPackaged,
	version,
}: {
	isPackaged: boolean;
	version: string;
}): AppLauncher | undefined {
	const bundle = checkBundleReplaceable({ isPackaged });
	// An app the person may not replace still runs from there.
	if (!bundle.ok && bundle.reason !== "not-writable") return undefined;
	return {
		kind: "app",
		executable: realpathSync(process.execPath),
		entry: fileURLToPath(new URL("../machine/main.js", import.meta.url)),
		version,
	};
}

type Link = Parameters<LocalMachineLink>[0];

async function startOrRecheck(installation: Installation) {
	if (!(await launchd.recheckPrograms(installation.server))) {
		await serviceManager.start(installation);
	}
}

// Resolves with false when this computer has to connect from inside the app.
async function startResident(
	app: AppLauncher | undefined,
	{ serverUrl, token, workspacesRoot, log }: Link,
): Promise<boolean> {
	const installed = readInstallation(serverUrl);
	const saved = savedTokenFor(serverUrl);
	const savedToken = saved.read();
	const installedByOther =
		installed?.launcher.kind === "command" ||
		(installed?.launcher.kind === "app" &&
			app === undefined &&
			existsSync(installed.launcher.executable));
	try {
		if (installedByOther) {
			if (savedToken === undefined) {
				saved.save(token);
			} else if (savedToken !== token) {
				// That program connects a machine of somebody else.
				return false;
			}
			await startOrRecheck(installed);
			return true;
		}
		if (app === undefined) return false;
		const wanted: Installation = {
			server: serverUrl,
			launcher: app,
			options: installed?.options ?? {
				dir: workspacesRoot,
				mounts: [],
				allowRead: [],
				allowDomains: [],
				allowEnv: [],
			},
		};
		if (savedToken !== token || !isDeepStrictEqual(installed, wanted)) {
			await installResident(wanted, token);
		} else {
			await startOrRecheck(wanted);
		}
		return true;
	} catch (error) {
		log.error("desktop.resident_not_started", { error });
		if (!installedByOther) await removeResident(serverUrl, log);
		return false;
	}
}

async function removeResident(serverUrl: string, log: Logger) {
	try {
		await uninstallResident(serverUrl);
	} catch (error) {
		log.error("desktop.resident_not_removed", { error });
	}
}

// The background program forgets a token the server rejects, and somebody may
// connect this computer as another machine from a terminal.
async function untilTokenChanges({
	serverUrl,
	token,
	signal,
}: Link): Promise<"stopped" | "token-rejected"> {
	const saved = savedTokenFor(serverUrl);
	while (!signal.aborted && saved.read() === token) {
		await sleep(1_000, undefined, { signal }).catch(() => {});
	}
	if (signal.aborted || saved.read() !== undefined) return "stopped";
	const transport = createPooledMachineTransport();
	const owner = await whoseToken(transport, serverUrl, token, signal);
	await transport.close();
	// A server that cannot say has just rejected the token all the same.
	return owner.kind === "rejected" || owner.kind === "unsupported"
		? "token-rejected"
		: "stopped";
}

/**
 * Connects this computer through the program that stays in the background, and
 * from inside the app only where that program cannot be installed.
 */
export function linkResidentMachine(
	app: AppLauncher | undefined,
	linkInProcess: LocalMachineLink,
): LocalMachineLink {
	return async (link) =>
		(await startResident(app, link))
			? untilTokenChanges(link)
			: linkInProcess(link);
}

/** Takes this computer off a server, unless /connect.sh put it there. */
export async function leaveServer(serverUrl: string, log: Logger) {
	if (readInstallation(serverUrl)?.launcher.kind === "app") {
		await removeResident(serverUrl, log);
	}
}

/**
 * Records the version an update brings, so that the new app finds its program
 * up to date. Resolves the definitions of the programs that run from the bundle.
 */
export function updateResidents(bundlePath: string, version: string): string[] {
	return readInstallations().flatMap(({ launcher, ...rest }) => {
		if (
			launcher.kind !== "app" ||
			!launcher.executable.startsWith(`${bundlePath}/`)
		) {
			return [];
		}
		try {
			writeInstallation({ ...rest, launcher: { ...launcher, version } });
		} catch {
			// The new app then installs its program again when it opens.
		}
		return launchdDefinitionPath(rest.server);
	});
}
