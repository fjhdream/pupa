import { z } from "zod";
import { OrgRole } from "../../../../packages/contract/src/orgs.ts";
import type { Store, StoreSql } from "../../store.ts";
import { defaultOrgId } from "../../store.ts";
import { CountRow, TokenHashRow, UserRow, userColumns } from "./rows.ts";

// The store methods the accounts module calls.
export type AccountsStore = Pick<
	Store,
	| "accountByEmail"
	| "accountById"
	| "activeSetupCodes"
	| "createInitialAdmin"
	| "deleteSession"
	| "deleteSessionsOf"
	| "hasUsers"
	| "insertSession"
	| "replacePasswordHash"
	| "setPasswordHash"
	| "transaction"
	| "userBySession"
	| "users"
	// These read or write tables another module owns.
	| "machinesOf"
	| "revokeMachine"
>;

export const accountsStoreOver = ({
	query,
	one,
	many,
	changed,
	transaction,
}: StoreSql): Pick<
	Store,
	| "ensureSetupCode"
	| "registerSetupCode"
	| "unregisterSetupCode"
	| "activeSetupCodes"
	| "clearSetupCode"
	| "hasUsers"
	| "createInitialAdmin"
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
	ensureSetupCode: async (code, createdAt) => {
		await query(
			"INSERT INTO cluster_setup (id, code, created_at) VALUES ('default', $1, $2) ON CONFLICT (id) DO NOTHING",
			[code, createdAt],
		);
		const stored = await one(
			"SELECT code FROM cluster_setup WHERE id = 'default'",
			[],
			(row) => z.object({ code: z.string() }).parse(row).code,
		);
		return stored ?? code;
	},
	registerSetupCode: async (nodeId, code, createdAt) => {
		await query(
			`INSERT INTO cluster_setup (id, code, created_at)
			VALUES ($1, $2, $3)
			ON CONFLICT (id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at`,
			[nodeId, code, createdAt],
		);
	},
	unregisterSetupCode: async (nodeId) => {
		await query("DELETE FROM cluster_setup WHERE id = $1", [nodeId]);
	},
	activeSetupCodes: async (
		nowIso = new Date().toISOString(),
		ttlMs = 90_000,
	) => {
		const cutoffIso = new Date(Date.parse(nowIso) - ttlMs).toISOString();
		await query("DELETE FROM cluster_setup WHERE created_at <= $1", [
			cutoffIso,
		]);
		return many(
			"SELECT code FROM cluster_setup WHERE created_at > $1",
			[cutoffIso],
			(row) => z.object({ code: z.string() }).parse(row).code,
		);
	},
	clearSetupCode: async () => {
		await query("DELETE FROM cluster_setup");
	},
	hasUsers: async () => {
		const count = CountRow.parse(
			(await query("SELECT CAST(count(*) AS integer) AS count FROM users"))
				.rows[0],
		).count;
		return count > 0;
	},
	createInitialAdmin: (account, createdAt) =>
		transaction("accounts", async () => {
			const inserted = await changed(
				`INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at)
				SELECT $1, $2, $3, $4, $5, $6
				WHERE NOT EXISTS (SELECT 1 FROM users)
				ON CONFLICT DO NOTHING`,
				[
					account.user.id,
					account.user.email,
					account.user.displayName,
					account.passwordHash,
					true,
					createdAt,
				],
			);
			if (inserted) {
				await query("DELETE FROM cluster_setup");
				await query(
					"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, user_id) DO NOTHING",
					[defaultOrgId, account.user.id, OrgRole.enum.owner, createdAt],
				);
			}
			return inserted;
		}),
	insertUser: async (account, createdAt) => {
		await query(
			"INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
			[
				account.user.id,
				account.user.email,
				account.user.displayName,
				account.passwordHash,
				account.user.isAdmin,
				createdAt,
			],
		);
	},
	insertUserIfAbsent: async (account, createdAt, membership) => {
		const inserted = await changed(
			"INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
			[
				account.user.id,
				account.user.email,
				account.user.displayName,
				account.passwordHash,
				account.user.isAdmin,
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
