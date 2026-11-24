import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Delivery, DisplayName, Email, type User } from "../shared/api.ts";
import {
	EventBody,
	EventEnvelope,
	type TimelineEvent,
} from "../shared/events.ts";
import { DeliveryId, MachineId, UserId } from "../shared/ids.ts";

const schemaVersion = 2;

const schema = `
CREATE TABLE users (
	id TEXT PRIMARY KEY,
	email TEXT NOT NULL UNIQUE,
	display_name TEXT NOT NULL,
	password_hash TEXT NOT NULL,
	is_admin INTEGER NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE sessions (
	token_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users (id),
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL
);
CREATE TABLE deliveries (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	brief TEXT NOT NULL,
	workspace_dir TEXT NOT NULL,
	owner_id TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE events (
	delivery_id TEXT NOT NULL REFERENCES deliveries (id),
	seq INTEGER NOT NULL,
	at TEXT NOT NULL,
	payload TEXT NOT NULL,
	PRIMARY KEY (delivery_id, seq)
);
CREATE TABLE invites (
	token_hash TEXT PRIMARY KEY,
	delivery_id TEXT NOT NULL REFERENCES deliveries (id),
	email TEXT NOT NULL,
	created_by TEXT NOT NULL REFERENCES users (id),
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	accepted_at TEXT
);
CREATE TABLE machines (
	id TEXT PRIMARY KEY,
	owner_id TEXT NOT NULL REFERENCES users (id),
	name TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL,
	revoked_at TEXT
);
PRAGMA user_version = ${schemaVersion};
`;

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
		is_admin: z.number(),
	})
	.transform(
		(row): Account => ({
			user: {
				id: row.id,
				email: row.email,
				displayName: row.display_name,
				isAdmin: row.is_admin === 1,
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
			...EventBody.parse(parseJson(row.payload)),
		}),
	);

const TokenHashRow = z.object({ token_hash: z.string() });
const VersionRow = z.object({ user_version: z.number() });
const CountRow = z.object({ count: z.number() });

const sqliteBusy = 5;

export class DatabaseInUseError extends Error {
	override name = "DatabaseInUseError";
	readonly path: string;

	constructor(path: string) {
		super(`Another process holds the database at ${path}.`);
		this.path = path;
	}
}

export class LegacyDatabaseError extends Error {
	override name = "LegacyDatabaseError";
	readonly path: string;
	readonly version: number;

	constructor(path: string, version: number) {
		super(
			`The database at ${path} has schema version ${version}, and this Pupa needs version ${schemaVersion}.`,
		);
		this.path = path;
		this.version = version;
	}
}

const isBusy = (error: unknown) =>
	error instanceof Error && "errcode" in error && error.errcode === sqliteBusy;

const prepareSchema = (db: DatabaseSync, path: string) => {
	db.exec("BEGIN IMMEDIATE");
	try {
		const { user_version: version } = VersionRow.parse(
			db.prepare("PRAGMA user_version").get(),
		);
		if (version !== schemaVersion) {
			const { count } = CountRow.parse(
				db.prepare("SELECT count(*) AS count FROM sqlite_master").get(),
			);
			if (count > 0) throw new LegacyDatabaseError(path, version);
			db.exec(schema);
		}
		db.exec("COMMIT");
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
};

const openExclusive = (path: string) => {
	const db = new DatabaseSync(path);
	try {
		db.exec(
			"PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;",
		);
		prepareSchema(db, path);
		return db;
	} catch (error) {
		db.close();
		throw isBusy(error) ? new DatabaseInUseError(path) : error;
	}
};

export type Store = ReturnType<typeof openStore>;

export const openStore = (path: string) => {
	const db = openExclusive(path);

	const statements = {
		countUsers: db.prepare("SELECT count(*) AS count FROM users"),
		insertUser: db.prepare(
			"INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		),
		userByEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
		userById: db.prepare("SELECT * FROM users WHERE id = ?"),
		users: db.prepare("SELECT * FROM users ORDER BY created_at, rowid"),
		setPasswordHash: db.prepare(
			"UPDATE users SET password_hash = ? WHERE id = ?",
		),
		replacePasswordHash: db.prepare(
			"UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?",
		),
		insertSession: db.prepare(
			"INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
		),
		userBySession: db.prepare(
			"SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? AND sessions.expires_at > ?",
		),
		deleteSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
		deleteSessionsOf: db.prepare(
			"DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ? RETURNING token_hash",
		),
		insertDelivery: db.prepare(
			"INSERT INTO deliveries (id, title, brief, workspace_dir, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		),
		deliveries: db.prepare(
			"SELECT * FROM deliveries ORDER BY created_at DESC, rowid DESC",
		),
		insertEvent: db.prepare(
			"INSERT INTO events (delivery_id, seq, at, payload) VALUES (?, ?, ?, ?)",
		),
		eventsAfter: db.prepare(
			"SELECT * FROM events WHERE delivery_id = ? AND seq > ? ORDER BY seq",
		),
		insertInvite: db.prepare(
			"INSERT INTO invites (token_hash, delivery_id, email, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
		),
		invite: db.prepare(
			"SELECT invites.*, deliveries.title AS delivery_title, users.display_name AS inviter_name FROM invites JOIN deliveries ON deliveries.id = invites.delivery_id JOIN users ON users.id = invites.created_by WHERE invites.token_hash = ?",
		),
		inviterOf: db.prepare(
			"SELECT users.* FROM invites JOIN users ON users.id = invites.created_by WHERE invites.token_hash = ?",
		),
		acceptInvite: db.prepare(
			"UPDATE invites SET accepted_at = ? WHERE token_hash = ? AND accepted_at IS NULL",
		),
		closeInvitesFromNonAdmins: db.prepare(
			"UPDATE invites SET expires_at = ? WHERE delivery_id = ? AND accepted_at IS NULL AND expires_at > ? AND created_by IN (SELECT id FROM users WHERE is_admin = 0)",
		),
		insertMachine: db.prepare(
			"INSERT INTO machines (id, owner_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
		),
		machinesOf: db.prepare(
			"SELECT * FROM machines WHERE owner_id = ? AND revoked_at IS NULL ORDER BY created_at, rowid",
		),
		machine: db.prepare(
			"SELECT * FROM machines WHERE id = ? AND revoked_at IS NULL",
		),
		machineByToken: db.prepare(
			"SELECT * FROM machines WHERE token_hash = ? AND revoked_at IS NULL",
		),
		revokeMachine: db.prepare(
			"UPDATE machines SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL",
		),
	};

	const transaction = <T>(work: () => T): T => {
		db.exec("SAVEPOINT tx");
		try {
			const result = work();
			db.exec("RELEASE tx");
			return result;
		} catch (error) {
			db.exec("ROLLBACK TO tx; RELEASE tx");
			throw error;
		}
	};

	const optional = <T>(
		row: unknown,
		parse: (row: unknown) => T,
	): T | undefined => (row === undefined ? undefined : parse(row));

	return {
		transaction,
		hasUsers: () => CountRow.parse(statements.countUsers.get()).count > 0,
		insertUser: ({ user, passwordHash }: Account, createdAt: string) => {
			statements.insertUser.run(
				user.id,
				user.email,
				user.displayName,
				passwordHash,
				user.isAdmin ? 1 : 0,
				createdAt,
			);
		},
		accountByEmail: (email: Email): Account | undefined =>
			optional(statements.userByEmail.get(email), (row) => UserRow.parse(row)),
		accountById: (id: UserId): Account | undefined =>
			optional(statements.userById.get(id), (row) => UserRow.parse(row)),
		users: (): User[] =>
			statements.users.all().map((row) => UserRow.parse(row).user),
		setPasswordHash: (id: UserId, passwordHash: string) => {
			statements.setPasswordHash.run(passwordHash, id);
		},
		replacePasswordHash: (id: UserId, verified: string, next: string) =>
			Number(statements.replacePasswordHash.run(next, id, verified).changes) >
			0,
		insertSession: (session: {
			tokenHash: string;
			userId: UserId;
			createdAt: string;
			expiresAt: string;
		}) => {
			statements.insertSession.run(
				session.tokenHash,
				session.userId,
				session.createdAt,
				session.expiresAt,
			);
		},
		userBySession: (tokenHash: string, now: string): User | undefined =>
			optional(
				statements.userBySession.get(tokenHash, now),
				(row) => UserRow.parse(row).user,
			),
		deleteSession: (tokenHash: string) => {
			statements.deleteSession.run(tokenHash);
		},
		deleteSessionsOf: (userId: UserId, keep: string | null): string[] =>
			statements.deleteSessionsOf
				.all(userId, keep)
				.map((row) => TokenHashRow.parse(row).token_hash),
		insertDelivery: (delivery: DeliveryRecord) => {
			statements.insertDelivery.run(
				delivery.id,
				delivery.title,
				delivery.brief,
				delivery.workspaceDir,
				delivery.ownerId,
				delivery.createdAt,
			);
		},
		deliveries: (): DeliveryRecord[] =>
			statements.deliveries.all().map((row) => DeliveryRow.parse(row)),
		insertEvents: (events: readonly TimelineEvent[]) => {
			transaction(() => {
				for (const { deliveryId, seq, at, ...body } of events) {
					statements.insertEvent.run(deliveryId, seq, at, JSON.stringify(body));
				}
			});
		},
		eventsAfter: (deliveryId: DeliveryId, seq: number): TimelineEvent[] =>
			statements.eventsAfter
				.all(deliveryId, seq)
				.map((row) => EventRow.parse(row)),
		insertInvite: (invite: {
			tokenHash: string;
			deliveryId: DeliveryId;
			email: Email;
			createdBy: UserId;
			createdAt: string;
			expiresAt: string;
		}) => {
			statements.insertInvite.run(
				invite.tokenHash,
				invite.deliveryId,
				invite.email,
				invite.createdBy,
				invite.createdAt,
				invite.expiresAt,
			);
		},
		invite: (tokenHash: string): Invite | undefined =>
			optional(statements.invite.get(tokenHash), (row) => InviteRow.parse(row)),
		inviterOf: (tokenHash: string): Account | undefined =>
			optional(statements.inviterOf.get(tokenHash), (row) =>
				UserRow.parse(row),
			),
		acceptInvite: (tokenHash: string, at: string) => {
			statements.acceptInvite.run(at, tokenHash);
		},
		closeInvitesFromNonAdmins: (deliveryId: DeliveryId, at: string) => {
			statements.closeInvitesFromNonAdmins.run(at, deliveryId, at);
		},
		insertMachine: (machine: MachineRecord, tokenHash: string) => {
			statements.insertMachine.run(
				machine.id,
				machine.ownerId,
				machine.name,
				tokenHash,
				machine.createdAt,
			);
		},
		machinesOf: (ownerId: UserId): MachineRecord[] =>
			statements.machinesOf.all(ownerId).map((row) => MachineRow.parse(row)),
		machine: (id: MachineId): MachineRecord | undefined =>
			optional(statements.machine.get(id), (row) => MachineRow.parse(row)),
		machineByToken: (tokenHash: string): MachineRecord | undefined =>
			optional(statements.machineByToken.get(tokenHash), (row) =>
				MachineRow.parse(row),
			),
		revokeMachine: (id: MachineId, ownerId: UserId, at: string): boolean =>
			Number(statements.revokeMachine.run(at, id, ownerId).changes) > 0,
		close: () => db.close(),
	};
};
