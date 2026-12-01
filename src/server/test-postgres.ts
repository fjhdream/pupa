import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { openPostgresStore } from "./store-postgres.ts";

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === "object" && address !== null
					? resolve(address.port)
					: reject(new Error("Could not find a free port.")),
			);
		});
	});

let cluster: Promise<string> | undefined;
let postgres: EmbeddedPostgres | undefined;

const startCluster = async (): Promise<string> => {
	const configured = process.env.PUPA_TEST_ADMIN_URL?.trim();
	if (configured) return configured;
	const port = await freePort();
	postgres = new EmbeddedPostgres({
		databaseDir: mkdtempSync(join(tmpdir(), "pupa-postgres-")),
		user: "pupa",
		password: "pupa",
		port,
		persistent: false,
		autoRehydrateSymlinks: true,
		initdbFlags: ["--locale=C", "--encoding=UTF8"],
		postgresFlags: [
			"-c",
			"max_connections=300",
			"-c",
			"fsync=off",
			"-c",
			"synchronous_commit=off",
			"-c",
			"full_page_writes=off",
		],
		onLog: () => undefined,
		onError: () => undefined,
	});
	await postgres.initialise();
	await postgres.start();
	return `postgres://pupa:pupa@127.0.0.1:${port}/postgres`;
};

export const stopTestPostgres = async () => {
	const running = postgres;
	postgres = undefined;
	cluster = undefined;
	await running?.stop();
};

export const testAdminUrl = (): Promise<string> => {
	cluster ??= startCluster();
	return cluster;
};

export const createTestDatabase = async (): Promise<string> => {
	const admin = await testAdminUrl();
	const name = `t_${randomBytes(8).toString("hex")}`;
	const client = new pg.Client({ connectionString: admin });
	await client.connect();
	try {
		await client.query(`CREATE DATABASE ${name}`);
	} finally {
		await client.end();
	}
	const url = new URL(admin);
	url.pathname = `/${name}`;
	return url.toString();
};

const copiedTables = [
	{
		name: "users",
		columns:
			"id, email, display_name, password_hash, is_admin, created_at, row_id",
		identity: true,
	},
	{
		name: "deliveries",
		columns: "id, title, brief, workspace_dir, owner_id, created_at, row_id",
		identity: true,
	},
	{
		name: "sessions",
		columns: "token_hash, user_id, created_at, expires_at",
		identity: false,
	},
	{
		name: "events",
		columns: "delivery_id, seq, at, payload",
		identity: false,
	},
	{
		name: "invites",
		columns:
			"token_hash, delivery_id, email, created_by, created_at, expires_at, accepted_at",
		identity: false,
	},
	{
		name: "machines",
		columns:
			"id, owner_id, name, token_hash, created_at, revoked_at, last_seen_at, row_id",
		identity: true,
	},
] as const;

export const cloneDatabase = async (sourceUrl: string): Promise<string> => {
	const target = await createTestDatabase();
	const prepared = await openPostgresStore(target);
	await prepared.close();
	const source = new pg.Client({ connectionString: sourceUrl });
	const destination = new pg.Client({ connectionString: target });
	await source.connect();
	await destination.connect();
	try {
		await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
		await destination.query("BEGIN");
		for (const table of copiedTables) {
			const rows = await source.query<Record<string, unknown>>(
				`SELECT ${table.columns} FROM ${table.name}`,
			);
			const names = table.columns.split(", ");
			for (const row of rows.rows) {
				const values = names.map((column) => row[column]);
				const placeholders = values
					.map((_, index) => `$${index + 1}`)
					.join(", ");
				await destination.query(
					`INSERT INTO ${table.name} (${table.columns}) ${table.identity ? "OVERRIDING SYSTEM VALUE" : ""} VALUES (${placeholders})`,
					values,
				);
			}
			if (table.identity) {
				await destination.query(
					`SELECT setval(pg_get_serial_sequence('${table.name}', 'row_id'), COALESCE((SELECT max(row_id) FROM ${table.name}), 1))`,
				);
			}
		}
		await destination.query("COMMIT");
		await source.query("COMMIT");
	} catch (error) {
		await destination.query("ROLLBACK").catch(() => undefined);
		await source.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		await source.end();
		await destination.end();
	}
	return target;
};

// Locks the events table in SHARE mode, so the server's next insert into it
// waits until release while reads, a clone included, go on.
export const holdEvents = async (databaseUrl: string) => {
	const holder = new pg.Client({ connectionString: databaseUrl });
	const watcher = new pg.Client({ connectionString: databaseUrl });
	await holder.connect();
	await watcher.connect();
	await holder.query("BEGIN");
	await holder.query("LOCK TABLE events IN SHARE MODE");
	return {
		blocking: async () =>
			(
				await watcher.query(
					"SELECT 1 FROM pg_locks JOIN pg_class ON pg_class.oid = pg_locks.relation WHERE pg_class.relname = 'events' AND NOT pg_locks.granted",
				)
			).rows.length > 0,
		release: async () => {
			await holder.query("ROLLBACK");
			await holder.end();
			await watcher.end();
		},
	};
};

// How many stored events hold this text in their payload.
export const storedEventsWith = async (databaseUrl: string, text: string) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		return (
			await client.query("SELECT 1 FROM events WHERE payload LIKE $1", [
				`%${text}%`,
			])
		).rows.length;
	} finally {
		await client.end();
	}
};
