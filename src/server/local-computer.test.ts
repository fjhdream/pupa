import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	DesktopReconnect,
	MachineList,
	paths,
	User,
} from "../../packages/contract/src/web-api.ts";
import { linkLocalMachine } from "../machine/link.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import { newToken } from "./auth.ts";
import {
	createLocalComputer,
	type LocalComputerConfig,
} from "./local-computer.ts";
import { entryUrl } from "./routes/session.ts";
import { startServer } from "./start.ts";
import { createTestDatabase } from "./test-postgres.ts";
import {
	type Client,
	clientAt,
	eventually,
	json,
	sessionCookieOf,
	tempDir,
} from "./testing.ts";

const LogEntry = z.looseObject({ event: z.string() });

const computer = (root: string): LocalComputerConfig => ({
	bindingDir: join(root, "machine"),
	workspaceDir: join(root, "Pupa"),
	machineName: "这台电脑",
	connect: linkLocalMachine({
		runners: { "claude-code": createScriptedRunner() },
		probe: async () => readyReport(),
	}),
});

const startLocalServer = async (
	root: string,
	databaseUrl: string,
	lines: string[],
) => {
	const entryKey = newToken.entry();
	const server = await startServer({
		dataDir: join(root, "data"),
		databaseUrl,
		port: 0,
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => {
			lines.push(line);
			LogEntry.parse(JSON.parse(line));
		}),
		mode: {
			kind: "local",
			person: { displayName: "Ana Lima" },
			entryKey,
			computer: computer(root),
		},
	});
	const enter = async (): Promise<Client> => {
		const response = await fetch(entryUrl(server.url, entryKey), {
			redirect: "manual",
		});
		assert.equal(response.status, 302);
		return clientAt(server.url, sessionCookieOf(response));
	};
	return { ...server, enter };
};

const machinesOf = async (api: Client) => {
	const response = await api.get(paths.machines);
	assert.equal(response.status, 200);
	return MachineList.parse(await json(response)).machines;
};

const readyMachine = async (api: Client) => {
	let found: Awaited<ReturnType<typeof machinesOf>>[number] | undefined;
	await eventually(async () => {
		found = (await machinesOf(api)).find((machine) => machine.online);
		return (
			found?.programs["claude-code"].state === "ready" &&
			found.programs.codex.state === "ready" &&
			found.programs.cursor.state === "ready"
		);
	}, "this computer is online and its programs are ready");
	if (found === undefined) throw new Error("missing machine");
	return found;
};

const personOf = async (api: Client) =>
	z.object({ user: User }).parse(await json(await api.get(paths.session))).user;

const reconnectNeeded = async (api: Client) => {
	const response = await api.get(paths.desktopReconnect);
	assert.equal(response.status, 200);
	return DesktopReconnect.parse(await json(response)).needed;
};

const reconnect = (api: Client) => api.post(paths.desktopReconnect);

const bodiesOf = async (responses: readonly Response[]) =>
	(
		await Promise.all(responses.map((response) => response.clone().text()))
	).join("\n");

const staysEmpty = async (api: Client) => {
	const until = Date.now() + 1_000;
	while (Date.now() < until) {
		assert.deepEqual(await machinesOf(api), []);
		await sleep(50);
	}
};

test("this computer connects when the local server starts, before anyone signs in, and again after a restart", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const databaseUrl = await createTestDatabase();
	const server = await startLocalServer(root, databaseUrl, lines);
	t.after(() => server.close());

	await eventually(
		() => lines.some((line) => line.includes('"machine.programs"')),
		"this computer reports its programs with no one signed in",
	);
	const api = await server.enter();
	const machine = await readyMachine(api);
	assert.equal(machine.name, "这台电脑");
	assert.equal(statSync(join(root, "Pupa")).isDirectory(), true);
	assert.equal(statSync(join(root, "machine")).mode & 0o777, 0o700);
	const person = await personOf(api);
	assert.equal(
		statSync(join(root, "machine", `${person.id}.json`)).mode & 0o777,
		0o600,
	);

	await server.close();
	const restarted = await startLocalServer(root, databaseUrl, lines);
	t.after(() => restarted.close());
	const again = await restarted.enter();
	const reused = await readyMachine(again);
	assert.equal(reused.id, machine.id);
	assert.deepEqual(
		(await machinesOf(again)).map((item) => item.id),
		[machine.id],
	);
	assert.equal(lines.join("\n").includes("pmt_"), false);
});

