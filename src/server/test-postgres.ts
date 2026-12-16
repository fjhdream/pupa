import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
let postgresDir: string | undefined;

const readPostmasterPid = (databaseDir: string): number | null => {
	try {
		const firstLine = readFileSync(join(databaseDir, "postmaster.pid"), "utf8")
			.split("\n", 1)[0]
			?.trim();
		if (firstLine === undefined || !/^\d+$/.test(firstLine)) return null;
		const pid = Number(firstLine);
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
};

export const testPostgresInfo = ():
	| { pid: number | null; databaseDir: string }
	| undefined => {
	if (postgres === undefined || postgresDir === undefined) return undefined;
	return {
		pid: readPostmasterPid(postgresDir),
		databaseDir: postgresDir,
	};
};

const startCluster = async (): Promise<string> => {
	const configured = process.env.PUPA_TEST_ADMIN_URL?.trim();
	if (configured) return configured;
	const port = await freePort();
	const databaseDir = mkdtempSync(join(tmpdir(), "pupa-postgres-"));
	postgresDir = databaseDir;
	postgres = new EmbeddedPostgres({
		databaseDir,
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
	try {
		await postgres.initialise();
		await postgres.start();
	} catch (error) {
		await stopTestPostgres().catch(() => undefined);
		throw error;
	}
	return `postgres://pupa:pupa@127.0.0.1:${port}/postgres`;
};

export const stopTestPostgres = async () => {
	const running = postgres;
	const dir = postgresDir;
	postgres = undefined;
	postgresDir = undefined;
	cluster = undefined;
	try {
		await running?.stop();
	} finally {
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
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
		name: "cluster_setup",
		columns: "id, code, created_at",
		identity: false,
	},
	{
		name: "users",
		columns:
			"id, email, display_name, password_hash, is_admin, created_at, row_id",
		identity: true,
	},
	{
		name: "orgs",
		columns: "id, name, created_at",
		identity: false,
	},
	{
		name: "org_members",
		columns: "org_id, user_id, role, created_at",
		identity: false,
	},
	{
		name: "org_capabilities",
		columns: "org_id, capability, granted_at",
		identity: false,
	},
	{
		name: "org_invites",
		columns:
			"token_hash, org_id, email, role, created_by, created_at, expires_at, accepted_at",
		identity: false,
	},
	{
		name: "deliveries",
		columns:
			"id, title, brief, owner_id, created_at, org_id, review_status, latest_edition_number, has_edition_lifecycle, row_id",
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
		name: "client_message_ids",
		columns: "delivery_id, author_id, client_message_id, message_id",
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
			"id, owner_id, name, token_hash, created_at, revoked_at, last_seen_at, row_id, connection_id, contract_version, programs_json, mounts_json, grace_until, hurry",
		identity: true,
	},
	{
		name: "room_leases",
		columns: "delivery_id, holder_id, epoch, expires_at",
		identity: false,
	},
	{
		name: "room_snapshots",
		columns: "delivery_id, seq, state_json, updated_at",
		identity: false,
	},
	{
		name: "room_members",
		columns:
			"delivery_id, member_id, kind, user_id, handle, display_name, role, agent_json, joined_seq",
		identity: false,
	},
	{
		name: "room_image_refs",
		columns: "delivery_id, image_id, message_id, bound_seq",
		identity: false,
	},
	{
		name: "image_claims",
		columns:
			"id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id, sha256",
		identity: false,
	},
	{
		name: "outbox",
		columns:
			"id, topic, delivery_id, payload, created_at, run_id, agent_id, event_seq, claimed_by, claimed_until, processed_at, row_id",
		identity: true,
	},
	{
		name: "durable_runs",
		columns:
			"id, delivery_id, agent_id, trigger_message_id, queued_seq, host_kind, machine_id, machine_name, runner, thinking_json, status, lease_holder, lease_epoch, lease_expires_at, grace_since, grace_deadline, cancel_requested, started_at, dispatched_at, reran_pending, full_restarts, seen_context_json, job_json, next_batch, step_count, created_at, updated_at, row_id",
		identity: true,
	},
	{
		name: "workspaces",
		columns:
			"id, delivery_id, member_id, host_kind, machine_id, backing_kind, mount_name, sync_mode, remote_revision, manifest_json, last_synced_at, created_at, updated_at",
		identity: false,
	},
	{
		name: "workspace_syncs",
		columns:
			"id, workspace_id, delivery_id, machine_id, direction, status, claim_owner, claim_epoch, error_text, requested_by, created_at, updated_at",
		identity: false,
	},
	{
		name: "room_artifacts",
		columns:
			"id, delivery_id, lineage_key, name, version, parent_artifact_id, source_kind, source_json, media_type, bytes, sha256, object_key, created_by, run_id, workspace_id, summary, created_at",
		identity: false,
	},
	{
		name: "delivery_editions",
		columns:
			"id, delivery_id, edition_number, summary, artifact_ids_json, finalized_by, based_on_edition_id, seq, finalized_at",
		identity: false,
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
		for (const table of [...copiedTables].reverse()) {
			await destination.query(`DELETE FROM ${table.name}`);
		}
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
