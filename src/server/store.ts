import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { z } from "zod";
import {
	EventEnvelope,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MachineId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import {
	Delivery,
	DisplayName,
	Email,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { readStoredEvent } from "./stored-event.ts";

// Rooms, the run scheduler, and machine connections live in this process.
// The lock is held on a dedicated connection until the process exits, so a
// second server cannot share the database and diverge from that memory.
const advisoryLockKey1 = 1_482_186_561;
const advisoryLockKey2 = 1;

const migrationsDir = fileURLToPath(new URL("./migrations/", import.meta.url));

export type Account = { user: User; passwordHash: string };

export type Invite = {
	tokenHash: string;
	deliveryId: DeliveryId;
	deliveryTitle: string;
	email: Email;
	inviterName: string;
	createdAt: string;
	expiresAt: string;
	acceptedAt: string | null;
};

export const DeliveryRecord = Delivery.extend({
	workspaceDir: z.string().min(1),
});
export type DeliveryRecord = z.infer<typeof DeliveryRecord>;

export type MachineRecord = {
	id: MachineId;
	ownerId: UserId;
	name: string;
	createdAt: string;
};

const UserRow = z
	.object({
		id: UserId,
		email: Email,
		display_name: DisplayName,
		password_hash: z.string(),
		is_admin: z.boolean(),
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

const DeliveryRow = z
	.object({
		id: z.string(),
		title: z.string(),
		brief: z.string(),
		workspace_dir: z.string(),
		owner_id: z.string(),
		created_at: z.string(),
	})
	.transform((row) =>
		DeliveryRecord.parse({
			id: row.id,
			title: row.title,
			brief: row.brief,
			workspaceDir: row.workspace_dir,
			ownerId: row.owner_id,
			createdAt: row.created_at,
		}),
	);

const InviteRow = z
	.object({
		token_hash: z.string(),
		delivery_id: DeliveryId,
		delivery_title: z.string(),
		email: Email,
		inviter_name: z.string(),
		created_at: z.string(),
		expires_at: z.string(),
		accepted_at: z.string().nullable(),
	})
	.transform(
		(row): Invite => ({
			tokenHash: row.token_hash,
			deliveryId: row.delivery_id,
			deliveryTitle: row.delivery_title,
			email: row.email,
			inviterName: row.inviter_name,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			acceptedAt: row.accepted_at,
		}),
	);

const MachineRow = z
	.object({
		id: MachineId,
		owner_id: UserId,
		name: z.string(),
		created_at: z.string(),
	})
	.transform(
		(row): MachineRecord => ({
			id: row.id,
			ownerId: row.owner_id,
			name: row.name,
			createdAt: row.created_at,
		}),
	);

const parseJson = (text: string): unknown => JSON.parse(text);

const EventRow = z
	.object({
		delivery_id: z.string(),
		seq: z.number(),
		at: z.string(),
		payload: z.string(),
	})
	.transform(
		(row): TimelineEvent => ({
			...EventEnvelope.parse({
				deliveryId: row.delivery_id,
				seq: row.seq,
				at: row.at,
			}),
			...readStoredEvent(parseJson(row.payload)),
		}),
	);

const TokenHashRow = z.object({ token_hash: z.string() });
const CountRow = z.object({ count: z.number() });

export class DatabaseInUseError extends Error {
	override name = "DatabaseInUseError";
	readonly database: string;

	constructor(database: string) {
		super(`Another process holds the PostgreSQL database ${database}.`);
		this.database = database;
	}
}

export class DatabaseLockLostError extends Error {
	override name = "DatabaseLockLostError";

	constructor() {
		super("The PostgreSQL advisory lock connection closed.");
	}
}

export const databaseName = (databaseUrl: string) => {
	try {
		const name = new URL(databaseUrl).pathname.replace(/^\//, "");
		return name === "" ? "postgres" : decodeURIComponent(name);
	} catch {
		return "postgres";
	}
};

type Session = {
	tokenHash: string;
	userId: UserId;
	createdAt: string;
	expiresAt: string;
};

type InviteInsert = {
	tokenHash: string;
	deliveryId: DeliveryId;
	email: Email;
	createdBy: UserId;
	createdAt: string;
	expiresAt: string;
};

export type Store = {
	transaction<T>(work: () => Promise<T>): Promise<T>;
	hasUsers(): Promise<boolean>;
	insertUser(account: Account, createdAt: string): Promise<void>;
	accountByEmail(email: Email): Promise<Account | undefined>;
	accountById(id: UserId): Promise<Account | undefined>;
	users(): Promise<User[]>;
	setPasswordHash(id: UserId, passwordHash: string): Promise<void>;
	replacePasswordHash(
		id: UserId,
		verified: string,
		next: string,
	): Promise<boolean>;
	insertSession(session: Session): Promise<void>;
	userBySession(tokenHash: string, now: string): Promise<User | undefined>;
	deleteSession(tokenHash: string): Promise<void>;
	deleteSessionsOf(userId: UserId, keep: string | null): Promise<string[]>;
	insertDelivery(delivery: DeliveryRecord): Promise<void>;
	deliveries(): Promise<DeliveryRecord[]>;
	insertEvents(events: readonly TimelineEvent[]): Promise<void>;
	eventsAfter(deliveryId: DeliveryId, seq: number): Promise<TimelineEvent[]>;
	insertInvite(invite: InviteInsert): Promise<void>;
	invite(tokenHash: string): Promise<Invite | undefined>;
	inviterOf(tokenHash: string): Promise<Account | undefined>;
	acceptInvite(tokenHash: string, at: string): Promise<boolean>;
	closeInvitesFromNonAdmins(deliveryId: DeliveryId, at: string): Promise<void>;
	insertMachine(machine: MachineRecord, tokenHash: string): Promise<void>;
	machinesOf(ownerId: UserId): Promise<MachineRecord[]>;
	machine(id: MachineId): Promise<MachineRecord | undefined>;
	machineByToken(tokenHash: string): Promise<MachineRecord | undefined>;
	revokeMachine(id: MachineId, ownerId: UserId, at: string): Promise<boolean>;
	close(): Promise<void>;
};

const userColumns =
	"users.id, users.email, users.display_name, users.password_hash, users.is_admin";

const migrations = () =>
	readdirSync(migrationsDir)
		.filter((name) => /^\d+_.*\.sql$/.test(name))
		.sort()
		.map((name) => ({
			version: Number(name.split("_")[0]),
			sql: readFileSync(join(migrationsDir, name), "utf8"),
		}));

const migrate = async (client: pg.PoolClient | pg.Client) => {
	await client.query(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version integer PRIMARY KEY,
			applied_at text NOT NULL
		)
	`);
	const applied = new Set(
		(
			await client.query<{ version: number }>(
				"SELECT version FROM schema_migrations",
			)
		).rows.map((row) => row.version),
	);
	for (const migration of migrations()) {
		if (applied.has(migration.version)) continue;
		await client.query("BEGIN");
		try {
			await client.query(migration.sql);
			await client.query(
				"INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)",
				[migration.version, new Date().toISOString()],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		}
	}
};

type Transaction = { client: pg.PoolClient; depth: number };

export const openStore = async (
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
		await migrate(lock);
	} catch (error) {
		await release();
		throw error;
	}

	const tx = new AsyncLocalStorage<Transaction>();
	const entered = new AsyncLocalStorage<true>();
	let tail: Promise<void> = Promise.resolve();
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

	const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
		if (lockLost) return Promise.reject(new DatabaseLockLostError());
		if (entered.getStore() === true) return work();
		const run = tail.then(() => entered.run(true, work));
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const query = (sql: string, params: unknown[] = []) => {
		if (lockLost) return Promise.reject(new DatabaseLockLostError());
		const current = tx.getStore();
		return current === undefined
			? pool.query(sql, params)
			: current.client.query(sql, params);
	};

	const one = async <T>(
		sql: string,
		params: unknown[],
		parse: (row: unknown) => T,
	): Promise<T | undefined> => {
		const row = (await query(sql, params)).rows[0];
		return row === undefined ? undefined : parse(row);
	};

	const many = async <T>(
		sql: string,
		params: unknown[],
		parse: (row: unknown) => T,
	): Promise<T[]> => (await query(sql, params)).rows.map(parse);

	const changed = async (sql: string, params: unknown[]) =>
		((await query(sql, params)).rowCount ?? 0) > 0;

	const transaction = <T>(work: () => Promise<T>): Promise<T> =>
		exclusive(async () => {
			const current = tx.getStore();
			if (current !== undefined) {
				const name = `pupa_${current.depth}`;
				current.depth += 1;
				try {
					await current.client.query(`SAVEPOINT ${name}`);
					try {
						const result = await work();
						await current.client.query(`RELEASE SAVEPOINT ${name}`);
						return result;
					} catch (error) {
						await current.client.query(`ROLLBACK TO SAVEPOINT ${name}`);
						await current.client.query(`RELEASE SAVEPOINT ${name}`);
						throw error;
					}
				} finally {
					current.depth -= 1;
				}
			}
			const client = await pool.connect();
			const state: Transaction = { client, depth: 0 };
			try {
				await client.query("BEGIN");
				try {
					const result = await tx.run(state, work);
					await client.query("COMMIT");
					return result;
				} catch (error) {
					await client.query("ROLLBACK");
					throw error;
				}
			} finally {
				client.release();
			}
		});

	return {
		transaction,
		hasUsers: () =>
			exclusive(async () => {
				const count = CountRow.parse(
					(await query("SELECT count(*)::int AS count FROM users")).rows[0],
				).count;
				return count > 0;
			}),
		insertUser: (account, createdAt) =>
			exclusive(async () => {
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
			}),
		accountByEmail: (email) =>
			exclusive(() =>
				one(
					`SELECT ${userColumns} FROM users WHERE email = $1`,
					[email],
					(row) => UserRow.parse(row),
				),
			),
		accountById: (id) =>
			exclusive(() =>
				one(`SELECT ${userColumns} FROM users WHERE id = $1`, [id], (row) =>
					UserRow.parse(row),
				),
			),
		users: () =>
			exclusive(async () =>
				(
					await many(
						`SELECT ${userColumns} FROM users ORDER BY users.created_at, users.row_id`,
						[],
						(row) => UserRow.parse(row),
					)
				).map((account) => account.user),
			),
		setPasswordHash: (id, passwordHash) =>
			exclusive(async () => {
				await query("UPDATE users SET password_hash = $1 WHERE id = $2", [
					passwordHash,
					id,
				]);
			}),
		replacePasswordHash: (id, verified, next) =>
			exclusive(() =>
				changed(
					"UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3",
					[next, id, verified],
				),
			),
		insertSession: (session) =>
			exclusive(async () => {
				await query(
					"INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)",
					[
						session.tokenHash,
						session.userId,
						session.createdAt,
						session.expiresAt,
					],
				);
			}),
		userBySession: (tokenHash, now) =>
			exclusive(async () => {
				const account = await one(
					`SELECT ${userColumns} FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = $1 AND sessions.expires_at > $2`,
					[tokenHash, now],
					(row) => UserRow.parse(row),
				);
				return account?.user;
			}),
		deleteSession: (tokenHash) =>
			exclusive(async () => {
				await query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
			}),
		deleteSessionsOf: (userId, keep) =>
			exclusive(() =>
				many(
					"DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2 RETURNING token_hash",
					[userId, keep],
					(row) => TokenHashRow.parse(row).token_hash,
				),
			),
		insertDelivery: (delivery) =>
			exclusive(async () => {
				await query(
					"INSERT INTO deliveries (id, title, brief, workspace_dir, owner_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
					[
						delivery.id,
						delivery.title,
						delivery.brief,
						delivery.workspaceDir,
						delivery.ownerId,
						delivery.createdAt,
					],
				);
			}),
		deliveries: () =>
			exclusive(() =>
				many(
					"SELECT id, title, brief, workspace_dir, owner_id, created_at FROM deliveries ORDER BY created_at DESC, row_id DESC",
					[],
					(row) => DeliveryRow.parse(row),
				),
			),
		insertEvents: (events) => {
			const write = async () => {
				for (const { deliveryId, seq, at, ...body } of events) {
					await query(
						"INSERT INTO events (delivery_id, seq, at, payload) VALUES ($1, $2, $3, $4)",
						[deliveryId, seq, at, JSON.stringify(body)],
					);
				}
			};
			return tx.getStore() === undefined
				? transaction(write)
				: exclusive(write);
		},
		eventsAfter: (deliveryId, seq) =>
			exclusive(() =>
				many(
					"SELECT delivery_id, seq, at, payload FROM events WHERE delivery_id = $1 AND seq > $2 ORDER BY seq",
					[deliveryId, seq],
					(row) => EventRow.parse(row),
				),
			),
		insertInvite: (invite) =>
			exclusive(async () => {
				await query(
					"INSERT INTO invites (token_hash, delivery_id, email, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
					[
						invite.tokenHash,
						invite.deliveryId,
						invite.email,
						invite.createdBy,
						invite.createdAt,
						invite.expiresAt,
					],
				);
			}),
		invite: (tokenHash) =>
			exclusive(() =>
				one(
					"SELECT invites.*, deliveries.title AS delivery_title, users.display_name AS inviter_name FROM invites JOIN deliveries ON deliveries.id = invites.delivery_id JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1",
					[tokenHash],
					(row) => InviteRow.parse(row),
				),
			),
		inviterOf: (tokenHash) =>
			exclusive(() =>
				one(
					`SELECT ${userColumns} FROM invites JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1`,
					[tokenHash],
					(row) => UserRow.parse(row),
				),
			),
		acceptInvite: (tokenHash, at) =>
			exclusive(() =>
				changed(
					"UPDATE invites SET accepted_at = $1 WHERE token_hash = $2 AND accepted_at IS NULL",
					[at, tokenHash],
				),
			),
		closeInvitesFromNonAdmins: (deliveryId, at) =>
			exclusive(async () => {
				await query(
					"UPDATE invites SET expires_at = $1 WHERE delivery_id = $2 AND accepted_at IS NULL AND expires_at > $3 AND created_by IN (SELECT id FROM users WHERE is_admin = false)",
					[at, deliveryId, at],
				);
			}),
		insertMachine: (machine, tokenHash) =>
			exclusive(async () => {
				await query(
					"INSERT INTO machines (id, owner_id, name, token_hash, created_at) VALUES ($1, $2, $3, $4, $5)",
					[
						machine.id,
						machine.ownerId,
						machine.name,
						tokenHash,
						machine.createdAt,
					],
				);
			}),
		machinesOf: (ownerId) =>
			exclusive(() =>
				many(
					"SELECT id, owner_id, name, created_at FROM machines WHERE owner_id = $1 AND revoked_at IS NULL ORDER BY created_at, row_id",
					[ownerId],
					(row) => MachineRow.parse(row),
				),
			),
		machine: (id) =>
			exclusive(() =>
				one(
					"SELECT id, owner_id, name, created_at FROM machines WHERE id = $1 AND revoked_at IS NULL",
					[id],
					(row) => MachineRow.parse(row),
				),
			),
		machineByToken: (tokenHash) =>
			exclusive(() =>
				one(
					"SELECT id, owner_id, name, created_at FROM machines WHERE token_hash = $1 AND revoked_at IS NULL",
					[tokenHash],
					(row) => MachineRow.parse(row),
				),
			),
		revokeMachine: (id, ownerId, at) =>
			exclusive(() =>
				changed(
					"UPDATE machines SET revoked_at = $1 WHERE id = $2 AND owner_id = $3 AND revoked_at IS NULL",
					[at, id, ownerId],
				),
			),
		close: async () => {
			if (closed) return;
			closed = true;
			await release();
		},
	};
};
