import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
	EventEnvelope,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	type ClientMessageId,
	DeliveryId,
	MachineId,
	type MemberId,
	MessageId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import {
	Delivery,
	DisplayName,
	Email,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { readStoredEvent } from "./stored-event.ts";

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
		// SQLite keeps a boolean as 0 or 1.
		is_admin: z
			.union([z.boolean(), z.literal(0), z.literal(1)])
			.transform(Boolean),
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
		super(`Another process holds the database ${database}.`);
		this.database = database;
	}
}

export class DatabaseLockLostError extends Error {
	override name = "DatabaseLockLostError";

	constructor() {
		super("This server no longer holds the database's lock.");
	}
}

type Session = {
	tokenHash: string;
	userId: UserId;
	createdAt: string;
	expiresAt: string;
};

export type ClientMessageKey = {
	deliveryId: DeliveryId;
	authorId: MemberId;
	clientMessageId: ClientMessageId;
};

type InviteInsert = {
	tokenHash: string;
	deliveryId: DeliveryId;
	email: Email;
	createdBy: UserId;
	createdAt: string;
	expiresAt: string;
};

export type Lane = DeliveryId | "accounts";

export type Store = {
	transaction<T>(lane: Lane, work: () => Promise<T>): Promise<T>;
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
	messageByClientId(key: ClientMessageKey): Promise<MessageId | undefined>;
	// Gives the key to messageId unless a message already holds it, and
	// returns the message that holds it. A claim racing another transaction's
	// claim of the same key waits for that transaction to end.
	claimClientMessageId(
		key: ClientMessageKey,
		messageId: MessageId,
	): Promise<MessageId>;
	insertInvite(invite: InviteInsert): Promise<void>;
	invite(tokenHash: string): Promise<Invite | undefined>;
	inviterOf(tokenHash: string): Promise<Account | undefined>;
	acceptInvite(tokenHash: string, at: string): Promise<boolean>;
	closeInvitesFromNonAdmins(deliveryId: DeliveryId, at: string): Promise<void>;
	insertMachine(machine: MachineRecord, tokenHash: string): Promise<void>;
	touchMachine(id: MachineId, at: string): Promise<void>;
	machineLastSeen(): Promise<ReadonlyMap<MachineId, string>>;
	machinesOf(ownerId: UserId): Promise<MachineRecord[]>;
	machine(id: MachineId): Promise<MachineRecord | undefined>;
	machineByToken(tokenHash: string): Promise<MachineRecord | undefined>;
	revokeMachine(id: MachineId, ownerId: UserId, at: string): Promise<boolean>;
	close(): Promise<void>;
};

const userColumns =
	"users.id, users.email, users.display_name, users.password_hash, users.is_admin";

// One connection's worth of SQL, written with $1, $2… placeholders.
export type Sql = {
	query(
		sql: string,
		params?: readonly unknown[],
	): Promise<{ rows: unknown[]; changes: number }>;
	// Runs a script of several statements that take no parameters.
	script(sql: string): Promise<void>;
};

// What the Postgres and SQLite stores each provide. The store's own logic,
// its SQL included, is written once against it.
export type Database = Sql & {
	// Holds one connection for a transaction.
	hold<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
	lockLost(): boolean;
	close(): Promise<void>;
};

const migrationsOf = (dir: string) =>
	readdirSync(dir)
		.filter((name) => /^\d+_.*\.sql$/.test(name))
		.sort()
		.map((name) => ({
			version: Number(name.split("_")[0]),
			sql: readFileSync(join(dir, name), "utf8"),
		}));

const VersionRow = z.object({ version: z.number() });

