import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Delivery } from "../shared/api.ts";
import {
	EventBody,
	EventEnvelope,
	type TimelineEvent,
} from "../shared/events.ts";
import type { DeliveryId } from "../shared/ids.ts";

const schema = `
CREATE TABLE IF NOT EXISTS deliveries (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	brief TEXT NOT NULL,
	workspace_dir TEXT NOT NULL,
	owner_id TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
	delivery_id TEXT NOT NULL REFERENCES deliveries (id),
	seq INTEGER NOT NULL,
	at TEXT NOT NULL,
	payload TEXT NOT NULL,
	PRIMARY KEY (delivery_id, seq)
);
`;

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
		Delivery.parse({
			id: row.id,
			title: row.title,
			brief: row.brief,
			workspaceDir: row.workspace_dir,
			ownerId: row.owner_id,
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

const sqliteBusy = 5;

export class DatabaseInUseError extends Error {
	override name = "DatabaseInUseError";
	readonly path: string;

	constructor(path: string) {
		super(`Another process holds the database at ${path}.`);
		this.path = path;
	}
}

const isBusy = (error: unknown) =>
	error instanceof Error && "errcode" in error && error.errcode === sqliteBusy;

const openExclusive = (path: string) => {
	const db = new DatabaseSync(path);
	try {
		db.exec(
			"PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;",
		);
		db.exec(schema);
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

	return {
		transaction,
		insertDelivery: (delivery: Delivery) => {
			statements.insertDelivery.run(
				delivery.id,
				delivery.title,
				delivery.brief,
				delivery.workspaceDir,
				delivery.ownerId,
				delivery.createdAt,
			);
		},
		deliveries: (): Delivery[] =>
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
		close: () => db.close(),
	};
};
