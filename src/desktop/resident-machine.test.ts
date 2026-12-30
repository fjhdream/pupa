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
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	type MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { MachineList, paths } from "../../packages/contract/src/web-api.ts";
import {
	createFakeServiceManager,
	signedInClaude,
} from "../machine/fake-service-manager.ts";
import { linkLocalMachine } from "../machine/link.ts";
import {
	type AppLauncher,
	readInstallation,
	writeInstallation,
} from "../machine/resident.ts";
import { savedTokenFor } from "../machine/saved-token.ts";
import { launchd } from "../machine/service-managers.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	createMachine,
	json,
	listen,
	setUpAdmin,
	startPupa,
} from "../server/testing.ts";
import { followRemoteSignIn } from "./follow-sign-in.ts";
import { spawnDetachedSwapper } from "./install-update.ts";
import { connectRemoteMachine } from "./remote-machine.ts";
import {
	leaveServer,
	linkResidentMachine,
	updateResidents,
} from "./resident-machine.ts";

const onMac = { skip: process.platform !== "darwin" };
const entry = fileURLToPath(new URL("../machine/main.ts", import.meta.url));
const launcher: AppLauncher = {
	kind: "app",
	executable: process.execPath,
	entry,
	version: "1.0.0",
};

async function setUp(
	t: TestContext,
	intercept?: (request: Request) => Response | undefined,
) {
	const home = mkdtempSync(join(realpathSync(tmpdir()), "pupa-resident-"));
	const services = createFakeServiceManager(home);
	const { HOME, PATH } = process.env;
	process.env.HOME = home;
	process.env.PATH = [
		services.bin,
		dirname(process.execPath),
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
	].join(delimiter);
	const pupa = await startPupa({});
	const server = await listen(pupa.app, intercept);
	const { client } = await setUpAdmin(pupa.app);
	const log = createLogger(() => {});
	const opened = new Set<{ stop(): Promise<void> }>();
	t.after(async () => {
		for (const app of opened) {
			await app.stop();
		}
		await services.stop();
		assert.equal(services.unexpected(), "");
		process.env.HOME = HOME;
		process.env.PATH = PATH;
		server.close();
		await pupa.close();
		rmSync(home, { recursive: true, force: true });
	});

	return {
		home,
		services,
		client,
		serverUrl: server.url,
		launchAgents: join(home, "Library", "LaunchAgents"),
		async machines() {
			return MachineList.parse(await json(await client.get(paths.machines)))
				.machines;
		},
		/** The part of the desktop app that connects this computer. */
		openApp(resident: AppLauncher | "none" = launcher) {
			let cookie: string | undefined = client.cookie;
			let poll: (() => void) | undefined;
			const app = followRemoteSignIn({
				readCookie: async () => cookie,
				watch(refresh) {
					poll = refresh;
					const timer = setInterval(refresh, 50);
					return () => clearInterval(timer);
				},
				log,
				leave: () => leaveServer(server.url, log),
				start: (signedIn, signal, confirmRevoked) =>
					connectRemoteMachine({
						serverUrl: server.url,
						cookie: signedIn,
						machineName: "Desk",
						workspacesRoot: join(home, "Documents", "workspaces"),
						bindingDir: join(home, "profile"),
						log,
						signal,
						confirmRevoked,
						connect: linkResidentMachine(
							resident === "none" ? undefined : resident,
							linkLocalMachine({
								runners: { "claude-code": createScriptedRunner() },
								probe: async () => readyReport(),
							}),
						),
					}),
			});
			opened.add(app);
			return {
				...app,
				quit: () => app.stop(),
				signOut() {
					cookie = undefined;
					poll?.();
				},
			};
		},
		/** Runs the machine program the way /connect.sh does. */
		async connectFromTerminal(token: MachineToken) {
			const program = spawn(
				process.execPath,
				[entry, "--server", server.url, "--background"],
				{
					env: { ...process.env, PUPA_MACHINE_TOKEN: token },
					stdio: "ignore",
				},
			);
			const [code] = await once(program, "exit");
			assert.equal(code, 0);
		},
	};
}

