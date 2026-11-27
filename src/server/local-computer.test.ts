import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	DesktopReconnect,
	MachineList,
	paths,
	Session,
	SignedIn,
	User,
} from "../../packages/contract/src/web-api.ts";
import { linkLocalMachine } from "../machine/link.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	createLocalComputer,
	type LocalComputerConfig,
} from "./local-computer.ts";
import { startServer } from "./start.ts";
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
	probe: Parameters<typeof linkLocalMachine>[0]["probe"],
): LocalComputerConfig => ({
	bindingDir: join(root, "desktop-machines"),
	workspaceDir: join(root, "Pupa"),
	machineName: "这台电脑",
	connect: linkLocalMachine({
		runners: { "claude-code": createScriptedRunner() },
		probe,
	}),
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
	const afterLogin = await machinesOf(other);
	assert.deepEqual(
		afterLogin.map((item) => item.id),
		[machine.id],
	);
	assert.equal(afterLogin[0]?.online, true);
	const firstCookie = api.cookie();
	const loggedOut = await api.send(paths.logout, {
		method: "POST",
		body: "{}",
	});
	assert.equal(loggedOut.status, 204);
	await sleep(200);
	const staying = await machinesOf(other);
	assert.equal(staying[0]?.id, machine.id);
	assert.equal(staying[0]?.online, true);
	const stale = await fetch(new URL(paths.session, server.url), {
		headers: { cookie: firstCookie ?? "" },
	});
	assert.equal(Session.parse(await stale.json()).state, "anonymous");
	await sleep(200);
	assert.equal((await machinesOf(other))[0]?.online, true);

	const otherOut = await other.send(paths.logout, {
		method: "POST",
		body: "{}",
	});
	assert.equal(otherOut.status, 204);
	await eventually(
		() => lines.some((line) => line.includes("machine.disconnected")),
		"the active session's logout stops the computer",
	);

	await signIn(other);
	const restored = await readyMachine(other);
	assert.equal(restored.id, machine.id);
	assert.deepEqual(
		(await machinesOf(other)).map((item) => item.id),
		[machine.id],
	);
});

test("revoking the desktop machine stays revoked across a restart", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const databaseUrl = await createTestDatabase();
	const config = computer(root, async () => readyReport());
	const server = await start(root, databaseUrl, lines, config);
	t.after(() => server.close());
	const api = client(server.url);
	await signUp(api);
	const machine = await readyMachine(api);

	const revoked = await api.send(paths.machine(machine.id), {
		method: "DELETE",
	});
	assert.equal(revoked.status, 204);
	const loggedOut = await api.send(paths.logout, {
		method: "POST",
		body: "{}",
	});
	assert.equal(loggedOut.status, 204);
	await signIn(api);
	const emptyUntil = Date.now() + 2_000;
	while (Date.now() < emptyUntil) {
		assert.deepEqual(await machinesOf(api), []);
		await sleep(50);
	}

	await server.close();
	const restarted = await start(root, databaseUrl, lines, config);
	t.after(() => restarted.close());
	const again = client(restarted.url);
	await signIn(again);
	const stillEmpty = Date.now() + 2_000;
	while (Date.now() < stillEmpty) {
		assert.deepEqual(await machinesOf(again), []);
		await sleep(50);
	}
	assert.equal(
		`${lines.join("\n")}\n${api.bodies.join("\n")}\n${again.bodies.join("\n")}`.includes(
			"pmt_",
		),
		false,
	);
});

const stays = async (
	read: () => Promise<readonly { id: string; online: boolean }[]>,
	expected: readonly { id: string; online: boolean }[],
) => {
	const until = Date.now() + 1_000;
	while (Date.now() < until) {
		assert.deepEqual(
			(await read()).map((machine) => ({
				id: machine.id,
				online: machine.online,
			})),
			expected,
		);
		await sleep(50);
	}
};

