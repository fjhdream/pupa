import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBody } from "../../packages/contract/src/events.ts";
import { MachineId } from "../../packages/contract/src/ids.ts";
import { emptyRoom, reduceRoom } from "../../packages/contract/src/room.ts";
import { executionWorkspace } from "../../src/runtime/workspace.ts";
import { hashToken } from "../../src/server/modules/accounts/auth.ts";
import { openSqliteStore } from "../../src/server/store-sqlite.ts";
import {
	fixturePresets,
	resolveFixtureProfile,
	seedSqliteFile,
	seedStore,
} from "./bench-fixtures.ts";
import { createBenchRunner } from "./bench-runner.ts";
import { findLeakedSecrets, sanitizeText } from "./sanitize.ts";

test("resolveFixtureProfile applies overrides and rejects unknown presets", () => {
	const custom = resolveFixtureProfile("standard", {
		rooms: 2,
		messagesPerRoom: 30,
	});
	assert.equal(custom.name, "standard");
	assert.equal(custom.rooms, 2);
	assert.equal(custom.messagesPerRoom, 30);
	assert.equal(
		custom.completedRunsPerRoom,
		fixturePresets.standard.completedRunsPerRoom,
	);

	assert.throws(
		() => resolveFixtureProfile("nonexistent"),
		/Unknown fixture profile/,
	);
	assert.throws(
		() => resolveFixtureProfile("standard", { rooms: 0 }),
		/Too small/,
	);
});

