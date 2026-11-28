import { fileURLToPath } from "node:url";
import pg from "pg";
import {
	type Database,
	DatabaseInUseError,
	migrate,
	type Sql,
	type Store,
	storeOver,
} from "./store.ts";

// Rooms, the run scheduler, and machine connections live in this process.
// The lock is held on a dedicated connection until the process exits, so a
// second server cannot share the database and diverge from that memory.
const advisoryLockKey1 = 1_482_186_561;
const advisoryLockKey2 = 1;

const migrations = fileURLToPath(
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
		const result = await client.query(sql, [...params]);
		return { rows: result.rows, changes: result.rowCount ?? 0 };
	},
	script: async (sql) => {
		await client.query(sql);
	},
});

export const openPostgresStore = async (
	databaseUrl: string,
	options?: { onLockLost?: () => void },
): Promise<Store> => {
	const pool = new pg.Pool({
		connectionString: databaseUrl,
		max: 10,
		application_name: "pupa",
	});
	pool.on("error", () => undefined);
	const lock = new pg.Client({
		connectionString: databaseUrl,
		application_name: "pupa-lock",
	});
	const release = async () => {
		await lock.end().catch(() => undefined);
		await pool.end().catch(() => undefined);
	};
	try {
		await lock.connect();
		const locked = await lock.query<{ locked: boolean }>(
			"SELECT pg_try_advisory_lock($1, $2) AS locked",
			[advisoryLockKey1, advisoryLockKey2],
		);
		if (locked.rows[0]?.locked !== true) {
			throw new DatabaseInUseError(databaseName(databaseUrl));
		}
		await migrate(sqlOf(lock), migrations);
	} catch (error) {
		await release();
		throw error;
	}

	let closed = false;
	let lockLost = false;
	const noteLockLost = () => {
		if (closed || lockLost) return;
		lockLost = true;
		queueMicrotask(() => {
			options?.onLockLost?.();
		});
	};
	lock.on("error", noteLockLost);
	lock.on("end", noteLockLost);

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
		lockLost: () => lockLost,
		close: async () => {
			closed = true;
			await release();
		},
	};
	return storeOver(database);
};
