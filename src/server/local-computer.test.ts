import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { MachineList, paths, SignedIn, type User } from "../shared/api.ts";
import { UserId } from "../shared/ids.ts";
import { readyReport } from "../shared/programs.ts";
import {
	createLocalComputer,
	type LocalComputerConfig,
} from "./local-computer.ts";
import { createLogger } from "./log.ts";
import { createScriptedRunner } from "./runners/scripted.ts";
import { startServer } from "./start.ts";
import type { Store } from "./store.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { eventually, password } from "./testing.ts";

const tempDirs: string[] = [];
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-local-computer-"));
	tempDirs.push(dir);
	return dir;
};
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const LogEntry = z.looseObject({ event: z.string() });

const computer = (
	root: string,
	probe: LocalComputerConfig["probe"],
): LocalComputerConfig => ({
	bindingDir: join(root, "desktop-machines"),
	workspaceDir: join(root, "Pupa"),
	machineName: "这台电脑",
	runners: { "claude-code": createScriptedRunner() },
	probe,
});

const start = async (
	root: string,
	databaseUrl: string,
	lines: string[],
	localComputer?: LocalComputerConfig,
) =>
	startServer({
		dataDir: join(root, "data"),
		databaseUrl,
		port: 0,
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => {
			lines.push(line);
			LogEntry.parse(JSON.parse(line));
		}),
		...(localComputer === undefined ? {} : { localComputer }),
	});

const client = (url: string) => {
	let cookie: string | undefined;
	const bodies: string[] = [];
	const send = async (path: string, init: RequestInit = {}) => {
		const headers = new Headers(init.headers);
		if (cookie !== undefined) headers.set("cookie", cookie);
		if (init.method !== undefined && init.method !== "GET") {
			headers.set("content-type", "application/json");
		}
		const response = await fetch(new URL(path, url), { ...init, headers });
		const next = response.headers.get("set-cookie")?.split(";")[0];
		if (next?.startsWith("pupa_session=")) cookie = next;
		const text = await response.clone().text();
		bodies.push(text);
		return response;
	};
	return { send, bodies, cookie: () => cookie };
};

const signUp = async (api: ReturnType<typeof client>) => {
	const response = await api.send(paths.setup, {
		method: "POST",
		body: JSON.stringify({
			email: "ana@example.com",
			displayName: "Ana Lima",
			password,
		}),
	});
	assert.equal(response.status, 201);
	return SignedIn.parse(await response.json()).user;
};

const signIn = async (api: ReturnType<typeof client>) => {
	const response = await api.send(paths.login, {
		method: "POST",
		body: JSON.stringify({ email: "ana@example.com", password }),
	});
	assert.equal(response.status, 200);
};

const machinesOf = async (api: ReturnType<typeof client>) => {
	const response = await api.send(paths.machines);
	assert.equal(response.status, 200);
	return MachineList.parse(await response.json()).machines;
};

const readyMachine = async (api: ReturnType<typeof client>) => {
	let found: Awaited<ReturnType<typeof machinesOf>>[number] | undefined;
	await eventually(async () => {
		const machines = await machinesOf(api);
		found = machines.find((machine) => machine.online);
		return (
			found?.programs["claude-code"].state === "ready" &&
			found.programs.codex.state === "ready" &&
			found.programs.cursor.state === "ready"
		);
	}, "the desktop machine is online and its programs are ready");
	if (found === undefined) throw new Error("missing machine");
	return found;
};

test("opening a signed-in desktop connects this computer once and hides the token", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const databaseUrl = await createTestDatabase();
	const server = await start(
		root,
		databaseUrl,
		lines,
		computer(root, async () => readyReport()),
	);
	t.after(() => server.close());
	const api = client(server.url);
	const user = await signUp(api);

	const machine = await readyMachine(api);
	assert.equal(machine.name, "这台电脑");
	assert.equal(statSync(join(root, "Pupa")).isDirectory(), true);
	assert.equal(
		statSync(join(root, "desktop-machines", `${user.id}.json`)).mode & 0o777,
		0o600,
	);

	await api.send(paths.session);
	const again = await machinesOf(api);
	assert.deepEqual(
		again.map((item) => item.id),
		[machine.id],
	);
	assert.equal(
		`${lines.join("\n")}\n${api.bodies.join("\n")}`.includes("pmt_"),
		false,
	);

	const other = client(server.url);
	await signIn(other);
	assert.equal((await readyMachine(other)).id, machine.id);
	const loggedOut = await api.send(paths.logout, {
		method: "POST",
		body: "{}",
	});
	assert.equal(loggedOut.status, 204);
	await eventually(async () => {
		const machines = await machinesOf(other);
		return machines.length === 1 && machines[0]?.online === false;
	}, "logout takes this computer offline");

	await other.send(paths.session);
	assert.equal((await readyMachine(other)).id, machine.id);
});

test("revoking the desktop machine stays revoked across a restart", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const databaseUrl = await createTestDatabase();
	const config = computer(root, async () => readyReport());
	const server = await start(root, databaseUrl, lines, config);
	const api = client(server.url);
	await signUp(api);
	const machine = await readyMachine(api);

	const revoked = await api.send(paths.machine(machine.id), {
		method: "DELETE",
	});
	assert.equal(revoked.status, 204);
	await api.send(paths.session);
	await sleep(1500);
	assert.deepEqual(await machinesOf(api), []);

	await server.close();
	const restarted = await start(root, databaseUrl, lines, config);
	t.after(() => restarted.close());
	const again = client(restarted.url);
	await signIn(again);
	await again.send(paths.session);
	await sleep(1500);
	assert.deepEqual(await machinesOf(again), []);
	assert.equal(lines.join("\n").includes("pmt_"), false);
});

test("a sign-in that was waiting does not connect after sign-out", async () => {
	const root = tempDir();
	const gates: Array<() => void> = [];
	let inserts = 0;
	const store = {
		insertMachine: async () => {
			inserts += 1;
			await new Promise<void>((resolve) => gates.push(resolve));
		},
	} as unknown as Store;
	const hits: string[] = [];
	const http = createServer((request, response) => {
		hits.push(request.url ?? "");
		response.writeHead(401);
		response.end();
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const address = http.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	const link = createLocalComputer({
		...computer(root, async () => readyReport()),
		store,
		log: createLogger(() => {}),
	});
	link.bind(`http://127.0.0.1:${port}`);
	const user = {
		id: UserId.parse("usr_abcdefghijklmnop"),
		email: "ana@example.com",
		displayName: "Ana Lima",
		isAdmin: true,
	} as User;
	try {
		link.signedIn(user);
		await eventually(
			() => inserts === 1,
			"the first sign-in creates a machine",
		);
		link.signedIn(user);
		link.signedOut();
		gates.shift()?.();
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		await sleep(200);
		assert.equal(inserts, 1);
		assert.deepEqual(hits, []);
	} finally {
		for (const open of gates) open();
		await link.stop();
		await new Promise((resolve) => http.close(() => resolve(undefined)));
	}
});

test("a server that is not the desktop app does not connect a machine on sign-in", async (t) => {
	const root = tempDir();
	const server = await start(root, await createTestDatabase(), []);
	t.after(() => server.close());
	const api = client(server.url);
	await signUp(api);
	await api.send(paths.session);
	await sleep(200);
	assert.deepEqual(await machinesOf(api), []);
});
