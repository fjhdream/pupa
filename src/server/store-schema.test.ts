import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import pg from "pg";
import { z } from "zod";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import { createTestDatabase } from "./test-postgres.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// What the store relies on in a schema: each table's columns and whether
// they may be empty, which column sets are unique, and which columns point
// at which. row_id differs by design: an identity column in PostgreSQL and
// the table's own rowid in SQLite. Both only order rows.
type Shape = Record<
	string,
	{
		columns: Record<string, "null" | "not null">;
		unique: string[];
		references: string[];
	}
>;

const tracked = (column: string) => column !== "row_id";

const shape = (
	rows: {
		table: string;
		columns: { name: string; notNull: boolean }[];
		unique: string[][];
		references: { from: string; table: string; to: string }[];
	}[],
): Shape =>
	Object.fromEntries(
		rows
			.filter(({ table }) => table !== "schema_migrations")
			.map(({ table, columns, unique, references }) => [
				table,
				{
					columns: Object.fromEntries(
						columns
							.filter(({ name }) => tracked(name))
							.map(({ name, notNull }) => [
								name,
								notNull ? "not null" : "null",
							]),
					),
					unique: [
						...new Set(
							unique
								.filter((key) => key.every(tracked))
								.map((key) => [...key].sort().join("+")),
						),
					].sort(),
					references: references
						.map(({ from, table: target, to }) => `${from}->${target}.${to}`)
						.sort(),
				},
			]),
	);

const Name = z.object({ name: z.string() });

const postgresShape = async (): Promise<Shape> => {
	const url = await createTestDatabase();
	await (await openPostgresStore(url)).close();
	const client = new pg.Client({ connectionString: url });
	await client.connect();
	try {
		const tables = (
			await client.query(
				"SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'",
			)
		).rows.map((row) => Name.parse(row).name);
		const Column = z.object({ name: z.string(), nullable: z.string() });
		const Key = z.object({ columns: z.array(z.string()) });
		const Reference = z.object({
			from: z.string(),
			table: z.string(),
			to: z.string(),
		});
		return shape(
			await Promise.all(
				tables.map(async (table) => ({
					table,
					columns: (
						await client.query(
							"SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
							[table],
						)
					).rows.map((row) => {
						const column = Column.parse(row);
						return { name: column.name, notNull: column.nullable === "NO" };
					}),
					unique: (
						await client.query(
							"SELECT array_agg(a.attname::text ORDER BY a.attname) AS columns FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = $1::regclass AND i.indisunique GROUP BY i.indexrelid",
							[table],
						)
					).rows.map((row) => Key.parse(row).columns),
					references: (
						await client.query(
							"SELECT kcu.column_name AS from, ccu.table_name AS table, ccu.column_name AS to FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = $1",
							[table],
						)
					).rows.map((row) => Reference.parse(row)),
				})),
			),
		);
	} finally {
		await client.end();
	}
};

const sqliteShape = async (): Promise<Shape> => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-schema-"));
	tempDirs.push(dir);
	const file = join(dir, "pupa.sqlite");
	await (await openSqliteStore(file)).close();
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const tables = db
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
			)
			.all()
			.map((row) => Name.parse(row).name);
		const Column = z.object({
			name: z.string(),
			notnull: z.number(),
			pk: z.number(),
		});
		const Index = z.object({ name: z.string(), unique: z.number() });
		const Reference = z.object({
			from: z.string(),
			table: z.string(),
			to: z.string(),
		});
		return shape(
			tables.map((table) => {
				const columns = db
					.prepare(`PRAGMA table_info(${table})`)
					.all()
					.map((row) => Column.parse(row));
				const primary = columns
					.filter(({ pk }) => pk > 0)
					.map(({ name }) => name);
				return {
					table,
					columns: columns.map(({ name, notnull, pk }) => ({
						name,
						notNull: notnull === 1 || pk > 0,
					})),
					unique: [
						...(primary.length > 0 ? [primary] : []),
						...db
							.prepare(`PRAGMA index_list(${table})`)
							.all()
							.map((row) => Index.parse(row))
							.filter(({ unique }) => unique === 1)
							.map(({ name }) =>
								db
									.prepare(`PRAGMA index_info(${name})`)
									.all()
									.map((row) => Name.parse(row).name),
							),
					],
					references: db
						.prepare(`PRAGMA foreign_key_list(${table})`)
						.all()
						.map((row) => Reference.parse(row)),
				};
			}),
		);
	} finally {
		db.close();
	}
};

test("the SQLite schema matches the PostgreSQL one, row_id aside", async () => {
	assert.deepEqual(await sqliteShape(), await postgresShape());
});