async function until(check: () => boolean | Promise<boolean>, what: string) {
	const deadline = Date.now() + 20_000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await sleep(20);
	}
}

type Setup = Awaited<ReturnType<typeof setUp>>;

async function untilClaudeIsUsable({ machines }: Setup) {
	await until(
		async () =>
			(await machines()).some(
				({ programs }) => programs["claude-code"].state === "ready",
			),
		"the background program noticed Claude Code",
	);
}

async function untilOnline({ machines, services }: Setup, not?: number) {
	await until(async () => {
		const [program] = services.running();
		return (
			program !== undefined &&
			program !== not &&
			(await machines()).some(({ online }) => online)
		);
	}, "the background program is online");
	return services.running()[0];
}

test(
	"quitting the app keeps this computer connected, and opening it again adds no machine and notices a new CLI",
	onMac,
	async (t) => {
		const setup = await setUp(t);
		const first = setup.openApp();
		const program = await untilOnline(setup);
		await first.quit();
		assert.deepEqual(setup.services.running(), [program]);

		setup.services.installCli("claude", signedInClaude);
		const second = setup.openApp();
		await untilClaudeIsUsable(setup);
		await second.quit();
		const machines = await setup.machines();
		assert.deepEqual(
			machines.map(({ name }) => name),
			["Desk"],
		);
		assert.deepEqual(setup.services.running(), [program]);
	},
);

test(
	"signing out takes this computer off the service, also when the app quits right after",
	onMac,
	async (t) => {
		const setup = await setUp(t);
		const app = setup.openApp();
		await untilOnline(setup);
		app.signOut();
		await sleep(0);
		await app.quit();
		assert.deepEqual(setup.services.running(), []);
		assert.deepEqual(readdirSync(setup.launchAgents), []);
		assert.equal(readInstallation(setup.serverUrl), undefined);
		assert.equal(savedTokenFor(setup.serverUrl).read(), undefined);
	},
);

test(
	"the app uses the machine a terminal connected, has it notice a new CLI, and leaves it there",
	onMac,
	async (t) => {
		const setup = await setUp(t);
		const { token } = await createMachine(setup.client, "Terminal");
		await setup.connectFromTerminal(token);
		const running = setup.services.running();

		setup.services.installCli("claude", signedInClaude);
		const app = setup.openApp();
		await untilClaudeIsUsable(setup);
		app.signOut();
		await sleep(0);
		await app.quit();
		assert.deepEqual(setup.services.running(), running);
		assert.deepEqual(
			(await setup.machines()).map(({ name, online }) => ({ name, online })),
			[{ name: "Terminal", online: true }],
		);
	},
);

test(
	"a saved token is adopted once the service can say whose it is, and no machine is added before",
	onMac,
	async (t) => {
		let asked = 0;
		const setup = await setUp(t, (request) => {
			if (new URL(request.url).pathname !== machinePaths.self) return undefined;
			asked += 1;
			return asked === 1 ? new Response(null, { status: 503 }) : undefined;
		});
		const { token } = await createMachine(setup.client, "Earlier");
		savedTokenFor(setup.serverUrl).save(token);

		setup.openApp();
		await untilOnline(setup);
		assert.ok(asked >= 2);
		assert.deepEqual(
			(await setup.machines()).map(({ name }) => name),
			["Earlier"],
		);
	},
);

test(
	"a revoked machine is replaced only after the person asks for it",
	onMac,
	async (t) => {
		const setup = await setUp(t);
		const app = setup.openApp();
		await untilOnline(setup);
		const [machine] = await setup.machines();
		assert.ok(machine !== undefined);
		await setup.client.delete(paths.machine(machine.id));
		await until(() => app.reconnectNeeded(), "the app offers to reconnect");
		assert.deepEqual(await setup.machines(), []);
		assert.deepEqual(setup.services.running(), []);

		assert.equal(app.reconnect(), true);
		await untilOnline(setup);
		assert.equal((await setup.machines()).length, 1);
	},
);

