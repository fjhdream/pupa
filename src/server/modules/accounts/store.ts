import type { Store, StoreSql } from "../../store.ts";
import { TokenHashRow, UserRow, userColumns } from "./rows.ts";

export type AccountsStore = Pick<
	Store,
	| "accountByEmail"
	| "accountById"
	| "deleteSession"
	| "deleteSessionsOf"
	| "insertSession"
	| "replacePasswordHash"
	| "setPasswordHash"
	| "transaction"
	| "userBySession"
	| "users"
	| "machinesOf"
	| "revokeMachine"
>;

export const accountsStoreOver = ({
	query,
	one,
	many,
	changed,
}: StoreSql): Pick<
	Store,
	| "insertUser"
	| "insertUserIfAbsent"
	| "accountByEmail"
	| "accountById"
	| "users"
	| "setPasswordHash"
	| "replacePasswordHash"
	| "insertSession"
	| "userBySession"
	| "deleteSession"
	| "deleteSessionsOf"
> => ({
	insertUser: async (account, createdAt) => {
		await query(
			"INSERT INTO users (id, email, display_name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)",
			[
				account.user.id,
				account.user.email,
				account.user.displayName,
				account.passwordHash,
				createdAt,
			],
		);
	},
	insertUserIfAbsent: async (account, createdAt, membership) => {
		const inserted = await changed(
			"INSERT INTO users (id, email, display_name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
			[
				account.user.id,
				account.user.email,
				account.user.displayName,
				account.passwordHash,
				createdAt,
			],
		);
		if (inserted && membership !== undefined) {
			await query(
				"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4)",
				[membership.orgId, account.user.id, membership.role, createdAt],
			);
		}
		return inserted;
	},
	accountByEmail: (email) =>
		one(`SELECT ${userColumns} FROM users WHERE email = $1`, [email], (row) =>
			UserRow.parse(row),
		),
	accountById: (id) =>
		one(`SELECT ${userColumns} FROM users WHERE id = $1`, [id], (row) =>
			UserRow.parse(row),
		),
	users: async () =>
		(
			await many(
				`SELECT ${userColumns} FROM users ORDER BY users.created_at, users.row_id`,
				[],
				(row) => UserRow.parse(row),
			)
		).map((account) => account.user),
	setPasswordHash: async (id, passwordHash) => {
		await query("UPDATE users SET password_hash = $1 WHERE id = $2", [
			passwordHash,
			id,
		]);
	},
	replacePasswordHash: (id, verified, next) =>
		changed(
			"UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3",
			[next, id, verified],
		),
	insertSession: async (session) => {
		await query(
			"INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)",
			[session.tokenHash, session.userId, session.createdAt, session.expiresAt],
		);
	},
	userBySession: async (tokenHash, now) => {
		const account = await one(
			`SELECT ${userColumns} FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = $1 AND sessions.expires_at > $2`,
			[tokenHash, now],
			(row) => UserRow.parse(row),
		);
		return account?.user;
	},
	deleteSession: async (tokenHash) => {
		await query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
	},
	deleteSessionsOf: (userId, keep) =>
		many(
			"DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2 RETURNING token_hash",
			[userId, keep],
			(row) => TokenHashRow.parse(row).token_hash,
		),
});
