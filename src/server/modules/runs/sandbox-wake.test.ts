import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Handle } from "../../../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import { createLogger } from "../../../runtime/log.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import { defaultOrgId, type Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { createDirectoryObjectStore } from "../images/object-store.ts";
import { openRooms } from "../rooms/rooms.ts";
import {
	createDurableRunCoordinator,
	type DurableRunCoordinator,
} from "./durable-runs.ts";

const graceMs = 10_000;
const wakeMs = 60_000;

interface Mention {
	store: Store;
	coordinator: DurableRunCoordinator;
	deliveryId: DeliveryId;
	runId: RunId;
	startedAt: number;
	advance(ms: number): void;
}

async function mentionOffline(
	t: TestContext,
	{ sandbox, sandboxWakeMs }: { sandbox: boolean; sandboxWakeMs?: number },
): Promise<Mention> {
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => t.mock.timers.reset());
	const dir = mkdtempSync(join(tmpdir(), "pupa-sandbox-wake-"));
	const startedAt = Date.parse("2026-12-18T00:00:00.000Z");
	let clock = startedAt;
	const log = createLogger(() => {});
	const store = await openPostgresStore(await createTestDatabase());
	const eventStream = createLocalEventStream({ store });
	const objectStore = createDirectoryObjectStore({
		dataDir: dir,
		sweepIntervalMs: 0,
	});
	const rooms = await openRooms({
		dataDir: dir,
		store,
		log,
		eventStream,
		holderId: "sandbox_wake_test",
		graceMs,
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
		log,
		role: "control",
		graceMs,
		...(sandboxWakeMs === undefined ? {} : { sandboxWakeMs }),
		now: () => clock,
	});
	t.after(async () => {
		await coordinator.shutdown();
		await rooms.close();
		await eventStream.close();
		await objectStore.close();
		await store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	await coordinator.ready();

	const user: User = {
		id: newId.user(),
		email: Email.parse("wake@example.com"),
		displayName: "Wake Tester",
	};
	const at = new Date(clock).toISOString();
	await store.insertUser({ user, passwordHash: "unused" }, at);
	const machine = {
		id: newId.machine(),
		ownerId: user.id,
		name: sandbox ? "云端沙箱" : "Ana 的电脑",
		createdAt: at,
	};
	if (sandbox) {
		await store.insertSandboxMachine(machine, "hash_placeholder");
	} else {
		await store.insertMachine(machine, "hash_member");
	}

	const created = await rooms.create(
		user,
		{ title: "Wake", brief: "" },
		{ id: defaultOrgId },
	);
	if (!created.ok) throw new Error("the delivery was not created");
	const deliveryId = created.delivery.id;
	const agentId = newId.member();
	const messageId = newId.message();
	const runId = newId.run();
	await rooms.withRoom(deliveryId, async (room) => {
		const owner = room.state().members.find((m) => m.kind === "human");
		if (owner === undefined) throw new Error("the room has no owner");
		await room.append([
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
						host: {
							kind: "machine",
							machineId: machine.id,
							machineName: machine.name,
							...(sandbox ? { sandbox: true as const } : {}),
						},
					},
				},
			},
			{
				kind: "message.posted",
				message: {
					id: messageId,
					authorId: owner.id,
					body: "@claude 跑一下",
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
	return {
		store,
		coordinator,
		deliveryId,
		runId,
		startedAt,
		advance: (ms) => {
			clock += ms;
		},
	};
}

async function eventsOfRun({ store, deliveryId, runId }: Mention) {
	const events = await store.eventsAfter(deliveryId, 0);
	return events.flatMap((event) =>
		(event.kind === "run.waiting" || event.kind === "run.finished") &&
		event.runId === runId
			? [event]
			: [],
	);
}

function failedAsOffline(events: Awaited<ReturnType<typeof eventsOfRun>>) {
	const finished = events.find((event) => event.kind === "run.finished");
	return (
		finished?.kind === "run.finished" &&
		finished.outcome.kind === "failed" &&
		finished.outcome.failure.reason === "machine-offline"
	);
}

test("a run on a sleeping sandbox machine waits the wake budget, then fails as machine-offline", async (t) => {
	const mention = await mentionOffline(t, {
		sandbox: true,
		sandboxWakeMs: wakeMs,
	});
	assert.equal(mention.coordinator.sandboxWakeMs, wakeMs);
	const deadline = new Date(mention.startedAt + wakeMs).toISOString();
	assert.deepEqual(
		(await eventsOfRun(mention)).map((event) => event.kind),
		["run.waiting"],
	);
	const waiting = await mention.store.durableRun(mention.runId);
	assert.equal(waiting?.status, "waiting");
	assert.equal(waiting?.graceDeadline, deadline);

	mention.advance(graceMs + 1);
	await mention.coordinator.reconcileOnce();
	assert.equal(
		(await mention.store.durableRun(mention.runId))?.status,
		"waiting",
		"the disconnect grace does not cut the wake short",
	);

	mention.advance(wakeMs - graceMs);
	await mention.coordinator.reconcileOnce();
	assert.ok(failedAsOffline(await eventsOfRun(mention)));
});

test("with no wake budget a run on a sandbox machine fails at once, as before", async (t) => {
	const mention = await mentionOffline(t, { sandbox: true });
	assert.equal(mention.coordinator.sandboxWakeMs, 0);
	const events = await eventsOfRun(mention);
	assert.deepEqual(
		events.map((event) => event.kind),
		["run.finished"],
	);
	assert.ok(failedAsOffline(events));
});

test("the wake budget does not hold a run for a member's own machine", async (t) => {
	const mention = await mentionOffline(t, {
		sandbox: false,
		sandboxWakeMs: wakeMs,
	});
	const events = await eventsOfRun(mention);
	assert.deepEqual(
		events.map((event) => event.kind),
		["run.finished"],
	);
	assert.ok(failedAsOffline(events));
});
