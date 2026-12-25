import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Installation, serviceName, serviceProgram } from "./resident.ts";

export interface ServiceManager {
	/** False in a container, for example, where nothing keeps programs running. */
	usable(): Promise<boolean>;
	/** Starts the installed program now and at every login. */
	start(installation: Installation): Promise<{ outlivesLogin: boolean }>;
	stop(server: string): Promise<void>;
	/** Stops the program and forgets it. Safe when there is none. */
	remove(server: string): Promise<void>;
}

const commandTimeoutMs = 120_000;

// Every command goes through PATH, so tests can put their own in front.
function run(
	command: string,
	args: readonly string[],
): Promise<{ ok: boolean; output: string }> {
	return new Promise((resolve) => {
		execFile(
			command,
			args,
			{ timeout: commandTimeoutMs, maxBuffer: 64 * 1024 * 1024 },
			(error, stdout, stderr) =>
				resolve({
					ok: error === null,
					output: error === null ? stdout : stderr.trim() || error.message,
				}),
		);
	});
}

async function mustRun(command: string, args: readonly string[]) {
	const { ok, output } = await run(command, args);
	if (!ok) throw new Error(`${command} ${args.join(" ")}: ${output}`);
}

function writeDefinition(path: string, content: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, { mode: 0o644 });
}

function xml(tag: "key" | "string", text: string): string {
	const escaped = text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
	return `<${tag}>${escaped}</${tag}>`;
}

export function launchdDefinition(installation: Installation): string {
	const { command, environment } = serviceProgram(installation);
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"<key>Label</key>",
		xml("string", serviceName(installation.server)),
		"<key>ProgramArguments</key>",
		"<array>",
		...command.map((part) => xml("string", part)),
		"</array>",
		"<key>EnvironmentVariables</key>",
		"<dict>",
		...Object.entries(environment).flatMap(([name, value]) => [
			xml("key", name),
			xml("string", value),
		]),
		"</dict>",
		"<key>RunAtLoad</key>",
		"<true/>",
		"<key>KeepAlive</key>",
		"<dict>",
		"<key>SuccessfulExit</key>",
		"<false/>",
		"</dict>",
		"<key>ProcessType</key>",
		"<string>Interactive</string>",
		"<key>AssociatedBundleIdentifiers</key>",
		"<string>com.github.h-ai-data.pupa</string>",
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

export function launchdDefinitionPath(server: string): string {
	const name = `${serviceName(server)}.plist`;
	return join(homedir(), "Library", "LaunchAgents", name);
}

const stopTimeoutMs = 30_000;

// Over ssh to a Mac nobody is logged in to, only the user domain exists.
function launchdDomains(): [gui: string, user: string] {
	const { uid } = userInfo();
	return [`gui/${uid}`, `user/${uid}`];
}

async function loadedServices(server: string) {
	const targets = launchdDomains().map(
		(domain) => `${domain}/${serviceName(server)}`,
	);
	const found: string[] = [];
	for (const target of targets) {
		if ((await run("launchctl", ["print", target])).ok) found.push(target);
	}
	return found;
}

async function stopLaunchd(server: string) {
	for (const target of await loadedServices(server)) {
		await run("launchctl", ["bootout", target]);
		// bootout returns while the program is still ending, and loading the
		// same service again fails until it is gone.
		const deadline = Date.now() + stopTimeoutMs;
		while ((await run("launchctl", ["print", target])).ok) {
			if (Date.now() > deadline) {
				throw new Error(`${target} did not stop in ${stopTimeoutMs} ms.`);
			}
			await sleep(100);
		}
	}
}

export const launchd: ServiceManager & {
	/** Has the program check the CLIs again. False when it does not run. */
	recheckPrograms(server: string): Promise<boolean>;
} = {
	async usable() {
		const [, user] = launchdDomains();
		return (await run("launchctl", ["print", user])).ok;
	},
	async start(installation) {
		const path = launchdDefinitionPath(installation.server);
		writeDefinition(path, launchdDefinition(installation));
		const [loaded] = await loadedServices(installation.server);
		if (loaded !== undefined) {
			await mustRun("launchctl", ["kickstart", loaded]);
			return { outlivesLogin: true };
		}
		const [gui, user] = launchdDomains();
		const domain = (await run("launchctl", ["print", gui])).ok ? gui : user;
		await mustRun("launchctl", ["bootstrap", domain, path]);
		return { outlivesLogin: true };
	},
	async recheckPrograms(server) {
		const [loaded] = await loadedServices(server);
		return (
			loaded !== undefined &&
			(await run("launchctl", ["kill", "SIGHUP", loaded])).ok
		);
	},
	stop: stopLaunchd,
	async remove(server) {
		await stopLaunchd(server);
		rmSync(launchdDefinitionPath(server), { force: true });
	},
};

// systemd reads backslashes, quotes and % in every value, and also expands $
// in a command.
function systemdQuoted(text: string): string {
	const escaped = text
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("\n", "\\n")
		.replaceAll("%", "%%");
	return `"${escaped}"`;
}

export function systemdDefinition(installation: Installation): string {
	const { command, environment } = serviceProgram(installation);
	const start = command.map((part) =>
		systemdQuoted(part).replaceAll("$", () => "$$"),
	);
	return [
		"[Unit]",
		`Description=Pupa machine program for ${installation.server}`,
		"StartLimitIntervalSec=0",
		"",
		"[Service]",
		...Object.entries(environment).map(
			([name, value]) => `Environment=${systemdQuoted(`${name}=${value}`)}`,
		),
		`ExecStart=${start.join(" ")}`,
		"Restart=on-failure",
		"RestartSec=10",
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}

function unitName(server: string): string {
	return `${serviceName(server)}.service`;
}

function unitPath(server: string): string {
	const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	return join(config, "systemd", "user", unitName(server));
}

// Without polkit a user may not turn this on, but it may be on already.
async function lingers(): Promise<boolean> {
	const { username } = userInfo();
	if ((await run("loginctl", ["enable-linger", username])).ok) return true;
	const shown = await run("loginctl", [
		"show-user",
		username,
		"--property=Linger",
	]);
	return shown.ok && shown.output.trim() === "Linger=yes";
}

export const systemd: ServiceManager = {
	async usable() {
		return (await run("systemctl", ["--user", "show-environment"])).ok;
	},
	async start(installation) {
		writeDefinition(
			unitPath(installation.server),
			systemdDefinition(installation),
		);
		await mustRun("systemctl", ["--user", "daemon-reload"]);
		await mustRun("systemctl", [
			"--user",
			"enable",
			"--now",
			unitName(installation.server),
		]);
		return { outlivesLogin: await lingers() };
	},
	async stop(server) {
		if (!existsSync(unitPath(server))) return;
		await mustRun("systemctl", ["--user", "stop", unitName(server)]);
	},
	async remove(server) {
		if (!existsSync(unitPath(server))) return;
		await mustRun("systemctl", [
			"--user",
			"disable",
			"--now",
			unitName(server),
		]);
		rmSync(unitPath(server));
		await mustRun("systemctl", ["--user", "daemon-reload"]);
	},
};

export const serviceManager = process.platform === "darwin" ? launchd : systemd;