test(
	"an updated app restarts the program and keeps its mounts",
	onMac,
	async (t) => {
		const setup = await setUp(t);
		const app = setup.openApp();
		const program = await untilOnline(setup);
		await app.quit();
		const installed = readInstallation(setup.serverUrl);
		assert.ok(installed !== undefined);
		const slides = join(setup.home, "slides");
		mkdirSync(slides);
		writeInstallation({
			...installed,
			options: { ...installed.options, mounts: [`slides:Slides=${slides}`] },
		});

		const updated = { ...launcher, version: "1.1.0" };
		setup.openApp(updated);
		await untilOnline(setup, program);
		assert.deepEqual((await setup.machines())[0]?.mounts, [
			{ name: "slides", label: "Slides" },
		]);
		assert.deepEqual(readInstallation(setup.serverUrl)?.launcher, updated);
	},
);

test(
	"where no background program can run, the app connects this computer itself",
	onMac,
	async (t) => {
		const setup = await setUp(t);
		setup.services.breakDown();
		setup.openApp();
		await until(
			async () => (await setup.machines()).some(({ online }) => online),
			"the machine is online",
		);
		assert.deepEqual(setup.services.running(), []);
		assert.equal(readInstallation(setup.serverUrl), undefined);
	},
);

test("an app that may not stay where it is connects this computer itself", async (t) => {
	const setup = await setUp(t);
	setup.openApp("none");
	await until(
		async () => (await setup.machines()).some(({ online }) => online),
		"the machine is online",
	);
	assert.deepEqual(setup.services.running(), []);
});

// Notes the version of its bundle when it starts and when it is stopped.
const versionedProgram = `#!/bin/sh
bundle=$(dirname "$0")/../..
trap 'cat "$bundle/version" >>"$HOME/stopped"; exit 0' TERM
cat "$bundle/version" >>"$HOME/started"
while :; do sleep 0.05; done
`;

function writeBundle(path: string, version: string) {
	const folder = join(path, "Contents", "MacOS");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(path, "version"), `${version}\n`);
	writeFileSync(join(folder, "Pupa"), versionedProgram, { mode: 0o755 });
	return join(folder, "Pupa");
}

test(
	"an update stops the program before it replaces the app and starts it after, also when replacing fails",
	onMac,
	async (t) => {
		const { home, services, serverUrl } = await setUp(t);
		const target = join(home, "Applications", "Pupa.app");
		const installation = {
			server: serverUrl,
			launcher: {
				kind: "app" as const,
				executable: writeBundle(target, "1"),
				entry: "main.js",
				version: "1",
			},
			options: { mounts: [], allowRead: [], allowDomains: [], allowEnv: [] },
		};
		writeInstallation(installation);
		await launchd.start(installation);

		function versions(name: "started" | "stopped"): string {
			const path = join(home, name);
			return existsSync(path) ? readFileSync(path, "utf8") : "";
		}
		async function update(version: string, { fails = false } = {}) {
			const staging = join(home, "Applications", `staging-${version}`);
			const staged = join(staging, "Pupa.app");
			writeBundle(staged, version);
			if (fails) chmodSync(staging, 0o555);
			const gone = spawn("/usr/bin/true");
			await once(gone, "exit");
			const swapper = spawnDetachedSwapper({
				parentPid: gone.pid,
				targetBundlePath: target,
				stagedBundlePath: staged,
				relaunch: false,
				programDefinitions: updateResidents(target, version),
			});
			const [code] = await once(swapper, "exit");
			if (fails) chmodSync(staging, 0o755);
			return code;
		}

		await until(() => versions("started") === "1\n", "the program started");
		assert.equal(await update("2"), 0);
		await until(() => versions("started") === "1\n2\n", "the new one started");
		assert.equal(versions("stopped"), "1\n");
		assert.deepEqual(readInstallation(serverUrl)?.launcher, {
			...installation.launcher,
			version: "2",
		});

		assert.equal(await update("3", { fails: true }), 1);
		await until(
			() => versions("started") === "1\n2\n2\n",
			"the program started again",
		);

		await launchd.stop(serverUrl);
		assert.equal(await update("4"), 0);
		assert.deepEqual(services.running(), []);
		assert.deepEqual(updateResidents(join(home, "Pupa.app"), "5"), []);
	},
);
