import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectScriptPath } from "../../packages/contract/src/connect.ts";
import {
	type MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import {
	addAgent,
	type Client,
	createDelivery,
	createMachine,
	finishedRuns,
	listen,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
} from "../server/testing.ts";
import {
	createFakeServiceManager,
	signedInClaude,
} from "./fake-service-manager.ts";
import { machinesOf } from "./machine-test-helpers.ts";

const entry = fileURLToPath(new URL("./main.ts", import.meta.url));

async function setUp(t: TestContext, intercept?: Parameters<typeof listen>[1]) {
	const home = mkdtempSync(join(realpathSync(tmpdir()), "pupa-background-"));
	const services = createFakeServiceManager(home);
	const pupa = await startPupa({});
	const server = await listen(pupa.app, intercept);
	const { client } = await setUpAdmin(pupa.app);
	const { machine, token } = await createMachine(client, "Ana's laptop");
	const programs = new Set<ReturnType<typeof spawn>>();
	t.after(async () => {
		for (const program of programs) {
			program.kill("SIGKILL");
		}
		await services.stop();
		assert.equal(services.unexpected(), "");
		server.close();
		await pupa.close();
		rmSync(home, { recursive: true, force: true });
	});

	function start(
		command: string,
		args: string[],
		{ input = "", env = {} }: { input?: string; env?: NodeJS.ProcessEnv } = {},
	) {
		const program = spawn(command, args, {
			cwd: home,
			// Without a terminal of its own the script would ask for the token in
			// the terminal that runs this test.
			detached: true,
			env: {
				HOME: home,
				SHELL: "/bin/sh",
				PATH: [
					services.bin,
					dirname(process.execPath),
					"/usr/bin",
					"/bin",
					"/usr/sbin",
					"/sbin",
				].join(delimiter),
				...env,
			},
		});
		programs.add(program);
		let output = "";
		for (const stream of [program.stdout, program.stderr]) {
			stream.setEncoding("utf8").on("data", (text: string) => {
				output += text;
			});
		}
		program.stdin.end(input);
		const exited = once(program, "close").then(([code]) => {
			programs.delete(program);
			return { code, output };
		});
		return { program, exited, output: () => output };
	}

	return {
		home,
		services,
		server,
		client,
		machine,
		token,
		start,
		/** Runs the command of the add machine dialog with these options. */
		async connect(args: string[] = [], given?: MachineToken) {
			const script = await fetch(new URL(connectScriptPath, server.url));
			return start("/bin/sh", ["-s", "--", ...args], {
				input: await script.text(),
				env: given === undefined ? {} : { PUPA_MACHINE_TOKEN: given },
			}).exited;
		},
		/** Starts the program the way the service definition does. */
		startService: (args: string[] = [], env?: NodeJS.ProcessEnv) =>
			start(
				process.execPath,
				[entry, "--server", server.url, "--service", ...args],
				{ env },
			),
		saveToken() {
			const tokens = join(home, ".pupa", "machine-tokens");
			mkdirSync(tokens, { recursive: true });
			writeFileSync(join(tokens, encodeURIComponent(server.url)), token);
		},
		resident: join(home, ".pupa", "resident"),
		tokens: join(home, ".pupa", "machine-tokens"),
		record: join(
			home,
			".pupa",
			"resident",
			`${encodeURIComponent(server.url)}.json`,
		),
	};
}

async function until(check: () => boolean | Promise<boolean>, what: string) {
	const deadline = Date.now() + 20_000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await sleep(20);
	}
}

function isOnline(client: Client) {
	return async () => (await machinesOf(client)).some(({ online }) => online);
}

function hasClaude(client: Client) {
	return async () =>
		(await machinesOf(client)).some(
			({ programs }) => programs["claude-code"].state === "ready",
		);
}

const appLauncher = {
	kind: "app",
	executable: process.execPath,
	entry,
	version: "1.0.0",
};

