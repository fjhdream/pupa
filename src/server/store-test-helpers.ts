import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { newId, type OrgId } from "../../packages/contract/src/ids.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import { defaultOrgId, type Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import { createTestDatabase } from "./test-postgres.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
export const sqliteFile = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-store-"));
	tempDirs.push(dir);
	return join(dir, "pupa.sqlite");
};

// Each store the server can run on. The same behaviors hold for both.
export const stores: ReadonlyArray<{
	name: string;
	connections: "pool" | "one";
	open(): Promise<{ store: Store; reopen(): Promise<Store> }>;
}> = [
	{
		name: "PostgreSQL",
		connections: "pool",
		open: async () => {
			const url = await createTestDatabase();
			return {
				store: await openPostgresStore(url),
				reopen: () => openPostgresStore(url),
			};
		},
	},
	{
		name: "SQLite",
		connections: "one",
		open: async () => {
			const file = sqliteFile();
			return {
				store: await openSqliteStore(file),
				reopen: () => openSqliteStore(file),
			};
		},
	},
];

export const at = (second: number) =>
	new Date(Date.UTC(2026, 10, 28, 9, 0, second)).toISOString();

export const person = (
	name: string,
	isAdmin = false,
): { user: User; passwordHash: string } => ({
	user: {
		id: newId.user(),
		email: Email.parse(`${name}@example.com`),
		displayName: name,
		isAdmin,
	},
	passwordHash: `hash-of-${name}`,
});

export const delivery = (
	title: string,
	createdAt: string,
	orgId: OrgId = defaultOrgId,
) => ({
	id: newId.delivery(),
	title,
	brief: "",
	ownerId: newId.member(),
	createdAt,
	orgId,
});
