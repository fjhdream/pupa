import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	type Database,
	DatabaseInUseError,
	migrate,
	type Sql,
	type Store,
	storeOver,
} from "./store.ts";

export const sqliteMigrations = fileURLToPath(
	new URL("./migrations/sqlite/", import.meta.url),
);

const sqliteBusy = 5;

const isBusy = (error: unknown) =>
	error instanceof Error && "errcode" in error && error.errcode === sqliteBusy;

// SQLite binds numbers, strings, bytes and null. The shared SQL also binds
// booleans, which SQLite keeps as 1 and 0.
const bindable = (value: unknown) =>
	typeof value === "boolean" ? Number(value) : value;

// A migration that rebuilds a table drops a parent of other tables. With
// foreign keys on, that DROP checks every child row, and the pragma cannot
// change inside a migration's transaction, so keys stay off while migrating
// and each file must leave no row pointing at nothing.
const nothingDangles = async (sql: Sql) => {
	const { rows } = await sql.query(
		"SELECT count(*) AS violations FROM pragma_foreign_key_check",
	);
	const { violations } = z.object({ violations: z.number() }).parse(rows[0]);
	if (violations > 0) {
		throw new Error(
			`The migration left ${violations} rows pointing at nothing.`,
		);
	}
};

// One SQLite file, opened by this process alone. Exclusive locking holds the
// file's lock from opening until close, so a second Pupa on the same data
// folder fails to open it instead of sharing it; the lock lives as long as
// the process and cannot be lost while it runs.
export const openSqliteStore = async (
	file: string,
	migrations = sqliteMigrations,
): Promise<Store> => {
	mkdirSync(dirname(file), { recursive: true });
	const db = new DatabaseSync(file);
	try {
		db.exec("PRAGMA locking_mode = EXCLUSIVE");
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("BEGIN EXCLUSIVE; COMMIT");
		db.exec("PRAGMA foreign_keys = OFF");
		db.exec("PRAGMA busy_timeout = 5000");
	} catch (error) {
		db.close();
		if (isBusy(error)) throw new DatabaseInUseError(file);
		throw error;
	}

	const statements = new Map<string, StatementSync>();
	const prepared = (sql: string) => {
		const known = statements.get(sql);
		if (known !== undefined) return known;
		const statement = db.prepare(sql.replace(/\$(\d+)/g, "?$1"));
		statements.set(sql, statement);
		return statement;
	};

	const sql: Sql = {
		query: async (text, params = []) => {
			const statement = prepared(text);
			const values = params.map(bindable) as Parameters<StatementSync["run"]>;
			if (statement.columns().length > 0) {
				const rows = statement.all(...values);
				return { rows, changes: rows.length };
			}
			return { rows: [], changes: Number(statement.run(...values).changes) };
		},
		script: async (text) => {
			db.exec(text);
		},
	};

	try {
		await migrate(sql, migrations, nothingDangles);
		db.exec("PRAGMA foreign_keys = ON");
	} catch (error) {
		db.close();
		throw error;
	}

	let tail: Promise<void> = Promise.resolve();
	const serial = <T>(work: () => Promise<T>): Promise<T> => {
		const run = tail.then(work);
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const database: Database = {
		query: (text, params) => serial(() => sql.query(text, params)),
		script: (text) => serial(() => sql.script(text)),
		hold: (work) => serial(() => work(sql)),
		close: async () => {
			if (db.isOpen) db.close();
		},
	};
	const store = storeOver(database);
	await store.backfillReadModels();
	return store;
};
