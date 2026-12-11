import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Handle } from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { contractVersion } from "../../../../packages/contract/src/version.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import { createLogger } from "../../../runtime/log.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import { defaultOrgId } from "../../store.ts";
import { openSqliteStore } from "../../store-sqlite.ts";
import { createDirectoryObjectStore } from "../images/object-store.ts";
import { openRooms } from "../rooms/rooms.ts";
import { createDurableRunCoordinator } from "./durable-runs.ts";

const silent = createLogger(() => {});
const pullContract = String(contractVersion.machine);

const opened = async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-rerun-stop-"));
	const clock = Date.parse("2026-12-03T00:00:00.000Z");
	const store = await openSqliteStore(join(dir, "pupa.sqlite"));
	const eventStream = createLocalEventStream({ store });
	const objectStore = createDirectoryObjectStore({
		dataDir: dir,
		sweepIntervalMs: 0,
	});
	const rooms = await openRooms({
		dataDir: dir,
		store,
		log: silent,
		eventStream,
		holderId: "rerun_stop",
		graceMs: 10_000,
		idleEvictMs: 0,
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clock,
	});
	const coordinator = createDurableRunCoordinator({
		store,
		rooms,
		eventStream,
		objectStore,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs: 10_000,
		heartbeatMs: 25_000,
		now: () => clock,
	});
	await coordinator.ready();
	const user: User = {
		id: newId.user(),
		email: Email.parse("rerun@example.com"),
		displayName: "Rerun",
		isAdmin: true,
	};
	const at = new Date(clock).toISOString();
	await store.insertUser({ user, passwordHash: "unused" }, at);
	const machineId = newId.machine();
	const machineName = "Box";
	await store.insertMachine(
		{ id: machineId, ownerId: user.id, name: machineName, createdAt: at },
		`hash_${machineId}`,
	);
	const created = await rooms.create(
		user,
		{ title: "Rerun", brief: "" },
		{ id: defaultOrgId },
	);
	if (!created.ok) throw new Error("delivery");
	const deliveryId = created.delivery.id;
	const agentId = newId.member();
	const messageId = newId.message();
	const runId = newId.run();
	await rooms.withRoom(deliveryId, (room) =>
		room.append([
			{
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse("claude"),
					displayName: "Claude",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: { kind: "machine", machineId, machineName },
					},
				},
			},
		]),
	);
	const queue = async () => {
		await rooms.withRoom(deliveryId, (room) => {
			const owner = room
				.state()
				.members.find((member) => member.kind === "human");
			if (owner === undefined) throw new Error("owner");
			return room.append([
				{
					kind: "message.posted",
					message: {
						id: messageId,
						authorId: owner.id,
						body: "@claude go",
						mentions: [agentId],
					},
				},
				{
					kind: "run.queued",
					run: { id: runId, agentId, triggerMessageId: messageId },
				},
			]);
		});
		await coordinator.drainOutboxOnce();
	};
	return {
		dir,
		store,
		coordinator,
		machineId,
		machineName,
		deliveryId,
		runId,
		queue,
		close: async () => {
			await coordinator.shutdown();
			await rooms.close();
			await objectStore.close();
			await eventStream.close();
			await store.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
};

const register = (
	coordinator: Awaited<ReturnType<typeof opened>>["coordinator"],
	machineId: Awaited<ReturnType<typeof opened>>["machineId"],
	connectionId: ReturnType<typeof newId.machineConnection>,
) =>
	coordinator.heartbeatMachine(machineId, {
		connectionId,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});

test("a second full restart fails the run", async () => {
	const world = await opened();
	try {
		const conn1 = newId.machineConnection();
		await register(world.coordinator, world.machineId, conn1);
		await world.queue();
		const first = await world.coordinator.pullMachineJobs(
			world.machineId,
			world.machineName,
			{
				connectionId: conn1,
				freeSlots: 1,
				waitMs: 0,
			},
		);
		assert.equal(first?.jobs[0]?.epoch, 1);
		const conn2 = newId.machineConnection();
		await register(world.coordinator, world.machineId, conn2);
		const restart = await world.coordinator.pullMachineJobs(
			world.machineId,
			world.machineName,
			{
				connectionId: conn2,
				freeSlots: 1,
				waitMs: 0,
			},
		);
		assert.equal(restart?.jobs.length, 1);
		const kept = await world.coordinator.heartbeatMachine(world.machineId, {
			connectionId: conn2,
			register: false,
			runs: [{ runId: world.runId, epoch: 2, phase: "alive" }],
		});
		assert.deepEqual(kept?.keepRunIds, [world.runId]);
		const conn3 = newId.machineConnection();
		await register(world.coordinator, world.machineId, conn3);
		const again = await world.coordinator.pullMachineJobs(
			world.machineId,
			world.machineName,
			{
				connectionId: conn3,
				freeSlots: 1,
				waitMs: 0,
			},
		);
		assert.equal(again?.jobs.length, 0);
		const events = await world.store.eventsAfter(world.deliveryId, 0);
		assert.equal(
			events.filter((event) => event.kind === "run.resumed" && event.reran)
				.length,
			1,
		);
		const finished = events.find((event) => event.kind === "run.finished");
		assert.equal(finished?.kind, "run.finished");
		if (finished?.kind !== "run.finished" || finished.outcome.kind !== "failed")
			return;
		assert.equal(finished.outcome.failure.reason, "machine-disconnected");
	} finally {
		await world.close();
	}
});

test("a claim released before it starts does not spend the one restart", async () => {
	const world = await opened();
	try {
		const conn1 = newId.machineConnection();
		await register(world.coordinator, world.machineId, conn1);
		await world.queue();
		const first = await world.coordinator.pullMachineJobs(
			world.machineId,
			world.machineName,
			{
				connectionId: conn1,
				freeSlots: 1,
				waitMs: 0,
			},
		);
		assert.equal(first?.jobs[0]?.epoch, 1);
		const at = new Date(0).toISOString();
		await world.store.releaseDroppedMachineRun({
			runId: world.runId,
			epoch: 1,
			connectionId: conn1,
			updatedAt: at,
		});
		const started = await world.coordinator.pullMachineJobs(
			world.machineId,
			world.machineName,
			{
				connectionId: conn1,
				freeSlots: 1,
				waitMs: 0,
			},
		);
		assert.equal(started?.jobs.length, 1);
		assert.equal(started?.jobs[0]?.epoch, 2);
		const conn2 = newId.machineConnection();
		await register(world.coordinator, world.machineId, conn2);
		const restart = await world.coordinator.pullMachineJobs(
			world.machineId,
			world.machineName,
			{
				connectionId: conn2,
				freeSlots: 1,
				waitMs: 0,
			},
		);
		assert.equal(restart?.jobs.length, 1);
		const events = await world.store.eventsAfter(world.deliveryId, 0);
		assert.equal(
			events.filter((event) => event.kind === "run.resumed" && event.reran)
				.length,
			1,
		);
		assert.equal(
			events.some((event) => event.kind === "run.finished"),
			false,
		);
	} finally {
		await world.close();
	}
});
