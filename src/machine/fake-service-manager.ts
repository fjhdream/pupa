// Stands in for launchctl, systemctl and loginctl in tests, so that no test
// installs anything on the computer it runs on. It starts the real program from
// the real definition, in the bare environment a service manager gives it,
// starts it again after a failure, and refuses a call it does not know.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

interface Service {
	domain: string;
	definition: string;
	// Runs the program until it ends well or is stopped.
	supervisor: number;
	program: number;
}

interface Definition {
	command: string[];
	environment: Record<string, string>;
}

const commands = ["launchctl", "systemctl", "loginctl"] as const;
const { uid, username } = userInfo();

/** Claude Code as the check of the programs sees it once a person signed in. */
export const signedInClaude = `#!/bin/sh
case "$*" in
	--version) echo "2.1.295 (Claude Code)" ;;
	"auth status") echo '{"loggedIn":true}' ;;
esac
`;

/** The folder in bin has to come first on PATH. */
export function createFakeServiceManager(home: string) {
	const bin = join(home, "service-bin");
	const state = join(home, "service-state");
	mkdirSync(bin);
	mkdirSync(state);
	for (const command of commands) {
		writeFileSync(
			join(bin, command),
			`#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(import.meta.url)}" "${state}" ${command} "$@"\n`,
			{ mode: 0o755 },
		);
	}
	const shell = join(state, "login-shell");
	const profile = join(home, ".profile");
	writeFileSync(
		shell,
		`#!/bin/sh\n[ ! -e "$HOME/.profile" ] || . "$HOME/.profile"\nexec /bin/sh -c "$2"\n`,
		{ mode: 0o755 },
	);
	function services(): Service[] {
		return readdirSync(state)
			.filter((name) => name.endsWith(".json"))
			.map((name) => JSON.parse(readFileSync(join(state, name), "utf8")));
	}
	async function stop() {
		for (const { supervisor, program } of services()) {
			for (const pid of [supervisor, program]) {
				if (alive(pid)) process.kill(pid, "SIGKILL");
				while (alive(pid)) {
					await sleep(10);
				}
			}
		}
	}
	return {
		bin,
		stop,
		/** Starts every installed program again, as after a restart. */
		async reboot() {
			await stop();
			for (const { domain, definition } of services()) {
				const extension = domain === "systemd" ? "" : ".plist";
				await launch(
					state,
					basename(definition, extension),
					domain,
					definition,
				);
			}
		},
		/** Installs a CLI in a folder that the login shell puts on PATH from now on. */
		installCli(name: string, script: string) {
			const folder = join(home, "cli", name);
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, name), script, { mode: 0o755 });
			appendFileSync(profile, `PATH="${folder}:$PATH"\n`);
		},
		/** Fails every call from now on, as in a container. */
		breakDown: () => writeFileSync(join(state, "broken"), ""),
		/** Leaves only ssh to this Mac, with nobody at its desktop. */
		logOut: () => writeFileSync(join(state, "logged-out"), ""),
		/** Refuses to let a program outlive the login, as without polkit. */
		denyLinger: () => writeFileSync(join(state, "no-linger"), ""),
		/** The process of every program that runs now. */
		running: () =>
			services()
				.map(({ program }) => program)
				.filter(alive),
		/** The calls no real service manager would have understood. */
		unexpected(): string {
			const path = join(state, "unexpected");
			return existsSync(path) ? readFileSync(path, "utf8") : "";
		},
	};
}

function alive(pid: number): boolean {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
}

function launchdDefinition(path: string): Definition {
	const plist = readFileSync(path, "utf8");
	function strings(text: string | undefined, tag: string): string[] {
		return [
			...(text ?? "").matchAll(new RegExp(`<${tag}>(.*?)</${tag}>`, "gs")),
		]
			.map(([, value = ""]) => value)
			.map((value) => {
				if (/[<>]|&(?!amp;|lt;|gt;)/.test(value)) {
					throw new Error(`${path} is not XML at ${value}`);
				}
				return value
					.replaceAll("&lt;", "<")
					.replaceAll("&gt;", ">")
					.replaceAll("&amp;", "&");
			});
	}
	const list = /<key>ProgramArguments<\/key>\n<array>(.*?)<\/array>/s.exec(
		plist,
	);
	const variables =
		/<key>EnvironmentVariables<\/key>\n<dict>(.*?)<\/dict>/s.exec(plist);
	const values = strings(variables?.[1], "string");
	return {
		command: strings(list?.[1], "string"),
		environment: Object.fromEntries(
			strings(variables?.[1], "key").map((name, at) => [
				name,
				values[at] ?? "",
			]),
		),
	};
}

// The rules of systemd.service(5) for quotes, backslashes, % and $.
function systemdWords(line: string, expandsVariables: boolean): string[] {
	return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, quoted = ""]) =>
		quoted.replace(/\\(.)|%(.?)|\$(.?)/g, (all, escaped, percent, dollar) => {
			if (escaped !== undefined) return escaped === "n" ? "\n" : escaped;
			if (percent !== undefined) {
				if (percent === "%") return "%";
				throw new Error(`systemd would replace ${all}`);
			}
			if (!expandsVariables) return all;
			if (dollar === "$") return "$";
			throw new Error(`systemd would expand ${all}`);
		}),
	);
}

function systemdDefinition(path: string): Definition {
	const lines = readFileSync(path, "utf8").split("\n");
	function values(key: string): string[] {
		return lines
			.filter((line) => line.startsWith(`${key}=`))
			.map((line) => line.slice(key.length + 1));
	}
	return {
		command: systemdWords(values("ExecStart")[0] ?? "", true),
		environment: Object.fromEntries(
			values("Environment")
				.flatMap((line) => systemdWords(line, false))
				.map((entry) => {
					const at = entry.indexOf("=");
					return [entry.slice(0, at), entry.slice(at + 1)];
				}),
		),
	};
}

