import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { createLogger } from "../../../runtime/log.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import type { MachineRecord, Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { delivery, person } from "../../store-test-helpers.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { hashToken } from "../accounts/index.ts";
import type { MachineLaunch } from "./driver.ts";
import { createSandboxKeeper, type SandboxSettings } from "./keeper.ts";
import type { SandboxRef } from "./rows.ts";
import { createFakeSandboxDriver, type FakeSandbox } from "./testing.ts";

const serverUrl = "https://pupa.example.com";
const modelEnv = { ANTHROPIC_AUTH_TOKEN: "model-key" };
const leaseMs = 60_000;
const settleMs = 15_000;

interface Logged {
	event: string;
	sandboxId?: string;
	code?: string;
	step?: string;
}

async function world(t: TestContext) {
	const store = await openPostgresStore(await createTestDatabase());
	t.after(() => store.close());
	let clock = Date.parse("2026-12-18T00:00:00.000Z");
	function iso() {
		return new Date(clock).toISOString();
	}
	const launches: MachineLaunch[] = [];
	const driver = createFakeSandboxDriver({
		startMachine: ({ launch, signal }) => {
			launches.push(launch);
			return new Promise((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		},
	});
	const logged: Logged[] = [];
	const log = createLogger((line) => logged.push(JSON.parse(line)));
	const online = { now: false };
	function keeper(
		holder: string,
		settings: Pick<SandboxSettings, "closeWaitMs"> = {},
	) {
		const made = createSandboxKeeper({
			store,
			coordinator: {
				isMachineOnline: async () => online.now,
				machineLeaseTtlMs: 1_000,
				sandboxWakeMs: 300_000,
			},
			wakeups: { onControl: () => () => {} },
			settings: {
				driver,
				serverUrl,
				modelEnv,
				sweepMs: 600_000,
				leaseMs,
				settleMs,
				...settings,
			},
			log,
			holder,
			now: () => clock,
		});
		t.after(() => made.close());
		return made;
	}
	const ana = person("ana");
	await store.insertUser(ana, iso());
	const machine: MachineRecord = {
		id: newId.machine(),
		ownerId: ana.user.id,
		name: "云端沙箱",
		createdAt: iso(),
	};
	const room = delivery("room", iso());
	await store.insertDelivery(room);
	return {
		store,
		driver,
		launches,
		logged,
		online,
		keeper,
		machine,
		advance: (ms: number) => {
			clock += ms;
		},
		owe: async () => {
			await store.insertDurableRun({
				id: newId.run(),
				deliveryId: room.id,
				agentId: newId.member(),
				triggerMessageId: newId.message(),
				hostKind: "machine",
				machineId: machine.id,
				machineName: machine.name,
				runner: "claude-code",
				createdAt: iso(),
			});
		},
		revoke: () => store.revokeMachine(machine.id, ana.user.id, iso()),
	};
}

function sandboxesOf(driver: {
	sandboxes: ReadonlyMap<SandboxRef, FakeSandbox>;
}) {
	return [...driver.sandboxes.values()];
}

async function signsInWith(store: Store, sandbox: FakeSandbox | undefined) {
	assert.ok(sandbox?.token);
	return (await store.machineByToken(hashToken(sandbox.token)))?.id;
}

test("a new sandbox machine gets one sandbox, a token it signs in with, and one launch", async (t) => {
	const { store, driver, launches, logged, keeper, machine, advance } =
		await world(t);
	const node = keeper("node-a");
	await node.register(machine);

	assert.equal(await node.sweepOnce(), 1);
	const [sandbox, ...others] = sandboxesOf(driver);
	assert.deepEqual(others, []);
	assert.equal(await signsInWith(store, sandbox), machine.id);
	assert.deepEqual(sandbox?.launches, ["started"]);
	assert.deepEqual(launches[0]?.env, { ...modelEnv, PUPA_SERVER: serverUrl });
	assert.ok(
		logged.some(
			(line) =>
				line.event === "sandbox.created" && line.sandboxId === sandbox?.ref,
		),
	);

	advance(settleMs + 1);
	assert.equal(
		await node.sweepOnce(),
		0,
		"a launched sandbox with no run sleeps",
	);
	assert.deepEqual(sandbox?.launches, ["started"]);
});

test("two nodes sweeping at once make one sandbox", async (t) => {
	const { driver, keeper, machine } = await world(t);
	const [a, b] = [keeper("node-a"), keeper("node-b")];
	await a.register(machine);

	await Promise.all([a.sweepOnce(), b.sweepOnce()]);

	assert.equal(driver.sandboxes.size, 1);
});

test("a failed create is tried again after a growing wait, and five failures stop the tries until a run needs the machine", async (t) => {
	const { driver, logged, keeper, machine, advance, owe } = await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	driver.failNext("create", 5);

	assert.equal(await node.sweepOnce(), 1);
	assert.equal(await node.sweepOnce(), 0, "it waits before the next try");
	for (let tries = 2; tries <= 5; tries += 1) {
		advance(60_000);
		assert.equal(await node.sweepOnce(), 1);
	}
	advance(3_600_000);
	assert.equal(await node.sweepOnce(), 0);
	assert.equal(driver.sandboxes.size, 0);
	assert.equal(
		logged.filter(
			(line) =>
				line.event === "sandbox.wake_failed" &&
				line.code === "create-failed" &&
				line.step === "create",
		).length,
		5,
	);

	await owe();
	assert.equal(await node.sweepOnce(), 1);
	assert.deepEqual(sandboxesOf(driver)[0]?.launches, ["started"]);
});

test("the wake that finds a third launch without a connection replaces the sandbox and its token", async (t) => {
	const { store, driver, logged, keeper, machine, advance, owe } =
		await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	await owe();
	await node.sweepOnce();
	const [first] = sandboxesOf(driver);

	for (let wake = 1; wake < 3; wake += 1) {
		advance(settleMs + 1);
		await node.sweepOnce();
	}
	assert.equal(driver.sandboxes.size, 1);
	assert.deepEqual(
		first?.launches,
		["started", "already-running", "already-running"],
		"a program that still runs is not started twice",
	);

	advance(settleMs + 1);
	await node.sweepOnce();
	const [, second, ...more] = sandboxesOf(driver);
	assert.deepEqual(more, []);
	assert.equal(first?.destroyed, true);
	assert.deepEqual(second?.launches, ["started"]);
	assert.equal(await signsInWith(store, first), undefined);
	assert.equal(await signsInWith(store, second), machine.id);
	assert.ok(logged.some((line) => line.event === "sandbox.replaced"));
});

test("a third launch without a connection still replaces the sandbox when that wake cannot open it", async (t) => {
	const { driver, keeper, machine, advance, owe } = await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	await owe();
	for (let wake = 0; wake < 3; wake += 1) {
		await node.sweepOnce();
		advance(settleMs + 1);
	}
	driver.failNext("open");
	await node.sweepOnce();
	assert.equal(driver.sandboxes.size, 1);

	for (let wake = 0; wake < 3; wake += 1) {
		advance(60_000);
		await node.sweepOnce();
	}
	const [first, second, ...more] = sandboxesOf(driver);
	assert.deepEqual(more, []);
	assert.equal(first?.destroyed, true);
	assert.deepEqual(second?.launches, ["started"]);
});

test("attempts that could not reach the platform do not replace the sandbox", async (t) => {
	const { driver, keeper, machine, advance, owe } = await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	await node.sweepOnce();
	const [sandbox] = sandboxesOf(driver);
	assert.ok(sandbox?.token);
	await owe();
	advance(settleMs + 1);
	driver.failNext("open", 2);
	for (let wake = 0; wake < 3; wake += 1) {
		await node.sweepOnce();
		advance(60_000);
	}

	assert.equal(driver.sandboxes.size, 1);
	assert.equal(sandbox.destroyed, false);
	assert.equal(sandbox.launches.length, 2);
});

test("a sandbox the platform destroyed is made again at the next wake", async (t) => {
	const { store, driver, keeper, machine, advance, owe } = await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	await node.sweepOnce();
	const [first] = sandboxesOf(driver);
	assert.ok(first);
	driver.vanish(first.ref);

	await owe();
	advance(settleMs + 1);
	await node.sweepOnce();

	const [, second] = sandboxesOf(driver);
	assert.deepEqual(second?.launches, ["started"]);
	assert.equal(await signsInWith(store, second), machine.id);
});

test("a revoked sandbox machine has its sandbox destroyed once and is not launched again", async (t) => {
	const { driver, keeper, machine, advance, owe, revoke } = await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	await node.sweepOnce();
	const [sandbox] = sandboxesOf(driver);
	await owe();
	assert.equal(await revoke(), true);

	advance(settleMs + 1);
	assert.equal(await node.sweepOnce(), 1);
	assert.equal(sandbox?.destroyed, true);

	advance(3_600_000);
	assert.equal(await node.sweepOnce(), 0);
	assert.equal(driver.sandboxes.size, 1);
	assert.deepEqual(sandbox?.launches, ["started"]);
});

test("a revoked machine that never had a sandbox gets none", async (t) => {
	const { driver, keeper, machine, owe, revoke } = await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	await owe();
	await revoke();

	assert.equal(await node.sweepOnce(), 0);
	assert.equal(driver.sandboxes.size, 0);
});

test("a node that loses its lease after creating a sandbox logs it, destroys it, and leaves the machine to the node that took over", async (t) => {
	const { store, driver, logged, keeper, machine, advance } = await world(t);
	const [a, b] = [keeper("node-a"), keeper("node-b")];
	await a.register(machine);
	const held = driver.hold("token");
	const slow = a.sweepOnce();
	await held.reached;
	const [made] = sandboxesOf(driver);
	assert.ok(
		logged.some(
			(line) =>
				line.event === "sandbox.created" && line.sandboxId === made?.ref,
		),
		"the sandbox can be found from the log before the row names it",
	);

	advance(leaseMs + 1);
	assert.equal(await b.sweepOnce(), 1);
	held.release();
	await slow;

	const [lost, kept] = sandboxesOf(driver);
	assert.equal(lost?.destroyed, true);
	assert.deepEqual(lost?.launches, []);
	assert.deepEqual(kept?.launches, ["started"]);
	assert.equal(await signsInWith(store, kept), machine.id);
});

test("a machine that is online is left alone while its run goes on", async (t) => {
	const { driver, keeper, machine, advance, owe, online } = await world(t);
	const node = keeper("node-a");
	await node.register(machine);
	await node.sweepOnce();
	await owe();
	online.now = true;

	advance(settleMs + 1);
	assert.equal(await node.sweepOnce(), 1);
	assert.deepEqual(sandboxesOf(driver)[0]?.launches, ["started"]);
});

async function makesSandboxes(
	driver: { sandboxes: ReadonlyMap<SandboxRef, FakeSandbox> },
	count: number,
) {
	for (let tries = 0; driver.sandboxes.size < count; tries += 1) {
		assert.ok(tries < 200, `there are not ${count} sandboxes`);
		await sleep(10);
	}
}

test("a sandbox that is slow to make does not hold up another machine", async (t) => {
	const { driver, keeper, machine } = await world(t);
	const node = keeper("node-a");
	const slow = driver.hold("create");
	await node.register(machine);
	node.kick();
	await slow.reached;
	try {
		await node.register({ ...machine, id: newId.machine() });
		node.kick();
		await makesSandboxes(driver, 1);
	} finally {
		slow.release();
	}
});

test("a node with every place taken wakes the next machine when one is free", async (t) => {
	const { driver, keeper, machine } = await world(t);
	const node = keeper("node-a");
	const [first, ...others] = Array.from({ length: 8 }, () =>
		driver.hold("create"),
	);
	assert.ok(first);
	for (let machines = 0; machines < 9; machines += 1) {
		await node.register({ ...machine, id: newId.machine() });
	}
	node.kick();
	await Promise.all([first, ...others].map((create) => create.reached));
	try {
		node.kick();
		await sleep(50);
		assert.equal(driver.sandboxes.size, 0);
		first.release();
		await makesSandboxes(driver, 2);
	} finally {
		for (const create of [first, ...others]) {
			create.release();
		}
	}
});

test("closing does not wait for a sandbox that is slow to make", async (t) => {
	const { driver, keeper, machine } = await world(t);
	const node = keeper("node-a", { closeWaitMs: 20 });
	const slow = driver.hold("create");
	await node.register(machine);
	node.kick();
	await slow.reached;
	try {
		const outcome = await Promise.race([
			node.close().then(() => "closed"),
			sleep(2_000, "still waiting"),
		]);
		assert.equal(outcome, "closed");
	} finally {
		slow.release();
	}
});

test("a run wakeup on the event stream wakes the sandbox without waiting for the next sweep", async (t) => {
	const store = await openPostgresStore(await createTestDatabase());
	t.after(() => store.close());
	const events = createLocalEventStream({ store });
	t.after(() => events.close());
	const driver = createFakeSandboxDriver({ startMachine: async () => {} });
	const keeper = createSandboxKeeper({
		store,
		coordinator: {
			isMachineOnline: async () => false,
			machineLeaseTtlMs: 1_000,
			sandboxWakeMs: 300_000,
		},
		wakeups: events,
		settings: { driver, serverUrl, modelEnv, sweepMs: 600_000 },
		log: createLogger(() => {}),
		holder: "node-a",
	});
	t.after(() => keeper.close());
	const ana = person("ana");
	await store.insertUser(ana, new Date().toISOString());
	await keeper.register({
		id: newId.machine(),
		ownerId: ana.user.id,
		name: "云端沙箱",
		createdAt: new Date().toISOString(),
	});

	await events.publishControl({
		kind: "run.wakeup",
		hostKind: "machine",
		machineId: null,
	});
	for (let tries = 0; driver.sandboxes.size === 0; tries += 1) {
		assert.ok(tries < 200, "the sandbox was not made");
		await sleep(10);
	}
});
