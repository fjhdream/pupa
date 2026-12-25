import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { Http2Bindings, HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import {
	type MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { MachineList, paths } from "../../packages/contract/src/web-api.ts";
import type { Logger } from "../runtime/log.ts";
import type { AgentRunner, Runners } from "../runtime/runner.ts";
import { createFakeSandboxDriver } from "../server/modules/sandboxes/index.ts";
import {
	addAgent,
	type Client,
	createDelivery,
	createMachine,
	eventually,
	json,
	listen,
	quietLog,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../server/testing.ts";
import { runMachine } from "./run-machine.ts";

export const refuseOnServer: AgentRunner = async () => {
	throw new Error("This agent must not run on the server.");
};

export const machinesOf = async (client: Client) =>
	MachineList.parse(await json(await client.get(paths.machines))).machines;

export const readHeartbeat = async (request: Request) => {
	if (new URL(request.url).pathname !== machinePaths.heartbeat) {
		return undefined;
	}
	return (await request
		.clone()
		.json()
		.catch(() => undefined)) as
		| {
				register?: boolean;
				runs?: { runId: string; phase: "alive" | "exited" }[];
		  }
		| undefined;
};

export const setUp = async (
	t: { after(fn: () => Promise<void>): void },
	intercept?: (
		request: Request,
		app: Hono,
		env: HttpBindings | Http2Bindings,
	) => Response | undefined | Promise<Response | undefined>,
	limits?: { disconnectGraceMs?: number },
) => {
	const pupa = await startPupa({
		runner: refuseOnServer,
		// A short grace also shortens the session's lease, and a busy computer
		// then loses its session in the middle of a test.
		limits: { disconnectGraceMs: 30_000, ...limits },
	});
	const server = await listen(pupa.app, (request, env) =>
		intercept?.(request, pupa.app, env),
	);
	const stops: Array<() => Promise<void>> = [];
	t.after(async () => {
		const stopping = Promise.all(stops.map((stop) => stop()));
		server.close();
		await stopping;
		await pupa.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "Ana's laptop");
	const workspacesRoot = tempDir();
	const connect = (
		runner: AgentRunner,
		{
			token = created.token,
			log = quietLog,
			runners,
			probe = async () => readyReport(),
			graceMs,
			idleExitMs,
			untilRecheck,
		}: {
			token?: MachineToken;
			log?: Logger;
			runners?: Runners;
			probe?: (signal: AbortSignal) => Promise<ReturnType<typeof readyReport>>;
			graceMs?: number;
			idleExitMs?: number;
			untilRecheck?: () => Promise<void>;
		} = {},
	) => {
		const stopping = new AbortController();
		const running = runMachine({
			serverUrl: server.url,
			token,
			workspacesRoot,
			runners: runners ?? { "claude-code": runner },
			log,
			signal: stopping.signal,
			retryDelaysMs: [5, 5],
			probe,
			graceMs,
			idleExitMs,
			untilRecheck,
			childrenDir: workspacesRoot,
		});
		running.catch(() => {});
		const stop = async () => {
			stopping.abort();
			await running.catch(() => {});
		};
		stops.push(stop);
		return { running, stop };
	};
	const online = (expected: boolean, client = ana.client) =>
		eventually(
			async () => {
				const machine = (await machinesOf(client)).find(
					(candidate) => candidate.id === created.machine.id,
				);
				if (machine === undefined || machine.online !== expected) return false;
				return !expected || machine.programs["claude-code"].state === "ready";
			},
			`the machine is ${expected ? "online and ready" : "offline"}`,
		);
	const machineAgent = () =>
		addAgent(ana.client, delivery.id, "claude", {
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		});
	return {
		pupa,
		ana,
		delivery,
		machine: created.machine,
		token: created.token,
		workspacesRoot,
		connect,
		online,
		machineAgent,
		server,
		dropConnections: server.dropConnections,
	};
};

export function sandboxPlatform({
	url,
	runner,
	idleExitMs,
	probe = async () => readyReport(),
}: {
	url: () => string;
	runner: AgentRunner;
	idleExitMs: number;
	probe?: () => Promise<ReturnType<typeof readyReport>>;
}) {
	const programs = new Set<Promise<unknown>>();
	const workspacesRoot = tempDir();
	let stopped = false;
	const driver = createFakeSandboxDriver({
		startMachine: async ({ token, signal }) => {
			if (stopped) return;
			const running = runMachine({
				serverUrl: url(),
				token,
				workspacesRoot,
				runners: { "claude-code": runner },
				log: quietLog,
				signal,
				retryDelaysMs: [5, 5],
				probe,
				idleExitMs,
				childrenDir: workspacesRoot,
			});
			programs.add(running);
			try {
				await running;
			} finally {
				programs.delete(running);
			}
		},
	});
	return {
		driver,
		stop: async () => {
			stopped = true;
			for (const ref of driver.sandboxes.keys()) {
				driver.vanish(ref);
			}
			await Promise.allSettled([...programs]);
		},
	};
}

export const waitingRunner = () => {
	let aborted = () => {};
	const sawAbort = new Promise<void>((resolve) => {
		aborted = resolve;
	});
	const runner: AgentRunner = ({ signal }, emit) =>
		new Promise((_resolve, reject) => {
			emit({ kind: "note", text: "Working on the machine." });
			signal.addEventListener(
				"abort",
				() => {
					aborted();
					reject(signal.reason);
				},
				{ once: true },
			);
		});
	return { runner, sawAbort };
};

export const waitUntil = async (
	check: () => boolean,
	what: string,
	ms: number,
) => {
	const deadline = Date.now() + ms;
	while (!check()) {
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

export function unusedPort() {
	return new Promise<number>((resolve) => {
		const probe = createServer().listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				resolve(typeof address === "object" && address ? address.port : 0),
			);
		});
	});
}
