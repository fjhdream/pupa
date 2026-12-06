import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { z } from "zod";
import {
	type MachineId,
	newId,
	type UserId,
} from "../../../../packages/contract/src/ids.ts";
import {
	MachineEvent,
	type MachineToken,
	machinePaths,
} from "../../../../packages/contract/src/machine-api.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	AgentReadinessList,
	MachineList,
	PasswordReset,
	paths,
	RevokedMachines,
	UserList,
} from "../../../../packages/contract/src/web-api.ts";
import {
	addAgent,
	type Client,
	clientFor,
	connectionIdOf,
	createDelivery,
	createMachine,
	expectError,
	finishedRuns,
	inviteToJoin,
	json,
	openEvents,
	outcomeOf,
	type Person,
	password,
	pausablePasswords,
	queuedRunIds,
	readEvents,
	readUntilClosed,
	reportReadyPrograms,
	say,
	sessionCookieOf,
	setUpAdmin,
	startedRuns,
	startPupa,
} from "../../testing.ts";

const signIn = async (
	app: Parameters<typeof clientFor>[0],
	email: string,
	secret: string,
) => {
	const response = await clientFor(app).post(paths.login, {
		email,
		password: secret,
	});
	return response.status === 200
		? clientFor(app, sessionCookieOf(response))
		: response.status;
};

const signedIn = async (client: Client) =>
	(await client.get(paths.deliveries)).status === 200;

const setUp = async (options: Parameters<typeof startPupa>[0] = {}) => {
	const pupa = await startPupa(options);
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	return { pupa, ana, bo, delivery };
};

test("an administrator lists every account, and nobody else may", async (t) => {
	const { pupa, ana, bo } = await setUp();
	t.after(() => pupa.close());

	const response = await ana.client.get(paths.users);

	assert.equal(response.status, 200);
	assert.deepEqual(UserList.parse(await json(response)).users, [
		ana.user,
		bo.user,
	]);
	await expectError(await bo.client.get(paths.users), 403, "forbidden");
	await expectError(
		await clientFor(pupa.app).get(paths.users),
		401,
		"unauthenticated",
	);
});

test("a password reset answers a temporary password once and ends every session of that person", async (t) => {
	const { pupa, ana, bo, delivery } = await setUp();
	t.after(() => pupa.close());
	const boElsewhere = await signIn(pupa.app, "bo@example.com", password);
	assert.ok(typeof boElsewhere !== "number");
	const bosStream = await openEvents(bo.client, delivery.id);

	await expectError(
		await bo.client.post(paths.passwordReset(ana.user.id)),
		403,
		"forbidden",
	);
	await expectError(
		await ana.client.post(paths.passwordReset(newId.user())),
		404,
		"not_found",
	);
	const response = await ana.client.post(paths.passwordReset(bo.user.id));

	assert.equal(response.status, 200);
	const { temporaryPassword } = PasswordReset.parse(await json(response));
	await readUntilClosed(bosStream, 1000);
	assert.equal(await signedIn(bo.client), false);
	assert.equal(await signedIn(boElsewhere), false);
	assert.equal(await signedIn(ana.client), true);
	assert.equal(await signIn(pupa.app, "bo@example.com", password), 401);
	const withTemporary = await signIn(
		pupa.app,
		"bo@example.com",
		temporaryPassword,
	);
	assert.ok(typeof withTemporary !== "number");
	assert.equal(await signedIn(withTemporary), true);
});