function recordAppInstallation(path: string, server: string, dir?: string) {
	mkdirSync(dirname(path), { recursive: true });
	const options = {
		dir,
		mounts: [],
		allowRead: ["/opt/recorded"],
		allowDomains: [],
		allowEnv: [],
	};
	writeFileSync(
		path,
		JSON.stringify({ server, launcher: appLauncher, options }),
	);
}

test("the connect command leaves the machine connected, also after a restart, a plain rerun keeps its mounts, and --uninstall takes it away", async (t) => {
	let scriptServed = true;
	const { home, services, client, token, connect, resident, tokens } =
		await setUp(t, (request) =>
			!scriptServed && new URL(request.url).pathname === connectScriptPath
				? new Response(null, { status: 503 })
				: undefined,
		);
	mkdirSync(join(home, "slides=2026"));

	const first = await connect(["--mount", "slides=./slides=2026"], token);
	assert.equal(first.code, 0, first.output);
	assert.match(first.output, /Connected as Ana's laptop\./);
	assert.match(first.output, /connect\.sh \| sh -s -- --uninstall/);
	const [before] = services.running();
	const [connected] = await machinesOf(client);
	assert.equal(connected?.online, true);
	assert.deepEqual(connected.mounts, [
		{ name: "slides", label: "slides=2026" },
	]);

	const again = await connect();
	assert.equal(again.code, 0, again.output);
	assert.equal(services.running().length, 1);
	assert.notEqual(services.running()[0], before);
	const machines = await machinesOf(client);
	assert.equal(machines.length, 1);
	assert.deepEqual(machines[0]?.mounts, connected.mounts);

	const [marker = ""] = readdirSync(resident).filter((name) =>
		name.endsWith(".connected"),
	);
	rmSync(join(resident, marker));
	scriptServed = false;
	await services.reboot();
	await until(
		() => existsSync(join(resident, marker)),
		"the machine is connected again",
	);
	scriptServed = true;

	for (const _ of ["once", "twice"]) {
		const removed = await connect(["--uninstall"]);
		assert.equal(removed.code, 0, removed.output);
	}
	assert.deepEqual(services.running(), []);
	assert.deepEqual(readdirSync(tokens), []);
	assert.deepEqual(
		readdirSync(resident).filter((name) => !name.endsWith(".log")),
		[],
	);
});

test("--uninstall --dry-run says what it would take away and leaves it", async (t) => {
	const { services, token, connect, record, tokens } = await setUp(t);
	assert.equal((await connect([], token)).code, 0);
	const before = services.running();

	const dry = await connect(["--uninstall", "--dry-run", "--dir", "missing"]);
	assert.equal(dry.code, 0, dry.output);
	const plan = JSON.parse(dry.output);
	assert.equal(plan.dryRun, true);
	assert.equal(plan.changed, false);
	assert.match(plan.would, /^Stop the background program .* delete/);
	assert.deepEqual(services.running(), before);
	assert.equal(existsSync(record), true);
	assert.equal(readdirSync(tokens).length, 1);
});

test("the background program gets the certificate settings of the terminal, and loses the ones the next run leaves out", async (t) => {
	const { home, services, server, token, start } = await setUp(t);
	const names = [
		"CURL_CA_BUNDLE",
		"HTTPS_PROXY",
		"NODE_EXTRA_CA_CERTS",
		"SSL_CERT_DIR",
		"SSL_CERT_FILE",
	];
	// The script of the service takes the first node on PATH.
	const seen = join(home, "seen");
	writeFileSync(
		join(services.bin, "node"),
		`#!/bin/sh
env | grep -E '^(${names.join("|")})=' | sort >"${seen}"
exec "${process.execPath}" "$@"
`,
		{ mode: 0o755 },
	);
	async function install(certificates: NodeJS.ProcessEnv) {
		const { code, output } = await start(
			process.execPath,
			[entry, "--server", server.url, "--background"],
			{ env: { PUPA_MACHINE_TOKEN: token, ...certificates } },
		).exited;
		assert.equal(code, 0, output);
		return readFileSync(seen, "utf8").split("\n").filter(Boolean);
	}

	assert.deepEqual(
		await install({
			CURL_CA_BUNDLE: "/etc/company/bundle.pem",
			HTTPS_PROXY: "http://name:secret@127.0.0.1:9",
			NODE_EXTRA_CA_CERTS: "company.pem",
			SSL_CERT_DIR: "/etc/company/certs:/etc/ssl/certs",
			SSL_CERT_FILE: "/etc/company/file.pem",
		}),
		[
			"CURL_CA_BUNDLE=/etc/company/bundle.pem",
			`NODE_EXTRA_CA_CERTS=${join(home, "company.pem")}`,
			"SSL_CERT_DIR=/etc/company/certs:/etc/ssl/certs",
			"SSL_CERT_FILE=/etc/company/file.pem",
		],
	);
	assert.deepEqual(await install({ SSL_CERT_FILE: "/etc/company/file.pem" }), [
		"SSL_CERT_FILE=/etc/company/file.pem",
	]);
});

// Runs the command of the add machine dialog up to where the service downloads
// the program for the first time, on a clock the test moves.
async function startSlowly(t: TestContext) {
	let downloading = false;
	const mayDownload = Promise.withResolvers<void>();
	const { home, services, server, client, token, start } = await setUp(
		t,
		async (request) => {
			if (new URL(request.url).pathname !== connectScriptPath) return undefined;
			downloading = true;
			await mayDownload.promise;
			return undefined;
		},
	);
	const ahead = join(home, "ahead");
	function moveClock(seconds: number) {
		writeFileSync(ahead, String(seconds * 1_000));
	}
	moveClock(0);
	const clock = join(home, "clock.mjs");
	writeFileSync(
		clock,
		`import { readFileSync } from "node:fs";
const { now } = Date;
Date.now = () => now() + Number(readFileSync(${JSON.stringify(ahead)}, "utf8"));
`,
	);
	const command = start(
		process.execPath,
		[entry, "--server", server.url, "--background"],
		{ env: { PUPA_MACHINE_TOKEN: token, NODE_OPTIONS: `--import=${clock}` } },
	);
	await until(() => downloading, "the service downloads the program");
	assert.equal(command.output(), "");
	moveClock(10);
	await until(
		() => command.output().includes("Ctrl-C"),
		"the command says that the program is still starting",
	);
	return {
		services,
		client,
		command,
		moveClock,
		finishDownload: () => mayDownload.resolve(),
	};
}

test("the connect command waits for a first download that takes as long as it may, and says once that it does", async (t) => {
	const { command, moveClock, finishDownload } = await startSlowly(t);
	moveClock(120);
	finishDownload();
	const { code, output } = await command.exited;
	assert.equal(code, 0, output);
	assert.equal(output.match(/Ctrl-C/g)?.length, 1);
	assert.equal(output.includes("click Allow"), process.platform === "darwin");
	assert.match(output, /Connected as Ana's laptop\./);
});

test("Ctrl-C while the program is still starting leaves it to connect in the background", async (t) => {
	const { services, client, command, finishDownload } = await startSlowly(t);
	const { pid } = command.program;
	assert.ok(pid);
	const running = services.running();
	assert.equal(running.length, 1);
	// A terminal sends the signal to the whole process group.
	process.kill(-pid, "SIGINT");
	await command.exited;
	assert.equal(command.program.signalCode, "SIGINT");

	finishDownload();
	await until(isOnline(client), "the machine is online");
	assert.deepEqual(services.running(), running);
});

test("the connect command gives up on a program that never connects, and leaves it running", async (t) => {
	const { services, command, moveClock } = await startSlowly(t);
	moveClock(1_000);
	const { code, output } = await command.exited;
	assert.equal(code, 1);
	assert.match(output, /keeps trying, but it has not connected yet/);
	assert.equal(services.running().length, 1);
});

// A run of this one ends once $HOME/run-may-end exists.
const slowCodex = `#!/bin/sh
case "$*" in
	--version) echo "codex-cli 0.98.0" ;;
	"login status") echo "Logged in using ChatGPT" ;;
	"debug models") echo '{"models":[]}' ;;
	*)
		cat >/dev/null
		touch "$HOME/run-started"
		while [ -e "$HOME" ] && [ ! -e "$HOME/run-may-end" ]; do sleep 0.05; done
		echo '{"type":"item.completed","item":{"id":"1","type":"agent_message","text":"Done."}}'
		echo '{"type":"turn.completed"}'
		;;
esac
`;

test("a CLI installed after the start becomes usable on SIGHUP, and a run in progress and one that waits both finish", async (t) => {
	const { home, services, client, machine, token, connect } = await setUp(t);
	services.installCli("codex", slowCodex);
	assert.equal((await connect([], token)).code, 0);
	const running = services.running();
	await until(
		async () => (await machinesOf(client))[0]?.programs.codex.state === "ready",
		"Codex is usable",
	);
	assert.equal(await hasClaude(client)(), false);
	const delivery = await createDelivery(client);
	await addAgent(
		client,
		delivery.id,
		"codex",
		{ kind: "machine", machineId: machine.id, acceptsRoomCommands: true },
		{ runner: "codex", model: "gpt-6.2-sol" },
	);
	await say(client, delivery.id, "@codex start");
	await say(client, delivery.id, "@codex then this");
	await until(() => existsSync(join(home, "run-started")), "the run started");

	services.installCli("claude", signedInClaude);
	for (const pid of running) {
		process.kill(pid, "SIGHUP");
	}
	await until(hasClaude(client), "Claude Code is usable");
	assert.deepEqual(services.running(), running);

	writeFileSync(join(home, "run-may-end"), "");
	const events = await readEvents(client, delivery.id, finishedRuns(2));
	for (const runId of queuedRunIds(events)) {
		const outcome = outcomeOf(events, runId);
		assert.equal(outcome?.kind, "succeeded", JSON.stringify(outcome));
	}
	assert.ok(events.every(({ kind }) => kind !== "run.waiting"));
});

test("a SIGHUP during a check of the programs leads to another check", async (t) => {
	const { home, services, client, token, connect } = await setUp(t);
	services.installCli(
		"claude",
		`#!/bin/sh
case "$*" in
	--version) echo "2.1.295 (Claude Code)" ;;
	"auth status")
		answer=$(cat "$HOME/claude-login")
		touch "$HOME/claude-asked"
		while [ -e "$HOME" ] && [ ! -e "$HOME/claude-may-answer" ]; do sleep 0.05; done
		echo "$answer"
		;;
esac
`,
	);
	writeFileSync(join(home, "claude-login"), '{"loggedIn":false}');
	assert.equal((await connect([], token)).code, 0);
	await until(() => existsSync(join(home, "claude-asked")), "the check runs");

	writeFileSync(join(home, "claude-login"), '{"loggedIn":true}');
	for (const pid of services.running()) {
		process.kill(pid, "SIGHUP");
	}
	writeFileSync(join(home, "claude-may-answer"), "");
	await until(hasClaude(client), "Claude Code is usable");
});

test("--foreground keeps the machine in the terminal", async (t) => {
	const { services, client, server, token, start } = await setUp(t);
	const { program, exited } = start(
		process.execPath,
		[entry, "--server", server.url, "--background", "--foreground"],
		{ env: { PUPA_MACHINE_TOKEN: token } },
	);
	await until(isOnline(client), "the machine is online");
	assert.deepEqual(services.running(), []);
	program.kill("SIGTERM");
	assert.equal((await exited).code, 0);
});

test("a computer without a service manager says so and stays connected in the terminal", async (t) => {
	const { services, client, server, token, start } = await setUp(t);
	services.breakDown();
	const { program, exited } = start(
		process.execPath,
		[entry, "--server", server.url, "--background"],
		{ env: { PUPA_MACHINE_TOKEN: token } },
	);
	await until(isOnline(client), "the machine is online");
	program.kill("SIGTERM");
	const { code, output } = await exited;
	assert.equal(code, 0);
	assert.match(output, /^This computer cannot keep a program running/);
});

test("a Mac nobody is logged in to installs nothing and stays connected in the terminal", {
	skip: process.platform !== "darwin",
}, async (t) => {
	const { services, client, server, token, resident, start } = await setUp(t);
	services.logOut();
	const { program, exited } = start(
		process.execPath,
		[entry, "--server", server.url, "--background"],
		{ env: { PUPA_MACHINE_TOKEN: token } },
	);
	await until(isOnline(client), "the machine is online");
	assert.equal(existsSync(resident), false);
	program.kill("SIGTERM");
	const { code, output } = await exited;
	assert.equal(code, 0);
	assert.match(output, /^This computer cannot keep a program running/);
});

test("a token the server rejects installs nothing", async (t) => {
	const { client, machine, token, connect, resident } = await setUp(t);
	await client.delete(paths.machine(machine.id));
	const run = await connect([], token);
	assert.equal(run.code, 1);
	assert.match(run.output, /rejected this machine token/);
	assert.equal(existsSync(resident), false);
});

test("a server that cannot be reached installs nothing and keeps the saved token", async (t) => {
	let reachable = true;
	const { services, token, connect, tokens } = await setUp(t, (request) =>
		!reachable && new URL(request.url).pathname === machinePaths.self
			? new Response(null, { status: 503 })
			: undefined,
	);
	assert.equal((await connect([], token)).code, 0);
	const before = services.running();
	reachable = false;
	const run = await connect();
	assert.equal(run.code, 1);
	assert.match(run.output, /Could not ask .* the server answered 503/);
	assert.deepEqual(services.running(), before);
	assert.equal(readdirSync(tokens).length, 1);
});

test("the connect command reuses the program the desktop app installed", async (t) => {
	const {
		services,
		client,
		server,
		token,
		connect,
		record: path,
	} = await setUp(t);
	recordAppInstallation(path, server.url);

	const run = await connect([], token);
	assert.equal(run.code, 0, run.output);
	assert.equal(services.running().length, 1);
	assert.equal((await machinesOf(client)).length, 1);
	assert.deepEqual(
		JSON.parse(readFileSync(path, "utf8")).launcher,
		appLauncher,
	);
});

test("the app's service adds the allowances of the login shell and hides from it that Electron runs as Node.js", async (t) => {
	const { home, server, startService, record: path } = await setUp(t);
	recordAppInstallation(path, server.url);
	const shell = join(home, "shell");
	writeFileSync(
		shell,
		`#!/bin/sh
export PUPA_AGENT_ALLOW_READ=/opt/a,/opt/b PUPA_MACHINE_DIR=/nowhere
echo "${"$"}{ELECTRON_RUN_AS_NODE-unset}" >"$HOME/as-node"
exec /bin/sh -c "$2"
`,
		{ mode: 0o755 },
	);
	const { code, output } = await startService(["--dry-run"], {
		SHELL: shell,
		ELECTRON_RUN_AS_NODE: "1",
	}).exited;
	assert.equal(code, 0, output);
	assert.deepEqual(JSON.parse(output).allowRead, [
		"/opt/recorded",
		"/opt/a",
		"/opt/b",
	]);
	assert.equal(readFileSync(join(home, "as-node"), "utf8"), "unset\n");
});

test("a SIGHUP while the service still reads the login shell does not end it", async (t) => {
	const {
		home,
		server,
		client,
		startService,
		saveToken,
		record: path,
	} = await setUp(t);
	recordAppInstallation(path, server.url);
	saveToken();
	const shell = join(home, "shell");
	writeFileSync(
		shell,
		`#!/bin/sh
touch "$HOME/shell-started"
while [ -e "$HOME" ] && [ ! -e "$HOME/shell-may-end" ]; do sleep 0.05; done
exec /bin/sh -c "$2"
`,
		{ mode: 0o755 },
	);
	const { program } = startService([], { SHELL: shell });
	await until(() => existsSync(join(home, "shell-started")), "the shell runs");
	program.kill("SIGHUP");
	writeFileSync(join(home, "shell-may-end"), "");
	await until(
		async () =>
			(await machinesOf(client))[0]?.programs.codex.state === "not-ready",
		"the machine reports its programs",
	);
});

test("while macOS asks for the folder the service stays offline, says so and can be stopped, and it connects after the answer", async (t) => {
	const {
		home,
		server,
		client,
		startService,
		saveToken,
		record: path,
	} = await setUp(t);
	const desk = join(home, "desk");
	mkdirSync(desk);
	recordAppInstallation(path, server.url, desk);
	saveToken();
	// Stands in for the dialog, which holds the read back until it is answered.
	const dialog = join(home, "dialog.mjs");
	writeFileSync(
		dialog,
		`import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
const { readdir } = fs;
fs.readdir = async (path, ...rest) => {
	while (path === ${JSON.stringify(desk)} && !existsSync(${JSON.stringify(join(home, "allowed"))})) await sleep(20);
	return readdir(path, ...rest);
};
syncBuiltinESMExports();
`,
	);
	const env = { NODE_OPTIONS: `--import=${dialog}` };

	const stopped = startService([], env);
	await until(
		() => stopped.output().includes("machine.waiting_for_folder"),
		"the service says that it waits",
	);
	assert.ok(stopped.output().includes(desk));
	assert.equal(await isOnline(client)(), false);
	stopped.program.kill("SIGTERM");
	await stopped.exited;
	assert.equal(stopped.program.signalCode, "SIGTERM");

	const allowed = startService([], env);
	writeFileSync(join(home, "allowed"), "");
	await until(isOnline(client), "the machine is online");
	assert.doesNotMatch(allowed.output(), /machine\.waiting_for_folder/);
});

test("a workspaces folder that may not be read is logged, and the service still connects", async (t) => {
	const {
		home,
		server,
		client,
		startService,
		saveToken,
		record: path,
	} = await setUp(t);
	const desk = join(home, "desk");
	mkdirSync(desk);
	recordAppInstallation(path, server.url, desk);
	saveToken();
	chmodSync(desk, 0o000);
	try {
		const { output } = startService();
		await until(isOnline(client), "the machine is online");
		assert.match(output(), /machine\.folder_refused/);
		assert.match(output(), /Files and Folders/);
		assert.ok(output().includes(desk));
	} finally {
		chmodSync(desk, 0o755);
	}
});

test("the service exits for good when its machine is revoked, and forgets the token", async (t) => {
	const { client, machine, token, connect, startService, services, tokens } =
		await setUp(t);
	assert.equal((await connect([], token)).code, 0);
	await services.stop();
	const { exited } = startService();
	await until(isOnline(client), "the machine is online");
	await client.delete(paths.machine(machine.id));
	assert.equal((await exited).code, 0);
	assert.deepEqual(readdirSync(tokens), []);

	assert.equal((await startService().exited).code, 0);
});

test("an outdated service asks for a restart only when the restart brings a new program", async (t) => {
	let outdated = false;
	const {
		services,
		server,
		token,
		connect,
		startService,
		record: path,
	} = await setUp(t, (request) =>
		outdated && new URL(request.url).pathname.startsWith("/api/machine/")
			? Response.json(
					{ error: { code: "client_outdated", message: "Update Pupa." } },
					{ status: 426 },
				)
			: undefined,
	);
	assert.equal((await connect([], token)).code, 0);
	await services.stop();
	outdated = true;
	assert.equal((await startService().exited).code, 1);

	recordAppInstallation(path, server.url);
	assert.equal((await startService().exited).code, 0);
});

test("a computer that stops the program at logout names the command that prevents it", {
	skip: process.platform === "darwin",
}, async (t) => {
	const { services, token, connect } = await setUp(t);
	services.denyLinger();
	const run = await connect([], token);
	assert.equal(run.code, 0, run.output);
	assert.match(run.output, /It stops when you log out/);
	assert.ok(
		run.output.endsWith(`sudo loginctl enable-linger ${userInfo().username}\n`),
	);
});
