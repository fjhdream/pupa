import { newId, type OrgId } from "../../packages/contract/src/ids.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import { defaultOrgId, type Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";

export const stores: ReadonlyArray<{
	name: string;
	open(): Promise<{ store: Store; reopen(): Promise<Store> }>;
}> = [
	{
		name: "PostgreSQL",
		open: async () => {
			const url = await createTestDatabase();
			return {
				store: await openPostgresStore(url),
				reopen: () => openPostgresStore(url),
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