test("changing one's password needs the current one and ends one's other sessions", async (t) => {
	const { pupa, bo, delivery } = await setUp();
	t.after(() => pupa.close());
	const other = await signIn(pupa.app, "bo@example.com", password);
	assert.ok(typeof other !== "number");
	const othersStream = await openEvents(other, delivery.id);
	const next = "a brand new passphrase";

	await expectError(
		await bo.client.post(paths.password, { current: "not it", next }),
		401,
		"invalid_credentials",
	);
	await expectError(
		await bo.client.post(paths.password, { current: password, next: "short" }),
		400,
		"invalid_request",
	);
	assert.equal(await signedIn(other), true);
	const changed = await bo.client.post(paths.password, {
		current: password,
		next,
	});

	assert.equal(changed.status, 204);
	await readUntilClosed(othersStream, 1000);
	assert.equal(await signedIn(bo.client), true);
	assert.equal(await signedIn(other), false);
	assert.equal(await signIn(pupa.app, "bo@example.com", password), 401);
	assert.notEqual(await signIn(pupa.app, "bo@example.com", next), 401);
	await expectError(
		await clientFor(pupa.app).post(paths.password, { current: next, next }),
		401,
		"unauthenticated",
	);
});

const sessionCount = async (databaseUrl: string, userId: UserId) => {
	const db = new pg.Client({ connectionString: databaseUrl });
	await db.connect();
	try {
		return z
			.object({ count: z.number() })
			.parse(
				(
					await db.query(
						"SELECT count(*)::int AS count FROM sessions WHERE user_id = $1",
						[userId],
					)
				).rows[0],
			).count;
	} finally {
		await db.end();
	}
};

test("a sign-in that checked the old password before a reset gets no session", async (t) => {
	const hashing = pausablePasswords();
	const { pupa, ana, bo } = await setUp({
		passwords: hashing.passwords,
	});
	t.after(() => pupa.close());
	const checked = hashing.holdNext("verify");
	const signingIn = clientFor(pupa.app).post(paths.login, {
		email: "bo@example.com",
		password,
	});
	await checked.reached;

	const reset = await ana.client.post(paths.passwordReset(bo.user.id));
	checked.release();
	const response = await signingIn;

	assert.equal(reset.status, 200);
	assert.equal(response.headers.get("set-cookie"), null);
	await expectError(response, 401, "invalid_credentials");
	await pupa.close();
	assert.equal(await sessionCount(pupa.databaseUrl, bo.user.id), 0);
});

test("a sign-in whose last check overlaps a reset's transaction gets no session", async (t) => {
	const { pupa, ana, bo } = await setUp();
	t.after(() => pupa.close());
	const locker = new pg.Client({ connectionString: pupa.databaseUrl });
	await locker.connect();
	t.after(() => locker.end());
	// Bo's sessions are locked, so the reset's transaction stays open after it
	// writes the new password and before it deletes Bo's sessions.
	await locker.query("BEGIN");
	await locker.query("SELECT 1 FROM sessions WHERE user_id = $1 FOR UPDATE", [
		bo.user.id,
	]);
	const resetting = ana.client.post(paths.passwordReset(bo.user.id));
	await eventually(async () => {
		const waiting = await locker.query<{ count: number }>(
			"SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
		);
		return waiting.rows[0]?.count === 1;
	}, "the reset waits on Bo's sessions");

	const signingIn = clientFor(pupa.app).post(paths.login, {
		email: "bo@example.com",
		password,
	});
	await Promise.race([signingIn, sleep(1000)]);
	await locker.query("COMMIT");
	const [reset, response] = await Promise.all([resetting, signingIn]);

	assert.equal(reset.status, 200);
	assert.equal(response.headers.get("set-cookie"), null);
	await expectError(response, 401, "invalid_credentials");
	await pupa.close();
	assert.equal(await sessionCount(pupa.databaseUrl, bo.user.id), 0);
});

test("a password change that checked the old password before a reset leaves the reset's password in place", async (t) => {
	const hashing = pausablePasswords();
	const { pupa, ana, bo } = await setUp({ passwords: hashing.passwords });
	t.after(() => pupa.close());
	const next = "a brand new passphrase";
	const checked = hashing.holdNext("verify");
	const changing = bo.client.post(paths.password, { current: password, next });
	await checked.reached;

	const reset = await ana.client.post(paths.passwordReset(bo.user.id));
	checked.release();
	const changed = await changing;

	const { temporaryPassword } = PasswordReset.parse(await json(reset));
	await expectError(changed, 401, "unauthenticated");
	assert.equal(await signIn(pupa.app, "bo@example.com", next), 401);
	const withTemporary = await signIn(
		pupa.app,
		"bo@example.com",
		temporaryPassword,
	);
	assert.ok(typeof withTemporary !== "number");
});

