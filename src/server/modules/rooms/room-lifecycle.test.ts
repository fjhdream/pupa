import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type EventBody,
	Handle,
} from "../../../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	type MemberId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { Email } from "../../../../packages/contract/src/web-api.ts";
import { createLogger } from "../../../runtime/log.ts";
import { defaultOrgId, StaleRoomLeaseError, type Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import type { Room } from "./room.ts";
import { openRooms, type Rooms } from "./rooms.ts";

const silent = createLogger(() => {});

async function opened(
	t: TestContext,
	{
		over = () => ({}),
		closeWaitMs,
	}: {
		over?: (store: Store) => Partial<Store>;
		closeWaitMs?: number;
	} = {},
) {
	const store = await openPostgresStore(await createTestDatabase());
	const rooms = await openRooms({
		store: { ...store, ...over(store) },
		log: silent,
		evictSweepMs: 0,
		closeWaitMs,
	});
	t.after(async () => {
		await rooms.close();
		await store.close();
	});
	return { store, rooms, ...(await createRoom(rooms)) };
}

async function createRoom(rooms: Rooms) {
	const created = await rooms.create(
		{
			id: newId.user(),
			email: Email.parse("ana@example.com"),
			displayName: "Ana",
		},
		{ title: "Ship", brief: "" },
		{ id: defaultOrgId },
	);
	assert.ok(created.ok);
	const { id } = created.delivery;
	const authorId = rooms.peek(id)?.state().members[0]?.id;
	assert.ok(authorId);
	return { id, authorId };
}

function said(authorId: MemberId, body: string): EventBody {
	return {
		kind: "message.posted",
		message: { id: newId.message(), authorId, body, mentions: [] },
	};
}

function later() {
	return Date.now() + 3_600_000;
}

test("a room that opens while the evicted one saves its snapshot keeps its lease", async (t) => {
	const saving = Promise.withResolvers<void>();
	const saved = Promise.withResolvers<void>();
	const { store, rooms, id, authorId } = await opened(t, {
		over: (inner) => ({
			saveRoomSnapshot: async (...args) => {
				saving.resolve();
				await saved.promise;
				return inner.saveRoomSnapshot(...args);
			},
		}),
	});
	const evicting = rooms.evictIdle(later());
	await saving.promise;

	const room = await rooms.activate(id);
	assert.ok(room);
	await room.transaction(async () => {
		saved.resolve();
		assert.equal(await evicting, 1);
		await room.append([said(authorId, "still mine")]);
	});

	assert.equal(await store.latestEventSeq(id), room.state().lastSeq);
});

test("a room is not evicted while a request that has not written yet holds it", async (t) => {
	const { rooms, id, authorId } = await opened(t);

	await rooms.withRoom(id, async (room) => {
		assert.equal(await rooms.evictIdle(later()), 0);
		await room.append([said(authorId, "after a slow start")]);
		assert.equal(rooms.peek(id), room);
	});

	assert.equal(await rooms.evictIdle(later()), 1);
	assert.equal(rooms.activeCount(), 0);
});

test("an evicted room refuses to write beside the room that replaced it", async (t) => {
	const { rooms, id, authorId } = await opened(t);
	const evicted = await rooms.activate(id);
	assert.ok(evicted);
	assert.equal(await rooms.evictIdle(later()), 1);

	await assert.rejects(
		evicted.append([said(authorId, "too late")]),
		StaleRoomLeaseError,
	);
	const written = await rooms.withRoom(id, (room) =>
		room.append([said(authorId, "on time")]),
	);
	assert.equal(written?.length, 1);
});

test("a turn queued behind a lost lease runs on the room that takes over", async (t) => {
	const appending = Promise.withResolvers<void>();
	const lost = Promise.withResolvers<void>();
	const lease = { isTaken: false };
	const { rooms, id, authorId } = await opened(t, {
		over: (inner) => ({
			appendRoomEvents: async (input) => {
				if (lease.isTaken) {
					lease.isTaken = false;
					appending.resolve();
					await lost.promise;
					throw new StaleRoomLeaseError(input.deliveryId, input.epoch);
				}
				return inner.appendRoomEvents(input);
			},
		}),
	});
	const servedBy: Room[] = [];
	function write(body: string, ready: Promise<void>) {
		return rooms.withRoom(id, async (room) => {
			await ready;
			return room.append(() => {
				servedBy.push(room);
				return [said(authorId, body)];
			});
		});
	}
	const second = write("second", appending.promise);
	lease.isTaken = true;
	const first = write("first", Promise.resolve());
	await appending.promise;
	await sleep(20);
	lost.resolve();

	assert.equal((await first)?.length, 1);
	assert.equal((await second)?.length, 1);
	const current = rooms.peek(id);
	assert.ok(current);
	assert.deepEqual(
		servedBy.map((room) => room === current),
		[false, true, true],
	);
});

async function rollBackWhileClosing(
	room: Room,
	authorId: MemberId,
	rooms: Rooms,
) {
	const appended = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<void>();
	const turn = room.transaction(async () => {
		await room.append([said(authorId, "never committed")]);
		appended.resolve();
		await failed.promise;
	});
	const refused = assert.rejects(turn, /rolled back/);
	await appended.promise;
	const closing = rooms.close();
	await Promise.race([closing, sleep(200)]);
	failed.reject(new Error("rolled back"));
	await refused;
	await closing;
}

test("closing during a turn snapshots only what the turn committed", async (t) => {
	const { store, rooms, id, authorId } = await opened(t);
	const room = await rooms.activate(id);
	assert.ok(room);

	await rollBackWhileClosing(room, authorId, rooms);

	const snapshot = await store.roomSnapshot(id);
	assert.equal(snapshot?.seq, await store.latestEventSeq(id));
});

test("closing does not wait for a turn that never ends", async (t) => {
	const { rooms, id } = await opened(t, { closeWaitMs: 20 });
	const started = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	const turn = rooms.withRoom(id, (room) =>
		room.transaction(async () => {
			started.resolve();
			await ended.promise;
		}),
	);
	await started.promise;
	try {
		const outcome = await Promise.race([
			rooms.close().then(() => "closed"),
			sleep(2_000, "still waiting"),
		]);
		assert.equal(outcome, "closed");
	} finally {
		ended.resolve();
		await turn;
	}
});

function joinedAgent(host: "server" | "machine", id: MemberId): EventBody {
	return {
		kind: "member.joined",
		member: {
			id,
			handle: Handle.parse(`claude-${host}`),
			displayName: "Claude",
			kind: "agent",
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				host:
					host === "server"
						? { kind: "server" }
						: {
								kind: "machine",
								machineId: newId.machine(),
								machineName: "laptop",
							},
				permissions: defaultClaudePermissions,
			},
		},
	};
}

