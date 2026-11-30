import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import { type DeliveryId, newId } from "../../packages/contract/src/ids.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import { DatabaseInUseError, type Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import { createTestDatabase } from "./test-postgres.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
const sqliteFile = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-store-"));
	tempDirs.push(dir);
	return join(dir, "pupa.sqlite");
};

// Each store the server can run on. The same behaviors hold for both.
const stores: ReadonlyArray<{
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
	{
		name: "SQLite",
		open: async () => {
			const file = sqliteFile();
			return {
				store: await openSqliteStore(file),
				reopen: () => openSqliteStore(file),
			};
		},
	},
];

const at = (second: number) =>
	new Date(Date.UTC(2026, 10, 28, 9, 0, second)).toISOString();

const person = (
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

const delivery = (title: string, createdAt: string) => ({
	id: newId.delivery(),
	title,
	brief: "",
	workspaceDir: `/work/${title}`,
	ownerId: newId.member(),
	createdAt,
});

const started = (deliveryId: DeliveryId, seq: number): TimelineEvent => ({
	deliveryId,
	seq,
	at: at(seq),
	kind: "run.started",
	runId: newId.run(),
});

for (const { name, open } of stores) {
	describe(`the ${name} store`, () => {
		test("keeps people, finds them by email and id, and lists them in the order they joined", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			assert.equal(await store.hasUsers(), false);
			const ana = person("ana", true);
			const bo = person("bo");
			const cy = person("cy");
			await store.insertUser(ana, at(1));
			await store.insertUser(cy, at(2));
			await store.insertUser(bo, at(2));

			assert.equal(await store.hasUsers(), true);
			assert.deepEqual(await store.accountByEmail(ana.user.email), ana);
			assert.deepEqual(await store.accountById(bo.user.id), bo);
			assert.equal(
				await store.accountByEmail(Email.parse("nobody@example.com")),
				undefined,
			);
			assert.deepEqual(await store.users(), [ana.user, cy.user, bo.user]);
		});

		test("refuses a second person with the same email", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			await store.insertUser(person("ana"), at(1));
			await assert.rejects(store.insertUser(person("ana"), at(2)));
		});

		test("replaces a password only when the hash is still the one checked", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			await store.insertUser(ana, at(1));
			assert.equal(
				await store.replacePasswordHash(ana.user.id, "stale", "next"),
				false,
			);
			assert.equal(
				await store.replacePasswordHash(ana.user.id, ana.passwordHash, "next"),
				true,
			);
			assert.equal(
				(await store.accountById(ana.user.id))?.passwordHash,
				"next",
			);
			await store.setPasswordHash(ana.user.id, "reset");
			assert.equal(
				(await store.accountById(ana.user.id))?.passwordHash,
				"reset",
			);
		});

		test("finds a session's person until it expires, and ends a person's other sessions", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			await store.insertUser(ana, at(1));
			for (const tokenHash of ["kept", "other", "third"]) {
				await store.insertSession({
					tokenHash,
					userId: ana.user.id,
					createdAt: at(1),
					expiresAt: at(30),
				});
			}
			assert.deepEqual(await store.userBySession("kept", at(10)), ana.user);
			assert.equal(await store.userBySession("kept", at(30)), undefined);

			assert.deepEqual(
				(await store.deleteSessionsOf(ana.user.id, "kept")).sort(),
				["other", "third"],
			);
			assert.deepEqual(await store.userBySession("kept", at(10)), ana.user);
			assert.equal(await store.userBySession("other", at(10)), undefined);
			assert.deepEqual(await store.deleteSessionsOf(ana.user.id, null), [
				"kept",
			]);
			await store.insertSession({
				tokenHash: "again",
				userId: ana.user.id,
				createdAt: at(1),
				expiresAt: at(30),
			});
			await store.deleteSession("again");
			assert.equal(await store.userBySession("again", at(10)), undefined);
		});

		test("refuses a session for a person who does not exist", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			await assert.rejects(
				store.insertSession({
					tokenHash: "orphan",
					userId: newId.user(),
					createdAt: at(1),
					expiresAt: at(30),
				}),
			);
		});

		test("lists deliveries newest first, in insertion order within the same moment", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			await store.insertUser(ana, at(1));
			const first = delivery("first", at(1));
			const second = delivery("second", at(5));
			const third = delivery("third", at(5));
			for (const each of [first, second, third]) {
				await store.insertDelivery(each);
			}
			assert.deepEqual(
				(await store.deliveries()).map(({ title }) => title),
				["third", "second", "first"],
			);
		});

		test("reads a delivery's events after a sequence number, in order", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			await store.insertUser(ana, at(1));
			const room = delivery("room", at(1));
			await store.insertDelivery(room);
			const events = [1, 2, 3].map((seq) => started(room.id, seq));
			await store.insertEvents(events);
			assert.deepEqual(await store.eventsAfter(room.id, 1), events.slice(1));
			await assert.rejects(store.insertEvents([started(room.id, 2)]));
			assert.deepEqual(await store.eventsAfter(room.id, 0), events);
		});

		test("finds a message by its room, author and client ID, and only by all three", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const room = delivery("room", at(1));
			const other = delivery("other", at(1));
			await store.insertDelivery(room);
			await store.insertDelivery(other);
			const key = {
				deliveryId: room.id,
				authorId: newId.member(),
				clientMessageId: newId.clientMessage(),
			};
			const messageId = newId.message();
			await store.insertClientMessageId(key, messageId);

			assert.equal(await store.messageByClientId(key), messageId);
			for (const near of [
				{ ...key, authorId: newId.member() },
				{ ...key, deliveryId: other.id },
				{ ...key, clientMessageId: newId.clientMessage() },
			]) {
				assert.equal(await store.messageByClientId(near), undefined);
			}
		});

		test("keeps one message per client ID, across a reopen", async (t) => {
			const { store, reopen } = await open();
			t.after(() => store.close());
			const room = delivery("room", at(1));
			await store.insertDelivery(room);
			const key = {
				deliveryId: room.id,
				authorId: newId.member(),
				clientMessageId: newId.clientMessage(),
			};
			const messageId = newId.message();
			await store.insertClientMessageId(key, messageId);
			await assert.rejects(store.insertClientMessageId(key, newId.message()));
			await store.close();

			const again = await reopen();
			t.after(() => again.close());
			assert.equal(await again.messageByClientId(key), messageId);
		});

		test("a transaction that fails leaves nothing behind, and a failed inner one keeps the outer", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			const bo = person("bo");
			const cy = person("cy");
			await assert.rejects(
				store.transaction(async () => {
					await store.insertUser(ana, at(1));
					throw new Error("stop");
				}),
			);
			assert.equal(await store.hasUsers(), false);

			await store.transaction(async () => {
				await store.insertUser(bo, at(1));
				await assert.rejects(
					store.transaction(async () => {
						await store.insertUser(cy, at(2));
						throw new Error("inner");
					}),
				);
			});
			assert.deepEqual(await store.users(), [bo.user]);
		});

		test("work outside a transaction waits until the transaction ends", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			const release = Promise.withResolvers<void>();
			const inside = store.transaction(async () => {
				await store.insertUser(ana, at(1));
				await release.promise;
				throw new Error("roll back");
			});
			const outside = store.hasUsers();
			release.resolve();
			await assert.rejects(inside);
			assert.equal(await outside, false);
		});

		test("an invite is accepted once, and a non-admin's open invites close", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			const bo = person("bo");
			await store.insertUser(ana, at(1));
			await store.insertUser(bo, at(1));
			const room = delivery("room", at(1));
			await store.insertDelivery(room);
			const invite = (tokenHash: string, createdBy: User["id"]) =>
				store.insertInvite({
					tokenHash,
					deliveryId: room.id,
					email: Email.parse(`${tokenHash}@example.com`),
					createdBy,
					createdAt: at(1),
					expiresAt: at(50),
				});
			await invite("from-ana", ana.user.id);
			await invite("from-bo", bo.user.id);

			const seen = await store.invite("from-ana");
			assert.equal(seen?.deliveryTitle, "room");
			assert.equal(seen?.inviterName, "ana");
			assert.equal(seen?.acceptedAt, null);
			assert.deepEqual(await store.inviterOf("from-bo"), bo);
			assert.equal(await store.acceptInvite("from-ana", at(2)), true);
			assert.equal(await store.acceptInvite("from-ana", at(3)), false);
			assert.equal((await store.invite("from-ana"))?.acceptedAt, at(2));

			await store.closeInvitesFromNonAdmins(room.id, at(4));
			assert.equal((await store.invite("from-bo"))?.expiresAt, at(4));
			assert.equal((await store.invite("from-ana"))?.expiresAt, at(50));
		});

		test("a machine is found by id and token until its owner revokes it", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			const bo = person("bo");
			await store.insertUser(ana, at(1));
			await store.insertUser(bo, at(1));
			const first = {
				id: newId.machine(),
				ownerId: ana.user.id,
				name: "laptop",
				createdAt: at(1),
			};
			const second = { ...first, id: newId.machine(), name: "desk" };
			await store.insertMachine(first, "token-1");
			await store.insertMachine(second, "token-2");

			assert.deepEqual(await store.machinesOf(ana.user.id), [first, second]);
			assert.deepEqual(await store.machine(first.id), first);
			assert.deepEqual(await store.machineByToken("token-2"), second);
			await store.touchMachine(first.id, at(2));
			assert.equal((await store.machineLastSeen()).get(first.id), at(2));
			assert.equal(
				await store.revokeMachine(first.id, bo.user.id, at(2)),
				false,
			);
			assert.equal(
				await store.revokeMachine(first.id, ana.user.id, at(2)),
				true,
			);
			assert.equal(
				await store.revokeMachine(first.id, ana.user.id, at(3)),
				false,
			);
			assert.equal(await store.machine(first.id), undefined);
			assert.equal(await store.machineByToken("token-1"), undefined);
			assert.deepEqual(await store.machinesOf(ana.user.id), [second]);
		});

		test("keeps everything across a reopen, and no second opener shares it meanwhile", async (t) => {
			const { store, reopen } = await open();
			const ana = person("ana", true);
			await store.insertUser(ana, at(1));
			await assert.rejects(reopen(), DatabaseInUseError);
			await store.close();

			const again = await reopen();
			t.after(() => again.close());
			assert.deepEqual(await again.users(), [ana.user]);
		});
	});
}