test("of two password changes that checked the same current password, only the first to write counts", async (t) => {
	const hashing = pausablePasswords();
	const { pupa, bo } = await setUp({ passwords: hashing.passwords });
	t.after(() => pupa.close());
	const [slow, fast] = ["the slow new passphrase", "the fast new passphrase"];
	const hashed = hashing.holdNext("hash");
	const slowChange = bo.client.post(paths.password, {
		current: password,
		next: slow,
	});
	await hashed.reached;

	const fastChange = await bo.client.post(paths.password, {
		current: password,
		next: fast,
	});
	hashed.release();

	assert.equal(fastChange.status, 204);
	await expectError(await slowChange, 401, "invalid_credentials");
	assert.equal(await signedIn(bo.client), true);
	assert.equal(await signIn(pupa.app, "bo@example.com", slow), 401);
	assert.notEqual(await signIn(pupa.app, "bo@example.com", fast), 401);
});

test("a password reset whose administrator signs out while it hashes changes nothing", async (t) => {
	const hashing = pausablePasswords();
	const { pupa, ana, bo } = await setUp({ passwords: hashing.passwords });
	t.after(() => pupa.close());
	const hashed = hashing.holdNext("hash");
	const resetting = ana.client.post(paths.passwordReset(bo.user.id));
	await hashed.reached;

	assert.equal((await ana.client.post(paths.logout)).status, 204);
	hashed.release();

	await expectError(await resetting, 401, "unauthenticated");
	assert.equal(await signedIn(bo.client), true);
	assert.notEqual(await signIn(pupa.app, "bo@example.com", password), 401);
});

type App = Parameters<typeof clientFor>[0];

const eventually = async (check: () => Promise<boolean>, what: string) => {
	const deadline = Date.now() + 5000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await sleep(10);
	}
};

const machinesOf = async (client: Client) =>
	MachineList.parse(await json(await client.get(paths.machines))).machines;

const revokeMachinesOf = async (admin: Client, id: UserId) => {
	const response = await admin.post(paths.revokeMachinesOf(id));
	assert.equal(response.status, 200);
	return RevokedMachines.parse(await json(response)).revoked;
};

const asMachine = (token: MachineToken) => ({
	authorization: `Bearer ${token}`,
	[contractHeader]: contractVersion.machine,
});

const machineAuthenticates = async (app: App, token: MachineToken) => {
	const steps = await app.request(machinePaths.steps(newId.run()), {
		method: "POST",
		headers: { "content-type": "application/json", ...asMachine(token) },
		body: JSON.stringify({ batch: 0, steps: [{ kind: "note", text: "hi" }] }),
	});
	const result = await app.request(machinePaths.result(newId.run()), {
		method: "POST",
		headers: { "content-type": "application/json", ...asMachine(token) },
		body: JSON.stringify({ kind: "replied", reply: "done" }),
	});
	const statuses = [steps.status, result.status];
	if (statuses.every((status) => status === 404)) return true;
	assert.deepEqual(statuses, [401, 401]);
	const jobs = await app.request(machinePaths.jobs, {
		headers: asMachine(token),
	});
	await expectError(jobs, 401, "unauthenticated");
	return false;
};

const connectMachine = async (app: App, token: MachineToken) => {
	const response = await app.request(machinePaths.jobs, {
		headers: asMachine(token),
	});
	assert.equal(response.status, 200);
	assert.ok(response.body);
	const connectionId = connectionIdOf(response);
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	const events: MachineEvent[] = [];
	const closed = (async () => {
		let buffer = "";
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return;
			const frames = `${buffer}${chunk.value}`.split("\n\n");
			buffer = frames.pop() ?? "";
			for (const line of frames.flatMap((frame) => frame.split("\n"))) {
				if (line.startsWith("data: ")) {
					events.push(MachineEvent.parse(JSON.parse(line.slice(6))));
				}
			}
		}
	})();
	return {
		connectionId,
		events,
		closesWithin: (ms: number) =>
			Promise.race([closed.then(() => true), sleep(ms).then(() => false)]),
		disconnect: () => reader.cancel().catch(() => {}),
	};
};

