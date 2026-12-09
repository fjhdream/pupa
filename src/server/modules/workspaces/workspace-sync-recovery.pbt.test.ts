import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import {
	newId,
	type WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import {
	DisplayName,
	Email,
} from "../../../../packages/contract/src/web-api.ts";
import { defaultOrgId, type Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { openSqliteStore } from "../../store-sqlite.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { tempDir } from "../../testing.ts";

const t0 = Date.parse("2026-12-09T00:00:00.000Z");
const ttl = 30_000;
const iso = (ms: number) => new Date(ms).toISOString();

type RowPlan = { direction: "pull" | "push" | "both"; stale: boolean };

type Harness = {
	store: Store;
	corruptRunning: (
		rows: ReadonlyArray<{ id: WorkspaceSyncId; updatedAt: string }>,
	) => Promise<Store>;
};

const seedWorkspace = async (store: Store) => {
	const uId = newId.user();
	const dId = newId.delivery();
	const mId = newId.member();
	const wsId = newId.workspace();
	await store.insertUser(
		{
			user: {
				id: uId,
				email: Email.parse(`${uId}@pbt.test`),
				displayName: DisplayName.parse("Recovery"),
				isAdmin: false,
			},
			passwordHash: "x",
		},
		iso(t0),
	);
	await store.insertDelivery({
		id: dId,
		orgId: defaultOrgId,
		title: "Dup stale recovery",
		brief: "",
		ownerId: mId,
		createdAt: iso(t0),
	});
	await store.insertWorkspace({
		id: wsId,
		deliveryId: dId,
		memberId: mId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		createdAt: iso(t0),
		updatedAt: iso(t0),
	});
	return { dId, mId, wsId };
};

const verifyDuplicateRecovery = async (
	harness: Harness,
	plans: readonly RowPlan[],
) => {
	let store = harness.store;
	const fx = await seedWorkspace(store);
	const staleIso = iso(t0 + 1_000);
	const freshUpdatedAt = iso(t0 + 5_000);
	const created: Array<{
		id: WorkspaceSyncId;
		stale: boolean;
		updatedAt: string;
	}> = [];
	for (let i = 0; i < plans.length; i += 1) {
		const plan = plans[i];
		if (plan === undefined) continue;
		const row = await store.enqueueWorkspaceSync({
			id: newId.workspaceSync(),
			workspaceId: fx.wsId,
			deliveryId: fx.dId,
			machineId: null,
			direction: plan.direction,
			requestedBy: fx.mId,
			createdAt: iso(t0 + i),
		});
		created.push({
			id: row.id,
			stale: plan.stale,
			updatedAt: plan.stale ? iso(t0) : freshUpdatedAt,
		});
	}
	store = await harness.corruptRunning(created);
	harness.store = store;

	const at1 = iso(t0 + ttl + 1_000);
	const claimed1 = (
		await store.claimPendingServerWorkspaceSyncs("worker-a", at1, staleIso)
	).filter((r) => r.workspaceId === fx.wsId);

	const freshRows = created.filter((r) => !r.stale);
	const staleRows = created.filter((r) => r.stale);
	const completed = new Set<WorkspaceSyncId>();

	if (freshRows.length === 0) {
		// All pre-existing running rows were stale: oldest is reclaimed (epoch 2),
		// all others are demoted to pending with incremented epochs (fencing old holders).
		const first = staleRows[0];
		assert.ok(first !== undefined);
		assert.deepEqual(
			claimed1.map((r) => [r.id, r.claimEpoch]),
			[[first.id, 2]],
		);
		for (const other of staleRows.slice(1)) {
			assert.equal(
				await store.renewServerWorkspaceSync({
					syncId: other.id,
					claimOwner: "old-a",
					claimEpoch: 1,
					updatedAt: at1,
				}),
				undefined,
			);
			const row = await store.workspaceSync(other.id);
			assert.equal(row?.status, "pending");
			assert.equal(row?.claimOwner, null);
			assert.equal(row?.claimEpoch, 2);
		}
		await store.completeServerWorkspaceSync({
			syncId: first.id,
			claimOwner: "worker-a",
			claimEpoch: 2,
			ok: true,
			updatedAt: iso(t0 + ttl + 2_000),
		});
		completed.add(first.id);
	} else {
		// One fresh running row coexisted with stale running rows: stale rows are
		// immediately demoted & fenced while the fresh row keeps running undisturbed.
		assert.deepEqual(claimed1, []);
		for (const s of staleRows) {
			assert.equal(
				await store.renewServerWorkspaceSync({
					syncId: s.id,
					claimOwner: "old-a",
					claimEpoch: 1,
					updatedAt: at1,
				}),
				undefined,
			);
			const row = await store.workspaceSync(s.id);
			assert.equal(row?.status, "pending");
			assert.equal(row?.claimEpoch, 2);
		}
		for (const f of freshRows) {
			const done = await store.completeServerWorkspaceSync({
				syncId: f.id,
				claimOwner: "old-a",
				claimEpoch: 1,
				ok: true,
				updatedAt: iso(t0 + ttl + 2_000),
			});
			assert.equal(done?.status, "completed");
			completed.add(f.id);
		}
	}

	// Drain all remaining syncs one at a time without deadlock.
	let step = 3;
	while (completed.size < created.length) {
		const next = (
			await store.claimPendingServerWorkspaceSyncs(
				"worker-b",
				iso(t0 + ttl + step * 1_000),
				staleIso,
			)
		).filter((r) => r.workspaceId === fx.wsId);
		assert.equal(next.length, 1, "remaining syncs must drain without deadlock");
		const cur = next[0];
		assert.ok(cur !== undefined && !completed.has(cur.id));
		assert.ok(cur.claimEpoch >= 3);
		const done = await store.completeServerWorkspaceSync({
			syncId: cur.id,
			claimOwner: "worker-b",
			claimEpoch: cur.claimEpoch,
			ok: true,
			updatedAt: iso(t0 + ttl + step * 1_000 + 500),
		});
		assert.equal(done?.status, "completed");
		completed.add(cur.id);
		step += 1;
	}
	assert.equal(completed.size, created.length);
};

const arbDupPlans: fc.Arbitrary<RowPlan[]> = fc
	.tuple(
		fc.array(
			fc.constantFrom("pull" as const, "push" as const, "both" as const),
			{
				minLength: 2,
				maxLength: 4,
			},
		),
		fc.integer({ min: -1, max: 3 }),
	)
	.map(([dirs, freshIdx]) =>
		dirs.map((direction, i) => ({
			direction,
			stale: freshIdx < 0 || i !== freshIdx % dirs.length,
		})),
	);

test("PBT: pre-existing duplicate running server syncs fence and drain without deadlock (SQLite)", async () => {
	const dir = tempDir();
	const dbPath = join(dir, "dup-recovery.sqlite");
	const harness: Harness = {
		store: await openSqliteStore(dbPath),
		corruptRunning: async (rows) => {
			await harness.store.close();
			const raw = new DatabaseSync(dbPath);
			const stmt = raw.prepare(
				"UPDATE workspace_syncs SET status='running', claim_owner='old-a', claim_epoch=1, updated_at=? WHERE id=?",
			);
			for (const r of rows) stmt.run(r.updatedAt, r.id);
			raw.close();
			return openSqliteStore(dbPath);
		},
	};
	try {
		await fc.assert(
			fc.asyncProperty(arbDupPlans, (plans) =>
				verifyDuplicateRecovery(harness, plans),
			),
			pbtOptions<[RowPlan[]]>("workspace-sync.dup-recovery.sqlite", {
				runs: 25,
				examples: [
					[
						[
							{ direction: "pull", stale: true },
							{ direction: "push", stale: true },
						],
					],
					[
						[
							{ direction: "pull", stale: false },
							{ direction: "push", stale: true },
						],
					],
				],
			}),
		);
	} finally {
		await harness.store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PBT: pre-existing duplicate running server syncs fence and drain without deadlock (PostgreSQL)", async (ctx) => {
	if (!process.env.PUPA_TEST_ADMIN_URL?.trim())
		return ctx.skip("PUPA_TEST_ADMIN_URL not set");
	const url = await createTestDatabase();
	const pool = new pg.Pool({ connectionString: url });
	const harness: Harness = {
		store: await openPostgresStore(url),
		corruptRunning: async (rows) => {
			for (const r of rows) {
				await pool.query(
					"UPDATE workspace_syncs SET status='running', claim_owner='old-a', claim_epoch=1, updated_at=$1 WHERE id=$2",
					[r.updatedAt, r.id],
				);
			}
			return harness.store;
		},
	};
	try {
		await fc.assert(
			fc.asyncProperty(arbDupPlans, (plans) =>
				verifyDuplicateRecovery(harness, plans),
			),
			pbtOptions<[RowPlan[]]>("workspace-sync.dup-recovery.postgres", {
				runs: 15,
				examples: [
					[
						[
							{ direction: "pull", stale: true },
							{ direction: "push", stale: true },
						],
					],
					[
						[
							{ direction: "pull", stale: false },
							{ direction: "push", stale: true },
						],
					],
				],
			}),
		);
	} finally {
		await harness.store.close();
		await pool.end();
	}
});
