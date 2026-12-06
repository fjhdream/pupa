import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { defaultOrgId } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { eventually } from "../../testing.ts";

const at = (second: number) =>
	new Date(Date.UTC(2026, 10, 28, 9, 0, second)).toISOString();

const delivery = (title: string, createdAt: string) => ({
	id: newId.delivery(),
	title,
	brief: "",
	ownerId: newId.member(),
	createdAt,
	orgId: defaultOrgId,
});

test("steps from a lease that another gateway reclaims between the read and the write are fenced", async (t) => {
	const url = await createTestDatabase();
	const store = await openPostgresStore(url);
	t.after(() => store.close());
	const gateway = new pg.Client({ connectionString: url });
	await gateway.connect();
	t.after(() => gateway.end());
	const room = delivery("reclaim-race", at(1));
	await store.insertDelivery(room);
	const runId = newId.run();
	await store.insertDurableRun({
		id: runId,
		deliveryId: room.id,
		agentId: newId.member(),
		triggerMessageId: newId.message(),
		hostKind: "server",
		machineId: null,
		machineName: null,
		runner: "claude-code",
		createdAt: at(2),
	});
	assert.equal(
		(await store.claimServerRun("worker-1", at(3), at(30)))?.leaseEpoch,
		1,
	);

	// Another gateway takes the lease and holds the row until it commits.
	await gateway.query("BEGIN");
	await gateway.query(
		"UPDATE durable_runs SET lease_epoch = 2, lease_holder = 'worker-2' WHERE id = $1",
		[runId],
	);
	// The step write reads epoch 1, which is still committed, then waits on
	// the row.
	const recorded = store.recordDurableRunSteps({
		runId,
		epoch: 1,
		batch: 0,
		count: 3,
		maxSteps: 100,
		updatedAt: at(4),
	});
	await eventually(async () => {
		const waiting = await gateway.query<{ count: number }>(
			"SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
		);
		return waiting.rows[0]?.count === 1;
	}, "the step write waits on the reclaim");
	await gateway.query("COMMIT");

	assert.deepEqual(await recorded, { kind: "fenced" });
	const run = await store.durableRun(runId);
	assert.deepEqual(
		{ epoch: run?.leaseEpoch, steps: run?.stepCount },
		{ epoch: 2, steps: 0 },
	);
});