test("only an administrator may revoke someone's machines", async (t) => {
	const { pupa, ana, bo } = await setUp();
	t.after(() => pupa.close());
	const anas = await createMachine(ana.client, "Ana's laptop");
	const bos = await createMachine(bo.client, "Bo's laptop");

	await expectError(
		await bo.client.post(paths.revokeMachinesOf(ana.user.id)),
		403,
		"forbidden",
	);
	await expectError(
		await bo.client.post(paths.revokeMachinesOf(bo.user.id)),
		403,
		"forbidden",
	);
	await expectError(
		await bo.client.post(paths.revokeMachinesOf(newId.user())),
		403,
		"forbidden",
	);
	await expectError(
		await ana.client.post(paths.revokeMachinesOf(newId.user())),
		404,
		"not_found",
	);
	await expectError(
		await clientFor(pupa.app).post(paths.revokeMachinesOf(bo.user.id)),
		401,
		"unauthenticated",
	);

	assert.deepEqual(await machinesOf(ana.client), [anas.machine]);
	assert.deepEqual(await machinesOf(bo.client), [bos.machine]);
	assert.equal(await machineAuthenticates(pupa.app, anas.token), true);
	assert.equal(await machineAuthenticates(pupa.app, bos.token), true);
	assert.equal(
		pupa.logged.some((entry) => entry.event === "user.machines_revoked"),
		false,
	);
});

test("revoking a person's machines revokes each of theirs and nobody else's, and answers how many", async (t) => {
	const { pupa, ana, bo, delivery } = await setUp();
	t.after(() => pupa.close());
	const cy = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "cy@example.com",
		displayName: "Cy",
	});
	const bos = [
		await createMachine(bo.client, "Bo's laptop"),
		await createMachine(bo.client, "Bo's desktop"),
	];
	const bosOld = await createMachine(bo.client, "Bo's old laptop");
	assert.equal(
		(await bo.client.delete(paths.machine(bosOld.machine.id))).status,
		204,
	);
	const anas = await createMachine(ana.client, "Ana's laptop");
	const cys = await createMachine(cy.client, "Cy's laptop");

	assert.equal(await revokeMachinesOf(ana.client, bo.user.id), 2);

	assert.deepEqual(await machinesOf(bo.client), []);
	for (const { token } of [...bos, bosOld]) {
		assert.equal(await machineAuthenticates(pupa.app, token), false);
	}
	assert.deepEqual(await machinesOf(ana.client), [anas.machine]);
	assert.deepEqual(await machinesOf(cy.client), [cys.machine]);
	assert.equal(await machineAuthenticates(pupa.app, anas.token), true);
	assert.equal(await machineAuthenticates(pupa.app, cys.token), true);
	assert.deepEqual(
		pupa.logged
			.filter((entry) => entry.event === "user.machines_revoked")
			.map(({ userId, by, count }) => ({ userId, by, count })),
		[{ userId: bo.user.id, by: ana.user.id, count: 2 }],
	);

	assert.equal(await revokeMachinesOf(ana.client, bo.user.id), 0);
	assert.equal(await revokeMachinesOf(ana.client, cy.user.id), 1);
	assert.equal(await machineAuthenticates(pupa.app, cys.token), false);
	assert.equal(await machineAuthenticates(pupa.app, anas.token), true);
});

