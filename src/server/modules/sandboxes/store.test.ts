import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import type { MachineRecord } from "../../store.ts";
import { at, delivery, person, stores } from "../../store-test-helpers.ts";
import { SandboxRef, type SandboxState } from "./rows.ts";

const sandboxRef = SandboxRef.parse("sbx-1");
const wakeWindowSeconds = 30;

async function sandboxMachine(t: { after(fn: () => Promise<void>): void }) {
	const [postgres] = stores;
	assert.ok(postgres);
	const { store } = await postgres.open();
	t.after(() => store.close());
	const ana = person("ana");
	await store.insertUser(ana, at(1));
	const machine: MachineRecord = {
		id: newId.machine(),
		ownerId: ana.user.id,
		name: "云端沙箱",
		createdAt: at(1),
	};
	await store.insertSandboxMachine(machine, "placeholder-hash");
	function claim(holder: string, second: number) {
		return store.claimDueSandboxes({
			holder,
			now: at(second),
			leaseUntil: at(second + 10),
			syncsAskedSince: at(second - wakeWindowSeconds),
			limit: 10,
		});
	}
	return { store, ana, machine, claim };
}

const launched: SandboxState = {
	sandboxId: sandboxRef,
	startedAt: at(2),
	attempts: 0,
	retryAt: at(5),
	lastError: null,
};

test("a sandbox machine is found by id and token but not listed among its owner's machines", async (t) => {
	const { store, ana, machine } = await sandboxMachine(t);
	const laptop: MachineRecord = {
		id: newId.machine(),
		ownerId: ana.user.id,
		name: "laptop",
		createdAt: at(2),
	};
	await store.insertMachine(laptop, "laptop-hash");

	assert.deepEqual(await store.machinesOf(ana.user.id), [laptop]);
	assert.deepEqual(
		(await store.machineStatesOf(ana.user.id)).map(({ id }) => id),
		[laptop.id],
	);
	assert.deepEqual(await store.machine(machine.id), {
		...machine,
		sandbox: true,
	});
	assert.equal((await store.machineState(machine.id))?.sandbox, true);
	assert.equal(
		(await store.machineByToken("placeholder-hash"))?.id,
		machine.id,
	);
	assert.deepEqual(await store.machine(laptop.id), laptop);
});

test("one holder at a time claims a sandbox that was never launched, until its lease runs out", async (t) => {
	const { machine, claim } = await sandboxMachine(t);

	assert.deepEqual(await claim("node-a", 2), [
		{
			machineId: machine.id,
			sandboxId: null,
			startedAt: null,
			attempts: 0,
			retryAt: at(1),
			lastError: null,
			revoked: false,
			lastSeenAt: null,
		},
	]);
	assert.deepEqual(await claim("node-b", 3), []);
	assert.deepEqual(
		(await claim("node-b", 12)).map(({ machineId }) => machineId),
		[machine.id],
	);
});

test("a launched sandbox is owed a wake only while it has an unfinished run, and not before its retry time", async (t) => {
	const { store, machine, claim } = await sandboxMachine(t);
	await claim("node-a", 2);
	assert.equal(
		await store.settleSandbox({
			machineId: machine.id,
			holder: "node-a",
			state: launched,
		}),
		true,
	);
	assert.deepEqual(await claim("node-a", 6), []);

	const room = delivery("room", at(1));
	await store.insertDelivery(room);
	const runId = newId.run();
	await store.insertDurableRun({
		id: runId,
		deliveryId: room.id,
		agentId: newId.member(),
		triggerMessageId: newId.message(),
		hostKind: "machine",
		machineId: machine.id,
		machineName: machine.name,
		runner: "claude-code",
		createdAt: at(3),
	});
	assert.deepEqual(await claim("node-a", 4), []);
	const [owed] = await claim("node-a", 6);
	assert.deepEqual(owed && { ...owed }, {
		machineId: machine.id,
		...launched,
		revoked: false,
		lastSeenAt: null,
	});

	await store.settleSandbox({
		machineId: machine.id,
		holder: "node-a",
		state: launched,
	});
	await store.settleDurableRun({ runId, updatedAt: at(7) });
	assert.deepEqual(await claim("node-a", 8), []);
});