function serviceFile(state: string, name: string): string {
	return join(state, `${name}.json`);
}

function find(state: string, name: string): Service | undefined {
	const path = serviceFile(state, name);
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8"));
}

// While this file is there the supervisor does not start the program again.
function stopFile(state: string, name: string): string {
	return join(state, `${name}.stop`);
}

async function launch(
	state: string,
	name: string,
	domain: string,
	definition: string,
) {
	const supervisor = spawn(
		process.execPath,
		[
			fileURLToPath(import.meta.url),
			state,
			"supervise",
			name,
			domain,
			definition,
		],
		{ detached: true, stdio: "ignore" },
	);
	supervisor.unref();
	while (find(state, name)?.supervisor !== supervisor.pid) {
		await sleep(10);
	}
}

async function supervise(
	state: string,
	name: string,
	domain: string,
	definition: string,
) {
	const { command, environment } =
		domain === "systemd"
			? systemdDefinition(definition)
			: launchdDefinition(definition);
	const path = serviceFile(state, name);
	let code: number | null;
	do {
		const program = spawn(command[0] ?? "", command.slice(1), {
			cwd: "/",
			detached: true,
			stdio: "ignore",
			env: {
				HOME: dirname(state),
				USER: username,
				SHELL: join(state, "login-shell"),
				TMPDIR: tmpdir(),
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				...environment,
			},
		});
		const service: Service = {
			domain,
			definition,
			supervisor: process.pid,
			program: program.pid ?? 0,
		};
		writeFileSync(`${path}.new`, JSON.stringify(service));
		renameSync(`${path}.new`, path);
		[code] = await once(program, "exit");
		await sleep(100);
	} while (code !== 0 && !existsSync(stopFile(state, name)));
	if (existsSync(stopFile(state, name))) {
		rmSync(path);
		rmSync(stopFile(state, name));
	}
}

// Returns at once, as launchctl bootout does.
function stopProgram(state: string, name: string, service: Service) {
	if (!alive(service.supervisor)) {
		rmSync(serviceFile(state, name));
		return;
	}
	writeFileSync(stopFile(state, name), "");
	if (alive(service.program)) process.kill(service.program, "SIGTERM");
}

async function serve(state: string, command: string, args: string[]) {
	const call = [command, ...args].join(" ");

	function fail(code: number, message: string): never {
		process.stderr.write(`${message}\n`);
		process.exit(code);
	}

	if (existsSync(join(state, "broken"))) fail(1, "Failed to connect to bus");

	const [verb = "", target = "", definition = ""] = args;
	const name = basename(target);
	if (command === "launchctl") {
		const domain = `gui/${uid}`;
		if (existsSync(join(state, "logged-out"))) {
			fail(125, "Domain does not support specified action");
		}
		if (verb === "print" && target === domain) return;
		if (verb === "bootstrap" && target === domain) {
			const label = basename(definition, ".plist");
			if (find(state, label)) {
				fail(5, "Bootstrap failed: 5: Input/output error");
			}
			return launch(state, label, target, definition);
		}
		if (verb === "kill" && target === "SIGHUP") {
			const service = find(state, basename(definition));
			if (service === undefined || !alive(service.program)) {
				return fail(3, "No process to signal.");
			}
			process.kill(service.program, "SIGHUP");
			return;
		}
		const service = find(state, name);
		if (
			["print", "bootout", "kickstart"].includes(verb) &&
			target === `${domain}/${name}`
		) {
			if (service === undefined) {
				return fail(113, "Could not find service");
			}
			if (verb === "bootout") stopProgram(state, name, service);
			if (verb === "kickstart" && !alive(service.supervisor)) {
				await launch(state, name, service.domain, service.definition);
			}
			return;
		}
	}
	if (command === "systemctl" && verb === "--user") {
		const [, userVerb = "", ...rest] = args;
		if (["show-environment", "daemon-reload"].includes(userVerb)) return;
		const unit = rest.at(-1) ?? "";
		const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
		const unitFile = join(config, "systemd", "user", unit);
		if (!existsSync(unitFile)) fail(5, `Unit ${unit} not loaded.`);
		const service = find(state, unit);
		if (call === `systemctl --user enable --now ${unit}`) {
			if (service === undefined || !alive(service.supervisor)) {
				await launch(state, unit, "systemd", unitFile);
			}
			return;
		}
		if (
			call === `systemctl --user stop ${unit}` ||
			call === `systemctl --user disable --now ${unit}`
		) {
			if (service === undefined) return;
			stopProgram(state, unit, service);
			while (find(state, unit) !== undefined) {
				await sleep(10);
			}
			return;
		}
	}
	const lingers = !existsSync(join(state, "no-linger"));
	if (call === `loginctl enable-linger ${username}`) {
		if (!lingers) fail(1, "Could not enable linger: Access denied");
		return;
	}
	if (call === `loginctl show-user ${username} --property=Linger`) {
		process.stdout.write(`Linger=${lingers ? "yes" : "no"}\n`);
		return;
	}
	appendFileSync(join(state, "unexpected"), `${call}\n`);
	fail(64, `The fake does not know this call: ${call}`);
}

if (import.meta.main) {
	const [state = "", command = "", ...args] = process.argv.slice(2);
	if (command === "supervise") {
		const [name = "", domain = "", definition = ""] = args;
		await supervise(state, name, domain, definition);
	} else {
		await serve(state, command, args);
	}
}