test("revoking a person's machines drops their connected machine, fails its run in flight, and leaves its agent in the room as revoked", async (t) => {
	const { pupa, ana, bo, delivery } = await setUp();
	t.after(() => pupa.close());
	const bos = await createMachine(bo.client, "Bo's laptop");
	const anas = await createMachine(ana.client, "Ana's laptop");
	const bosProgram = await connectMachine(pupa.app, bos.token);
	const anasProgram = await connectMachine(pupa.app, anas.token);
	t.after(bosProgram.disconnect);
	t.after(anasProgram.disconnect);
	const online = async (client: Client) =>
		(await machinesOf(client)).every((machine) => machine.online);
	await eventually(
		async () => (await online(bo.client)) && (await online(ana.client)),
		"both machines are online",
	);
	await reportReadyPrograms(pupa.app, bos.token, bosProgram.connectionId);
	const agentId = await addAgent(bo.client, delivery.id, "claude", {
		kind: "machine",
		machineId: bos.machine.id,
		acceptsRoomCommands: true,
	});
	await say(ana.client, delivery.id, "@claude take your time");
	await eventually(
		async () => bosProgram.events.some((event) => event.kind === "job"),
		"the job reaches Bo's machine",
	);

	assert.equal(await revokeMachinesOf(ana.client, bo.user.id), 1);

	assert.equal(await bosProgram.closesWithin(1000), true);
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "machine-revoked", machineName: "Bo's laptop" },
	});
	assert.equal(await anasProgram.closesWithin(100), false);
	assert.equal(await online(ana.client), true);

	const readiness = AgentReadinessList.parse(
		await json(await ana.client.get(paths.agentReadiness(delivery.id))),
	);
	assert.deepEqual(
		readiness.blocked.map(({ memberId, state }) => ({ memberId, state })),
		[{ memberId: agentId, state: "revoked" }],
	);
	await expectError(
		await ana.client.post(paths.messages(delivery.id), {
			body: "@claude are you there?",
		}),
		409,
		"program_not_ready",
	);
});

const machineEventsUntilClosed = async (response: Response) => {
	assert.ok(response.body);
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	const timer = setTimeout(() => void reader.cancel(), 2000);
	let text = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += chunk.value;
		}
	} finally {
		clearTimeout(timer);
	}
	return text
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map((line) => MachineEvent.parse(JSON.parse(line.slice(6))));
};

type Revoke = (people: {
	admin: Client;
	owner: Person;
	machineId: MachineId;
}) => Promise<Response>;

const revokers: Array<[string, Revoke]> = [
	[
		"revoking a machine",
		({ owner, machineId }) => owner.client.delete(paths.machine(machineId)),
	],
	[
		"revoking a person's machines",
		({ admin, owner }) => admin.post(paths.revokeMachinesOf(owner.user.id)),
	],
];

for (const [how, revoke] of revokers) {
	test(`${how} ends its stream at once, without the jobs still queued for a slow reader`, async (t) => {
		const { pupa, ana, bo, delivery } = await setUp();
		t.after(() => pupa.close());
		const { machine, token } = await createMachine(bo.client, "Bo's laptop");
		const stream = await pupa.app.request(machinePaths.jobs, {
			headers: asMachine(token),
		});
		assert.equal(stream.status, 200);
		await reportReadyPrograms(pupa.app, token, connectionIdOf(stream));
		const handles = ["one", "two", "three", "four"];
		for (const handle of handles) {
			await addAgent(bo.client, delivery.id, handle, {
				kind: "machine",
				machineId: machine.id,
				acceptsRoomCommands: true,
			});
		}
		await say(bo.client, delivery.id, handles.map((h) => `@${h}`).join(" "));
		await readEvents(ana.client, delivery.id, startedRuns(4));

		const revoked = await revoke({
			admin: ana.client,
			owner: bo,
			machineId: machine.id,
		});

		assert.ok(revoked.ok);
		const jobs = (await machineEventsUntilClosed(stream)).filter(
			(event) => event.kind === "job",
		);
		assert.ok(
			jobs.length <= 1,
			`${jobs.length} of the 4 jobs reached the revoked machine`,
		);
	});
}