export const migrate = async (sql: Sql, dir: string) => {
	await sql.script(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version integer PRIMARY KEY,
			applied_at text NOT NULL
		)
	`);
	const applied = new Set(
		(await sql.query("SELECT version FROM schema_migrations")).rows.map(
			(row) => VersionRow.parse(row).version,
		),
	);
	for (const migration of migrationsOf(dir)) {
		if (applied.has(migration.version)) continue;
		await sql.script("BEGIN");
		try {
			await sql.script(migration.sql);
			await sql.query(
				"INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)",
				[migration.version, new Date().toISOString()],
			);
			await sql.script("COMMIT");
		} catch (error) {
			await sql.script("ROLLBACK");
			throw error;
		}
	}
};

type Transaction = { lane: Lane; sql: Sql; depth: number };

export const storeOver = (database: Database): Store => {
	const tx = new AsyncLocalStorage<Transaction>();
	const lanes = new Map<Lane, Promise<void>>();
	let closed = false;

	const query = (sql: string, params: unknown[] = []) => {
		if (database.lockLost()) return Promise.reject(new DatabaseLockLostError());
		return (tx.getStore()?.sql ?? database).query(sql, params);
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
		(await query(sql, params)).changes > 0;

	const messageHolding = ({
		deliveryId,
		authorId,
		clientMessageId,
	}: ClientMessageKey) =>
		one(
			"SELECT message_id FROM client_message_ids WHERE delivery_id = $1 AND author_id = $2 AND client_message_id = $3",
			[deliveryId, authorId, clientMessageId],
			(row) => z.object({ message_id: MessageId }).parse(row).message_id,
		);

	const transaction = async <T>(
		lane: Lane,
		work: () => Promise<T>,
	): Promise<T> => {
		if (database.lockLost()) throw new DatabaseLockLostError();
		const current = tx.getStore();
		if (current !== undefined) {
			if (current.lane !== lane) {
				throw new Error(
					`A transaction on ${current.lane} cannot open one on ${lane}: it would hold its connection while it waits.`,
				);
			}
			const name = `pupa_${current.depth}`;
			current.depth += 1;
			try {
				await current.sql.script(`SAVEPOINT ${name}`);
				try {
					const result = await work();
					await current.sql.script(`RELEASE SAVEPOINT ${name}`);
					return result;
				} catch (error) {
					await current.sql.script(`ROLLBACK TO SAVEPOINT ${name}`);
					await current.sql.script(`RELEASE SAVEPOINT ${name}`);
					throw error;
				}
			} finally {
				current.depth -= 1;
			}
		}
		const run = (lanes.get(lane) ?? Promise.resolve()).then(() =>
			database.hold(async (sql) => {
				await sql.script("BEGIN");
				try {
					const result = await tx.run({ lane, sql, depth: 0 }, work);
					await sql.script("COMMIT");
					return result;
				} catch (error) {
					await sql.script("ROLLBACK");
					throw error;
				}
			}),
		);
		const done = () => {
			if (lanes.get(lane) === tail) lanes.delete(lane);
		};
		const tail = run.then(done, done);
		lanes.set(lane, tail);
		return run;
	};

	return {
		transaction,
		hasUsers: async () => {
			const count = CountRow.parse(
				(await query("SELECT CAST(count(*) AS integer) AS count FROM users"))
					.rows[0],
			).count;
			return count > 0;
		},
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
				[
					session.tokenHash,
					session.userId,
					session.createdAt,
					session.expiresAt,
				],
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
		insertDelivery: async (delivery) => {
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
		},
		deliveries: () =>
			many(
				"SELECT id, title, brief, workspace_dir, owner_id, created_at FROM deliveries ORDER BY created_at DESC, row_id DESC",
				[],
				(row) => DeliveryRow.parse(row),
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
			const [first] = events;
			return tx.getStore() !== undefined || first === undefined
				? write()
				: transaction(first.deliveryId, write);
		},
		eventsAfter: (deliveryId, seq) =>
			many(
				"SELECT delivery_id, seq, at, payload FROM events WHERE delivery_id = $1 AND seq > $2 ORDER BY seq",
				[deliveryId, seq],
				(row) => EventRow.parse(row),
			),
		messageByClientId: (key) => messageHolding(key),
		claimClientMessageId: async (key, messageId) => {
			const claimed = await changed(
				"INSERT INTO client_message_ids (delivery_id, author_id, client_message_id, message_id) VALUES ($1, $2, $3, $4) ON CONFLICT (delivery_id, author_id, client_message_id) DO NOTHING",
				[key.deliveryId, key.authorId, key.clientMessageId, messageId],
			);
			if (claimed) return messageId;
			const holder = await messageHolding(key);
			if (holder === undefined) {
				throw new Error("A client message ID is taken but holds no message.");
			}
			return holder;
		},
		insertInvite: async (invite) => {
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
		},
		invite: (tokenHash) =>
			one(
				"SELECT invites.*, deliveries.title AS delivery_title, users.display_name AS inviter_name FROM invites JOIN deliveries ON deliveries.id = invites.delivery_id JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1",
				[tokenHash],
				(row) => InviteRow.parse(row),
			),
		inviterOf: (tokenHash) =>
			one(
				`SELECT ${userColumns} FROM invites JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1`,
				[tokenHash],
				(row) => UserRow.parse(row),
			),
		acceptInvite: (tokenHash, at) =>
			changed(
				"UPDATE invites SET accepted_at = $1 WHERE token_hash = $2 AND accepted_at IS NULL",
				[at, tokenHash],
			),
		closeInvitesFromNonAdmins: async (deliveryId, at) => {
			await query(
				"UPDATE invites SET expires_at = $1 WHERE delivery_id = $2 AND accepted_at IS NULL AND expires_at > $3 AND created_by IN (SELECT id FROM users WHERE is_admin = false)",
				[at, deliveryId, at],
			);
		},
		insertMachine: async (machine, tokenHash) => {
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
		},
		touchMachine: async (id, at) => {
			await query(
				"UPDATE machines SET last_seen_at = $1 WHERE id = $2 AND revoked_at IS NULL",
				[at, id],
			);
		},
		machineLastSeen: async () => {
			const rows = await many(
				"SELECT id, last_seen_at FROM machines WHERE revoked_at IS NULL AND last_seen_at IS NOT NULL",
				[],
				(row) =>
					z.object({ id: MachineId, last_seen_at: z.string() }).parse(row),
			);
			return new Map(rows.map((row) => [row.id, row.last_seen_at]));
		},
		machinesOf: (ownerId) =>
			many(
				"SELECT id, owner_id, name, created_at FROM machines WHERE owner_id = $1 AND revoked_at IS NULL ORDER BY created_at, row_id",
				[ownerId],
				(row) => MachineRow.parse(row),
			),
		machine: (id) =>
			one(
				"SELECT id, owner_id, name, created_at FROM machines WHERE id = $1 AND revoked_at IS NULL",
				[id],
				(row) => MachineRow.parse(row),
			),
		machineByToken: (tokenHash) =>
			one(
				"SELECT id, owner_id, name, created_at FROM machines WHERE token_hash = $1 AND revoked_at IS NULL",
				[tokenHash],
				(row) => MachineRow.parse(row),
			),
		revokeMachine: (id, ownerId, at) =>
			changed(
				"UPDATE machines SET revoked_at = $1 WHERE id = $2 AND owner_id = $3 AND revoked_at IS NULL",
				[at, id, ownerId],
			),
		close: async () => {
			if (closed) return;
			closed = true;
			await database.close();
		},
	};
};