function startedRun(agentId: MemberId) {
	const runId = newId.run();
	const events: EventBody[] = [
		{
			kind: "run.queued",
			run: { id: runId, agentId, triggerMessageId: newId.message() },
		},
		{ kind: "run.started", runId },
	];
	return { runId, events };
}

test("a restart logs how many runs it kept and how many it finished", async (t) => {
	const store = await openPostgresStore(await createTestDatabase());
	t.after(() => store.close());
	const before = await openRooms({ store, log: silent, evictSweepMs: 0 });
	const { id } = await createRoom(before);
	const [onServer, onMachine] = [newId.member(), newId.member()];
	const kept = startedRun(onMachine);
	await before.withRoom(id, (room) =>
		room.append([
			joinedAgent("server", onServer),
			joinedAgent("machine", onMachine),
			...startedRun(onServer).events,
			...kept.events,
			{
				kind: "run.waiting",
				runId: kept.runId,
				since: new Date().toISOString(),
				deadline: new Date(Date.now() + 60_000).toISOString(),
			},
		]),
	);
	await before.close();

	const lines: Array<Record<string, unknown>> = [];
	const after = await openRooms({
		store,
		log: createLogger((line) => lines.push(JSON.parse(line))),
		evictSweepMs: 0,
	});
	await after.close();

	const recovered = lines.find((line) => line.event === "runs.recovered");
	const { deliveryId, kept: keptRuns, finished } = recovered ?? {};
	assert.deepEqual(
		{ deliveryId, keptRuns, finished },
		{ deliveryId: id satisfies DeliveryId, keptRuns: 1, finished: 1 },
	);
});