test("a launched sandbox is owed a wake while a sync asked of it within the wake window is unfinished", async (t) => {
	const { store, machine, claim } = await sandboxMachine(t);
	await claim("node-a", 2);
	await store.settleSandbox({
		machineId: machine.id,
		holder: "node-a",
		state: launched,
	});
	const room = delivery("room", at(1));
	await store.insertDelivery(room);
	const workspace = await store.insertWorkspace({
		id: newId.workspace(),
		deliveryId: room.id,
		memberId: newId.member(),
		hostKind: "machine",
		machineId: machine.id,
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		createdAt: at(3),
		updatedAt: at(3),
	});
	assert.deepEqual(await claim("node-a", 6), []);

	const sync = await store.enqueueWorkspaceSync({
		id: newId.workspaceSync(),
		workspaceId: workspace.id,
		deliveryId: room.id,
		machineId: machine.id,
		direction: "pull",
		requestedBy: newId.member(),
		createdAt: at(7),
	});
	const [owed] = await claim("node-a", 8);
	assert.equal(owed?.machineId, machine.id);
	await store.settleSandbox({
		machineId: machine.id,
		holder: "node-a",
		state: launched,
	});

	assert.deepEqual(await claim("node-a", 7 + wakeWindowSeconds + 1), []);
	const [stillOwed] = await claim("node-a", 7 + wakeWindowSeconds);
	assert.equal(stillOwed?.machineId, machine.id);
	await store.settleSandbox({
		machineId: machine.id,
		holder: "node-a",
		state: launched,
	});

	await store.completeWorkspaceSync({
		syncId: sync.id,
		machineId: machine.id,
		ok: true,
		updatedAt: at(9),
	});
	assert.deepEqual(await claim("node-a", 10), []);
});

test("only the lease holder binds a sandbox, and the machine then signs in with the new token", async (t) => {
	const { store, machine, claim } = await sandboxMachine(t);
	await claim("node-a", 2);
	function bind(holder: string) {
		return store.bindSandbox({
			machineId: machine.id,
			holder,
			sandboxId: sandboxRef,
			tokenHash: "sandbox-hash",
		});
	}

	assert.equal(await bind("node-b"), false);
	assert.equal(
		(await store.machineByToken("placeholder-hash"))?.id,
		machine.id,
	);
	assert.equal(await bind("node-a"), true);
	assert.equal(await store.machineByToken("placeholder-hash"), undefined);
	assert.equal((await store.machineByToken("sandbox-hash"))?.id, machine.id);
	const [again] = await claim("node-b", 12);
	assert.equal(again?.sandboxId, sandboxRef);
});

test("a renewed lease keeps other holders out, and settling frees it with what went wrong", async (t) => {
	const { store, machine, claim } = await sandboxMachine(t);
	await claim("node-a", 2);
	const lease = { machineId: machine.id, leaseUntil: at(30) };
	assert.equal(
		await store.renewSandboxLease({ ...lease, holder: "node-b" }),
		false,
	);
	assert.equal(
		await store.renewSandboxLease({ ...lease, holder: "node-a" }),
		true,
	);
	assert.deepEqual(await claim("node-b", 15), []);

	const failed: SandboxState = {
		sandboxId: null,
		startedAt: null,
		attempts: 1,
		retryAt: at(20),
		lastError: { code: "create-failed", step: "create" },
	};
	function settle(holder: string) {
		return store.settleSandbox({
			machineId: machine.id,
			holder,
			state: failed,
		});
	}
	assert.equal(await settle("node-b"), false);
	assert.equal(await settle("node-a"), true);
	assert.deepEqual(await claim("node-b", 19), []);
	const [retried] = await claim("node-b", 20);
	assert.deepEqual(retried && { ...retried }, {
		machineId: machine.id,
		...failed,
		revoked: false,
		lastSeenAt: null,
	});
});

test("a revoked sandbox machine is claimed only while its sandbox still exists", async (t) => {
	const { store, ana, machine, claim } = await sandboxMachine(t);
	const unprovisioned: MachineRecord = {
		id: newId.machine(),
		ownerId: ana.user.id,
		name: "云端沙箱",
		createdAt: at(1),
	};
	await store.insertSandboxMachine(unprovisioned, "other-hash");
	await claim("node-a", 2);
	await store.settleSandbox({
		machineId: machine.id,
		holder: "node-a",
		state: { ...launched, retryAt: at(2) },
	});
	await store.settleSandbox({
		machineId: unprovisioned.id,
		holder: "node-a",
		state: { ...launched, sandboxId: null, startedAt: null, retryAt: at(2) },
	});
	assert.equal(await store.revokeMachine(machine.id, ana.user.id, at(3)), true);
	assert.equal(
		await store.revokeMachine(unprovisioned.id, ana.user.id, at(3)),
		true,
	);

	const [revoked, ...others] = await claim("node-a", 4);
	assert.deepEqual(others, []);
	assert.equal(revoked?.machineId, machine.id);
	assert.equal(revoked?.revoked, true);
	assert.equal(revoked?.sandboxId, sandboxRef);
	await store.settleSandbox({
		machineId: machine.id,
		holder: "node-a",
		state: { ...launched, sandboxId: null, retryAt: at(4) },
	});
	assert.deepEqual(await claim("node-a", 5), []);
});