test("an unreadable credential does not add another machine", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const databaseUrl = await createTestDatabase();
	const config = computer(root, async () => readyReport());
	const server = await start(root, databaseUrl, lines, config);
	t.after(() => server.close());
	const api = client(server.url);
	const user = await signUp(api);
	const machine = await readyMachine(api);
	writeFileSync(join(root, "desktop-machines", `${user.id}.json`), "{", {
		mode: 0o600,
	});

	await server.close();
	const restarted = await start(root, databaseUrl, lines, config);
	t.after(() => restarted.close());
	const again = client(restarted.url);
	await signIn(again);
	await stays(() => machinesOf(again), [{ id: machine.id, online: false }]);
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
		revokeMachine: async () => false,
	};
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
	const user = User.parse({
		id: "usr_abcdefghijklmnop",
		email: "ana@example.com",
		displayName: "Ana Lima",
		isAdmin: true,
	});
	try {
		link.signedIn(user, "session-a");
		await eventually(
			() => inserts === 1,
			"the first sign-in creates a machine",
		);
		link.signedIn(user, "session-a");
		link.signedOut({ session: "session-a" });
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

test("quitting during reconnect does not start the new loop", async () => {
	const root = tempDir();
	const bindingDir = join(root, "desktop-machines");
	mkdirSync(bindingDir, { recursive: true });
	const user = User.parse({
		id: "usr_abcdefghijklmnop",
		email: "ana@example.com",
		displayName: "Ana Lima",
		isAdmin: true,
	});
	writeFileSync(
		join(bindingDir, `${user.id}.json`),
		`${JSON.stringify({
			userId: user.id,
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
		...computer(root, async () => readyReport()),
		store,
		log: createLogger(() => {}),
	});
	link.bind(`http://127.0.0.1:${port}`);
	try {
		link.reconnect(user);
		await eventually(() => inserts === 1, "reconnect creates a machine");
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

test("a password reset during reconnect does not start the new loop", async () => {
	const root = tempDir();
	const bindingDir = join(root, "desktop-machines");
	mkdirSync(bindingDir, { recursive: true });
	const user = User.parse({
		id: "usr_abcdefghijklmnop",
		email: "ana@example.com",
		displayName: "Ana Lima",
		isAdmin: true,
	});
	writeFileSync(
		join(bindingDir, `${user.id}.json`),
		`${JSON.stringify({
			userId: user.id,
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
		...computer(root, async () => readyReport()),
		store,
		log: createLogger(() => {}),
	});
	link.bind(`http://127.0.0.1:${port}`);
	try {
		link.reconnect(user);
		await eventually(() => inserts === 1, "reconnect creates a machine");
		link.signedOut({ user: user.id });
		gates.shift()?.();
		await new Promise((resolve) => setImmediate(resolve));
		await sleep(200);
		assert.deepEqual(hits, []);
	} finally {
		for (const open of gates) open();
		await link.stop();
		http.closeAllConnections?.();
		await new Promise((resolve) => http.close(() => resolve(undefined)));
	}
});

const reconnectNeeded = async (api: ReturnType<typeof client>) => {
	const response = await api.send(paths.desktopReconnect);
	assert.equal(response.status, 200);
	return DesktopReconnect.parse(await response.json()).needed;
};

test("the reconnect button is the only way back after revoke", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const server = await start(
		root,
		await createTestDatabase(),
		lines,
		computer(root, async () => readyReport()),
	);
	t.after(() => server.close());
	const api = client(server.url);
	await signUp(api);
	const first = await readyMachine(api);
	assert.equal(await reconnectNeeded(api), false);
	const early = await api.send(paths.desktopReconnect, {
		method: "POST",
		body: "{}",
	});
	assert.equal(early.status, 404);
	assert.deepEqual(
		(await machinesOf(api)).map((machine) => machine.id),
		[first.id],
	);

	const revoked = await api.send(paths.machine(first.id), { method: "DELETE" });
	assert.equal(revoked.status, 204);
	await eventually(
		() => reconnectNeeded(api),
		"the saved desktop credential is revoked",
	);
	assert.deepEqual(await machinesOf(api), []);

	const reconnect = await api.send(paths.desktopReconnect, {
		method: "POST",
		body: "{}",
	});
	assert.equal(reconnect.status, 204);
	const next = await readyMachine(api);
	assert.notEqual(next.id, first.id);
	await eventually(
		async () => !(await reconnectNeeded(api)),
		"reconnect is no longer offered",
	);
	const repeat = await api.send(paths.desktopReconnect, {
		method: "POST",
		body: "{}",
	});
	assert.equal(repeat.status, 404);
	assert.deepEqual(
		(await machinesOf(api)).map((machine) => machine.id),
		[next.id],
	);
	assert.equal(
		`${lines.join("\n")}\n${api.bodies.join("\n")}`.includes("pmt_"),
		false,
	);
});

test("a stale session does not disconnect the computer another session owns", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const server = await start(
		root,
		await createTestDatabase(),
		lines,
		computer(root, async () => readyReport()),
	);
	t.after(() => server.close());
	const api = client(server.url);
	await signUp(api);
	const machine = await readyMachine(api);

	const bare = await fetch(new URL(paths.session, server.url));
	assert.equal(Session.parse(await bare.json()).state, "anonymous");
	assert.equal((await machinesOf(api))[0]?.online, true);

	const dead = await fetch(new URL(paths.session, server.url), {
		headers: { cookie: `pupa_session=pss_${"b".repeat(43)}` },
	});
	assert.equal(Session.parse(await dead.json()).state, "anonymous");
	await sleep(200);
	assert.equal((await machinesOf(api))[0]?.online, true);
	assert.equal((await machinesOf(api))[0]?.id, machine.id);

	const other = client(server.url);
	await signIn(other);
	await api.send(paths.session);
	const changed = await other.send(paths.password, {
		method: "POST",
		body: JSON.stringify({ current: password, next: "replacement-password" }),
	});
	assert.equal(changed.status, 204);
	assert.equal((await machinesOf(other))[0]?.online, true);
	const before = lines.filter((line) =>
		line.includes("machine.disconnected"),
	).length;
	const loggedOut = await other.send(paths.logout, {
		method: "POST",
		body: "{}",
	});
	assert.equal(loggedOut.status, 204);
	await eventually(
		() =>
			lines.filter((line) => line.includes("machine.disconnected")).length >
			before,
		"the kept session's logout stops the computer",
	);
});

test("a password reset disconnects this computer", async (t) => {
	const root = tempDir();
	const lines: string[] = [];
	const server = await start(
		root,
		await createTestDatabase(),
		lines,
		computer(root, async () => readyReport()),
	);
	t.after(() => server.close());
	const api = client(server.url);
	const user = await signUp(api);
	await readyMachine(api);
	const resets = () =>
		lines.filter((line) => line.includes("machine.disconnected")).length;
	const before = resets();
	const reset = await api.send(paths.passwordReset(user.id), {
		method: "POST",
		body: "{}",
	});
	assert.equal(reset.status, 200);
	await eventually(
		() => resets() > before,
		"resetting the password stops the computer",
	);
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
	assert.equal(await reconnectNeeded(api), false);
});
