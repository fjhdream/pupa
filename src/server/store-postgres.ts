import { fileURLToPath } from "node:url";
import type pg from "pg";
import {
	type Database,
	migrate,
	type Sql,
	type Store,
	storeOver,
} from "./store.ts";
import { assertStoredText } from "./stored-text.ts";

const migrationLockKey1 = 1_482_186_561;
const migrationLockKey2 = 2;

export const postgresMigrations = fileURLToPath(
	new URL("./migrations/postgres/", import.meta.url),
);

export const databaseName = (databaseUrl: string) => {
	try {
		const name = new URL(databaseUrl).pathname.replace(/^\//, "");
		return name === "" ? "postgres" : decodeURIComponent(name);
	} catch {
		return "postgres";
	}
};

const sqlOf = (client: pg.Pool | pg.PoolClient | pg.Client): Sql => ({
	query: async (sql, params = []) => {
		const values = [...params];
		assertStoredText(values);
		const result = await client.query(sql, values);
		return { rows: result.rows, changes: result.rowCount ?? 0 };
	},
	script: async (sql) => {
		await client.query(sql);
	},
});

export interface PostgresStoreOptions {
	migrations?: string;
	poolMax?: number;
}

export const openPostgresStore = async (
	databaseUrl: string,
	options: string | PostgresStoreOptions = postgresMigrations,
): Promise<Store> => {
	const migrations =
		typeof options === "string"
			? options
			: (options.migrations ?? postgresMigrations);
	const poolMax =
		typeof options === "string" ? 16 : Math.max(1, options.poolMax ?? 16);
	const { default: postgres } = await import("pg");
	const pool = new postgres.Pool({
		connectionString: databaseUrl,
		max: poolMax,
		application_name: "pupa",
	});
	pool.on("error", () => undefined);

	const bootClient = await pool.connect().catch(async (error: unknown) => {
		await pool.end().catch(() => undefined);
		throw error;
	});
	try {
		await bootClient.query("SELECT pg_advisory_lock($1, $2)", [
			migrationLockKey1,
			migrationLockKey2,
		]);
		try {
			await migrate(sqlOf(bootClient), migrations);
		} finally {
			await bootClient
				.query("SELECT pg_advisory_unlock($1, $2)", [
					migrationLockKey1,
					migrationLockKey2,
				])
				.catch(() => undefined);
		}
	} catch (error) {
		bootClient.release();
		await pool.end().catch(() => undefined);
		throw error;
	}
	bootClient.release();

	const database: Database = {
		...sqlOf(pool),
		hold: async (work) => {
			const client = await pool.connect();
			try {
				return await work(sqlOf(client));
			} finally {
				client.release();
			}
		},
		close: async () => {
			await pool.end().catch(() => undefined);
		},
	};
	const store = storeOver(database);
	await store.backfillReadModels();
	return store;
};