test("seedSqliteFile seeds deterministic rooms, valid events, room members, and snapshot plus tail", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-bench-fixtures-"));
	const sqlitePath = join(dir, "pupa.sqlite");
	const machineId = MachineId.parse("mch_0123456789abcdef");

	try {
		const profile = resolveFixtureProfile("standard", {
			rooms: 2,
			messagesPerRoom: 35,
			completedRunsPerRoom: 2,
			stepsPerCompletedRun: 12,
			concurrentAgents: 2,
		});
		const dataset = await seedSqliteFile(sqlitePath, {
			profile,
			machineId,
			machineName: "Test Mac",
		});

		assert.equal(dataset.email, "local@pupa.localhost");
		assert.equal(dataset.sessionToken, "");
		assert.equal(dataset.deliveryIds.length, 2);
		assert.equal(dataset.primaryDeliveryId, dataset.deliveryIds[0]);
		assert.deepEqual(dataset.agentHandles, ["bench1", "bench2"]);
		assert.equal(dataset.eventCountPerRoom, 70);

		const store = await openSqliteStore(sqlitePath);
		try {
			const users = await store.users();
			assert.equal(users.length, 1);
			assert.equal(users[0]?.id, dataset.userId);
			assert.equal(users[0]?.isAdmin, true);

			const deliveries = await store.deliveriesForUser(dataset.userId);
			assert.equal(deliveries.length, 2);
			assert.equal(deliveries[0]?.id, dataset.primaryDeliveryId);

			for (const deliveryId of dataset.deliveryIds) {
				const members = await store.roomMembers(deliveryId);
				assert.equal(members.length, 3);
				const human = members.find((m) => m.kind === "human");
				const agents = members.filter((m) => m.kind === "agent");
				assert.ok(human !== undefined);
				assert.equal(agents.length, 2);
				for (const agent of agents) {
					assert.equal(agent.agent.runner, "claude-code");
					assert.deepEqual(agent.agent.host, {
						kind: "machine",
						machineId,
						machineName: "Test Mac",
					});
				}

				const allEvents = await store.eventsAfter(deliveryId, 0);
				assert.equal(allEvents.length, dataset.eventCountPerRoom);
				for (const event of allEvents) {
					const { deliveryId: _d, seq: _s, at: _a, ...body } = event;
					EventBody.parse(body);
				}

				const snapshot = await store.roomSnapshot(deliveryId);
				assert.ok(snapshot !== undefined);
				assert.equal(snapshot.seq, 50);

				const tail = await store.eventsAfter(deliveryId, snapshot.seq);
				assert.equal(tail.length, 20);

				const fromSnapshot = tail.reduce(reduceRoom, snapshot.state);
				const fromScratch = allEvents.reduce(reduceRoom, emptyRoom);
				assert.equal(fromSnapshot.lastSeq, fromScratch.lastSeq);
				assert.equal(fromSnapshot.members.length, fromScratch.members.length);
				assert.equal(fromSnapshot.items.length, fromScratch.items.length);
				assert.equal(fromSnapshot.runs.size, 2);
				for (const run of fromSnapshot.runs.values()) {
					assert.equal(run.status.kind, "finished");
					assert.equal(run.status.outcome.kind, "succeeded");
					assert.equal(run.steps.length, 12);
				}
			}
		} finally {
			await store.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("seedStore in shared mode creates server-hosted agents and a valid session token", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-bench-shared-"));
	const sqlitePath = join(dir, "shared.sqlite");

	try {
		const store = await openSqliteStore(sqlitePath);
		try {
			const profile = resolveFixtureProfile("standard", {
				rooms: 1,
				messagesPerRoom: 8,
				completedRunsPerRoom: 1,
				stepsPerCompletedRun: 6,
				concurrentAgents: 1,
			});
			const dataset = await seedStore(store, {
				profile,
				mode: "shared",
			});

			assert.equal(dataset.email, "bench@pupa.example");
			assert.match(dataset.sessionToken, /^pss_[A-Za-z0-9_-]{43}$/);
			assert.deepEqual(
				findLeakedSecrets(sanitizeText(dataset.sessionToken)),
				[],
			);

			const authed = await store.userBySession(
				hashToken(dataset.sessionToken as Parameters<typeof hashToken>[0]),
				new Date().toISOString(),
			);
			assert.equal(authed?.id, dataset.userId);

			const members = await store.roomMembers(dataset.primaryDeliveryId);
			const agent = members.find((m) => m.kind === "agent");
			assert.ok(agent !== undefined);
			assert.deepEqual(agent.agent.host, { kind: "server" });
		} finally {
			await store.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createBenchRunner parses prompt overrides, emits paired tool steps, and respects abort", async () => {
	const runner = createBenchRunner({ steps: 10, intervalMs: 0 });
	const emitted: Parameters<Parameters<typeof runner>[1]>[0][] = [];
	const controller = new AbortController();

	const result = await runner(
		{
			prompt:
				"Earlier text steps=99\nRequest to act on:\n@bench1 steps=9 every=0",
			systemPrompt: "bench",
			workspace: executionWorkspace({ rootPath: "/tmp" }),
			model: "claude-opus-5-5",
			signal: controller.signal,
		},
		(step) => emitted.push(step),
	);

	assert.equal(emitted.length, 9);
	assert.match(result.reply, /bench-done: steps=9/);
	assert.match(result.reply, /```ts/);

	const openCalls = new Set<string>();
	for (const step of emitted) {
		if (step.kind === "tool") openCalls.add(step.callId);
		if (step.kind === "tool-result") {
			assert.ok(openCalls.delete(step.callId));
		}
	}
	assert.equal(openCalls.size, 0);

	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(
		() =>
			runner(
				{
					prompt: "Request to act on:\n@bench1 steps=5 interval=10",
					systemPrompt: "bench",
					workspace: executionWorkspace({ rootPath: "/tmp" }),
					model: "claude-opus-5-5",
					signal: aborted.signal,
				},
				() => {},
			),
		{ name: "AbortError" },
	);
});

test("seedSqliteFile handles multi-batch heavy preset cleanly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-bench-heavy-"));
	const sqlitePath = join(dir, "heavy.sqlite");

	try {
		const profile = resolveFixtureProfile("heavy", { rooms: 1 });
		const dataset = await seedSqliteFile(sqlitePath, {
			profile,
		});

		assert.equal(dataset.eventCountPerRoom, 1545);

		const store = await openSqliteStore(sqlitePath);
		try {
			const events = await store.eventsAfter(dataset.primaryDeliveryId, 0);
			assert.equal(events.length, 1545);
			const snapshot = await store.roomSnapshot(dataset.primaryDeliveryId);
			assert.equal(snapshot?.seq, 1500);
			const tail = await store.eventsAfter(dataset.primaryDeliveryId, 1500);
			assert.equal(tail.length, 45);
		} finally {
			await store.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