test("revoking this computer offers the reconnect button, which adds a new machine", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const server = await startLocalServer(
		root,
		await createTestDatabase(),
		lines,
	);
	t.after(() => server.close());
	const api = await server.enter();
	const first = await readyMachine(api);
	assert.equal(await reconnectNeeded(api), false);
	const early = await reconnect(api);
	assert.equal(early.status, 404);

	const revoked = await api.delete(paths.machine(first.id));
	assert.equal(revoked.status, 204);
	await eventually(
		() => reconnectNeeded(api),
		"the revoked machine asks for the reconnect button",
	);
	assert.deepEqual(await machinesOf(api), []);

	const replies = [await reconnect(api)];
	assert.equal(replies[0]?.status, 204);
	const next = await readyMachine(api);
	assert.notEqual(next.id, first.id);
	assert.equal(await reconnectNeeded(api), false);
	replies.push(await reconnect(api));
	assert.equal(replies[1]?.status, 404);
	assert.deepEqual(
		(await machinesOf(api)).map((machine) => machine.id),
		[next.id],
	);
	assert.equal(
		`${lines.join("\n")}\n${await bodiesOf(replies)}`.includes("pmt_"),
		false,
	);
});

test("a revoked computer stays revoked across a restart until the person reconnects it", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const databaseUrl = await createTestDatabase();
	const server = await startLocalServer(root, databaseUrl, lines);
	t.after(() => server.close());
	const api = await server.enter();
	const machine = await readyMachine(api);
	assert.equal((await api.delete(paths.machine(machine.id))).status, 204);
	await eventually(() => reconnectNeeded(api), "the machine is revoked");

	await server.close();
	const restarted = await startLocalServer(root, databaseUrl, lines);
	t.after(() => restarted.close());
	const again = await restarted.enter();
	assert.equal(await reconnectNeeded(again), true);
	await staysEmpty(again);
	assert.equal((await reconnect(again)).status, 204);
	assert.notEqual((await readyMachine(again)).id, machine.id);
});

test("an unreadable credential does not add another machine", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const databaseUrl = await createTestDatabase();
	const server = await startLocalServer(root, databaseUrl, lines);
	t.after(() => server.close());
	const api = await server.enter();
	const machine = await readyMachine(api);
	const person = await personOf(api);
	await server.close();
	writeFileSync(join(root, "machine", `${person.id}.json`), "{", {
		mode: 0o600,
	});

	const restarted = await startLocalServer(root, databaseUrl, lines);
	t.after(() => restarted.close());
	const again = await restarted.enter();
	const until = Date.now() + 1_000;
	while (Date.now() < until) {
		assert.deepEqual(
			(await machinesOf(again)).map(({ id, online }) => ({ id, online })),
			[{ id: machine.id, online: false }],
		);
		await sleep(50);
	}
	assert.ok(lines.some((line) => line.includes("local.credential_unreadable")));
	assert.equal(lines.join("\n").includes("pmt_"), false);
});

test("stopping while a reconnect is adding the machine does not connect it", async () => {
	const root = tempDir();
	const config = computer(root);
	const owner = User.parse({
		id: "usr_abcdefghijklmnop",
		email: "local@pupa.localhost",
		displayName: "Ana Lima",
		isAdmin: true,
	});
	mkdirSync(config.bindingDir, { recursive: true });
	writeFileSync(
		join(config.bindingDir, `${owner.id}.json`),
		`${JSON.stringify({
			userId: owner.id,
			machineId: "mch_abcdefghijklmnop",
			token: `pmt_${"a".repeat(43)}`,
			revoked: true,
		})}\n`,
		{ mode: 0o600 },
	);
	const gates: Array<() => void> = [];
	let inserts = 0;
	const store = {
		insertMachine: async () => {
			inserts += 1;
			await new Promise<void>((resolve) => gates.push(resolve));
		},
		revokeMachine: async () => true,
	};
	const hits: string[] = [];
	const http = createServer((request, response) => {
		hits.push(request.url ?? "");
		response.writeHead(200, { "content-type": "text/event-stream" });
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const address = http.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	const link = createLocalComputer({
		...config,
		store,
		log: createLogger(() => {}),
		owner,
	});
	link.bind(`http://127.0.0.1:${port}`);
	try {
		await eventually(() => link.reconnectNeeded(), "the credential is revoked");
		assert.equal(link.reconnect(), true);
		assert.equal(link.reconnect(), false);
		await eventually(() => inserts === 1, "reconnect adds a machine");
		const stopping = link.stop();
		gates.shift()?.();
		await Promise.race([
			stopping,
			sleep(2_000).then(() => {
				throw new Error("stop hung after reconnect");
			}),
		]);
		await sleep(200);
		assert.deepEqual(hits, []);
	} finally {
		for (const open of gates) open();
		await link.stop();
		http.closeAllConnections?.();
		await new Promise((resolve) => http.close(() => resolve(undefined)));
	}
});
