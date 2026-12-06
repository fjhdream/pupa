import { z } from "zod";
import { UserId } from "../../../../packages/contract/src/ids.ts";
import type { User } from "../../../../packages/contract/src/web-api.ts";
import {
	DisplayName,
	Email,
} from "../../../../packages/contract/src/web-api.ts";
import { SqlBoolean } from "../../sql-values.ts";
export type Account = { user: User; passwordHash: string };

export const UserRow = z
	.object({
		id: UserId,
		email: Email,
		display_name: DisplayName,
		password_hash: z.string(),
		is_admin: SqlBoolean,
	})
	.transform(
		(row): Account => ({
			user: {
				id: row.id,
				email: row.email,
				displayName: row.display_name,
				isAdmin: row.is_admin,
			},
			passwordHash: row.password_hash,
		}),
	);

export const TokenHashRow = z.object({ token_hash: z.string() });

export const CountRow = z.object({ count: z.number() });

export const userColumns =
	"users.id, users.email, users.display_name, users.password_hash, users.is_admin";
