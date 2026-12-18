import assert from "node:assert/strict";
import { copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { newId } from "../../packages/contract/src/ids.ts";
import { machinePaths } from "../../packages/contract/src/machine-api.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { hashToken, newToken } from "./modules/accounts/index.ts";
import { openPostgresStore, postgresMigrations } from "./store-postgres.ts";
import { at, person } from "./store-test-helpers.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { clientFor, startPupa, tempDir } from "./testing.ts";

function previousMigrations() {
	const previous = tempDir();
	for (const file of readdirSync(postgresMigrations)) {
		if (Number(file.split("_")[0]) < 18) {
			copyFileSync(join(postgresMigrations, file), join(previous, file));
		}
	}
	return previous;
}

test("an unknown migration stops the upgrade before touching machine credentials", async (t) => {
	const databaseUrl = await createTestDatabase();
	const store = await openPostgresStore(databaseUrl, previousMigrations());
	await store.close();
	const raw = new pg.Client({ connectionString: databaseUrl });
	await raw.connect();
	t.after(() => raw.end());
	await raw.query(
		"INSERT INTO schema_migrations (version, applied_at) VALUES (9999, $1)",
		[at(1)],
	);
	await assert.rejects(
		openPostgresStore(databaseUrl),
		/Unknown database migration 9999/,
	);
	await raw.query("SELECT tailscale_binding_mode FROM machines LIMIT 0");
});

test("upgrading revokes node-bound and pending machine tokens without removing machines or changing ordinary tokens", async (t) => {
	const databaseUrl = await createTestDatabase();
	const store = await openPostgresStore(databaseUrl, previousMigrations());
	const raw = new pg.Client({ connectionString: databaseUrl });
	await raw.connect();
	t.after(() => raw.end());
	const owner = person("ana");
	const cases = [
		{ name: "plain", mode: null, node: null, status: 200 },
		{ name: "disabled", mode: "off", node: null, status: 200 },
		{ name: "manual", mode: "manual", node: "node-a", status: 401 },
		{ name: "bound", mode: "tofu", node: "node-b", status: 401 },
		{ name: "pending", mode: "tofu", node: null, status: 401 },
		{ name: "incomplete", mode: null, node: "node-c", status: 401 },
		{ name: "revoked", mode: "manual", node: "node-d", status: 401 },
	].map((row) => ({ ...row, token: newToken.machine() }));
	try {
		await store.insertUser(owner, at(1));
		for (const { name, mode, node, token } of cases) {
			const id = newId.machine();
			await store.insertMachine(
				{ id, name, ownerId: owner.user.id, createdAt: at(2) },
				hashToken(token),
			);
			await raw.query(
				"UPDATE machines SET tailscale_binding_mode = $2, tailscale_stable_id = $3, connection_id = $4 WHERE id = $1",
				[id, mode, node, newId.machineConnection()],
			);
			if (name === "revoked") {
				await store.revokeMachine(id, owner.user.id, at(3));
			}
		}
	} finally {
		await store.close();
	}

	const pupa = await startPupa({ databaseUrl });
	t.after(() => pupa.close());
	for (const { name, token, status } of cases) {
		const response = await clientFor(pupa.app).post(
			machinePaths.hurry,
			{},
			{
				authorization: `Bearer ${token}`,
				[contractHeader]: contractVersion.machine,
			},
		);
		assert.equal(response.status, status, name);
		const { rows } = await raw.query(
			"SELECT revoked_at, connection_id FROM machines WHERE name = $1",
			[name],
		);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].revoked_at === null, status === 200);
		assert.equal(rows[0].connection_id === null, status === 401);
		if (name === "revoked") assert.equal(rows[0].revoked_at, at(3));
	}
});
