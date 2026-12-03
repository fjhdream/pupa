import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
	Handle,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import { type DeliveryId, newId } from "../../packages/contract/src/ids.ts";
import { emptyRoom, reduceRoom } from "../../packages/contract/src/room.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import {
	DatabaseInUseError,
	StaleRoomLeaseError,
	type Store,
} from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { eventually } from "./testing.ts";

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

for (const { name, connections, open } of stores) {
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
			assert.equal(await store.claimClientMessageId(key, messageId), messageId);

			assert.equal(await store.messageByClientId(key), messageId);
			for (const near of [
				{ ...key, authorId: newId.member() },
				{ ...key, deliveryId: other.id },
				{ ...key, clientMessageId: newId.clientMessage() },
			]) {
				assert.equal(await store.messageByClientId(near), undefined);
			}
		});

		test("a client ID stays with the message that claimed it first, across a reopen", async (t) => {
			const { store, reopen } = await open();
			t.after(() => store.close());
			const room = delivery("room", at(1));
			await store.insertDelivery(room);
			const key = {
				deliveryId: room.id,
				authorId: newId.member(),
				clientMessageId: newId.clientMessage(),
			};
			const first = newId.message();
			assert.equal(await store.claimClientMessageId(key, first), first);
			assert.equal(
				await store.claimClientMessageId(key, newId.message()),
				first,
			);
			await store.close();

			const again = await reopen();
			t.after(() => again.close());
			assert.equal(
				await again.claimClientMessageId(key, newId.message()),
				first,
			);
			assert.equal(await again.messageByClientId(key), first);
		});

		test("a transaction that fails leaves nothing behind, and a failed inner one keeps the outer", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			const bo = person("bo");
			const cy = person("cy");
			await assert.rejects(
				store.transaction("accounts", async () => {
					await store.insertUser(ana, at(1));
					throw new Error("stop");
				}),
			);
			assert.equal(await store.hasUsers(), false);

			await store.transaction("accounts", async () => {
				await store.insertUser(bo, at(1));
				await assert.rejects(
					store.transaction("accounts", async () => {
						await store.insertUser(cy, at(2));
						throw new Error("inner");
					}),
				);
			});
			assert.deepEqual(await store.users(), [bo.user]);
		});

		test("work outside a transaction never sees what the transaction has not committed", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			const inserted = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const inside = store.transaction("accounts", async () => {
				await store.insertUser(ana, at(1));
				inserted.resolve();
				await release.promise;
				throw new Error("roll back");
			});
			await inserted.promise;
			const outside = store.hasUsers();
			release.resolve();
			await assert.rejects(inside);
			assert.equal(await outside, false);
		});

		test("transactions on one lane run one at a time, in the order asked", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const lane = newId.delivery();
			const release = Promise.withResolvers<void>();
			const seen: string[][] = [];
			const asked = ["ana", "bo", "cy"].map((name, index) =>
				store.transaction(lane, async () => {
					seen.push((await store.users()).map((user) => user.displayName));
					if (index === 0) await release.promise;
					await store.insertUser(person(name), at(index + 1));
				}),
			);
			await delay(20);
			release.resolve();
			await Promise.all(asked);
			assert.deepEqual(seen, [[], ["ana"], ["ana", "bo"]]);
		});

		test("transactions on two lanes started together both commit", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			const bo = person("bo");
			await Promise.all([
				store.transaction(newId.delivery(), () => store.insertUser(ana, at(1))),
				store.transaction(newId.delivery(), () => store.insertUser(bo, at(2))),
			]);
			assert.deepEqual(await store.users(), [ana.user, bo.user]);
		});

		test("a transaction refuses to open one on another lane, and still commits", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana");
			const bo = person("bo");
			await store.transaction(newId.delivery(), async () => {
				await store.insertUser(ana, at(1));
				await assert.rejects(
					store.transaction("accounts", () => store.insertUser(bo, at(2))),
				);
			});
			assert.deepEqual(await store.users(), [ana.user]);
		});

		if (connections === "pool") {
			test("while a transaction is held open, another lane's transaction and single statements finish", async (t) => {
				const { store } = await open();
				t.after(() => store.close());
				const ana = person("ana");
				const bo = person("bo");
				await store.insertUser(ana, at(1));
				await store.insertSession({
					tokenHash: "kept",
					userId: ana.user.id,
					createdAt: at(1),
					expiresAt: at(30),
				});
				const opened = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const held = store.transaction(newId.delivery(), async () => {
					opened.resolve();
					await release.promise;
				});
				await opened.promise;
				const others = Promise.all([
					store.transaction("accounts", () => store.insertUser(bo, at(2))),
					store.hasUsers(),
					store.userBySession("kept", at(10)),
				]);
				const outcome = await Promise.race([
					others.then(() => "finished"),
					delay(2_000, "held up", { ref: false }),
				]);
				release.resolve();
				await held;
				assert.equal(outcome, "finished");
				assert.deepEqual(await others, [undefined, true, ana.user]);
				assert.deepEqual(await store.users(), [ana.user, bo.user]);
			});
		}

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

		test("keeps everything across a reopen, and only SQLite locks out a second opener", async (t) => {
			const { store, reopen } = await open();
			const ana = person("ana", true);
			await store.insertUser(ana, at(1));
			if (connections === "one") {
				await assert.rejects(reopen(), DatabaseInUseError);
			} else {
				const peer = await reopen();
				assert.deepEqual(await peer.users(), [ana.user]);
				await peer.close();
			}
			await store.close();

			const again = await reopen();
			t.after(() => again.close());
			assert.deepEqual(await again.users(), [ana.user]);
		});

		test("projects CQRS read models, fences stale room epochs, and drains outbox and durable runs", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			const bo = person("bo");
			await store.insertUser(ana, at(1));
			await store.insertUser(bo, at(1));
			const room = delivery("room", at(1));
			await store.insertDelivery(room);

			const lease1 = await store.acquireRoomLease(
				room.id,
				"node-a",
				at(1),
				at(10),
			);
			assert.equal(lease1?.epoch, 1);
			const memberId = newId.member();
			const agentId = newId.member();
			const imageId = newId.image();
			const messageId = newId.message();
			const run1 = newId.run();
			const run2 = newId.run();
			await store.insertImageClaim({
				id: imageId,
				deliveryId: room.id,
				uploaderId: memberId,
				name: "shot.png",
				mediaType: "image/png",
				bytes: 42,
				objectKey: `staging/${room.id}/${imageId}`,
				status: "staged",
				createdAt: at(1),
				expiresAt: at(60),
			});
			const joined: TimelineEvent = {
				deliveryId: room.id,
				seq: 1,
				at: at(2),
				kind: "member.joined",
				member: {
					id: memberId,
					kind: "human",
					userId: ana.user.id,
					handle: Handle.parse("ana"),
					displayName: "Ana",
					role: "owner",
				},
			};
			const posted: TimelineEvent = {
				deliveryId: room.id,
				seq: 2,
				at: at(3),
				kind: "message.posted",
				message: {
					id: messageId,
					authorId: memberId,
					body: "see image",
					mentions: [],
					images: [
						{
							id: imageId,
							name: "shot.png",
							mediaType: "image/png",
							bytes: 42,
						},
					],
				},
			};
			const snapshotState = [joined, posted].reduce(reduceRoom, emptyRoom);
			await store.appendRoomEvents({
				deliveryId: room.id,
				holderId: "node-a",
				epoch: 1,
				events: [joined, posted],
				outboxItems: [
					{
						topic: "run.queued",
						deliveryId: room.id,
						payload: { runId: run1 },
						createdAt: at(3),
					},
				],
				snapshot: { seq: 2, state: snapshotState, updatedAt: at(3) },
			});
			await store.parkRoomLease(room.id, "node-a", 1);

			assert.deepEqual(
				(await store.deliveriesForUser(ana.user.id)).map((item) => item.id),
				[room.id],
			);
			assert.deepEqual(await store.deliveriesForUser(bo.user.id), []);
			const seat = await store.roomSeat(room.id, ana.user.id);
			assert.ok(typeof seat === "object" && seat.member.id === memberId);
			assert.equal(await store.roomSeat(room.id, bo.user.id), "not_member");
			assert.equal(await store.hasImageRef(room.id, imageId), true);
			assert.equal(
				(await store.imageClaim(room.id, imageId))?.status,
				"committed",
			);
			assert.deepEqual(await store.deleteUnboundImageClaim(room.id, imageId), {
				kind: "bound",
			});
			assert.deepEqual(await store.roomSnapshot(room.id), {
				seq: 2,
				state: snapshotState,
			});

			const lease2 = await store.acquireRoomLease(
				room.id,
				"node-b",
				at(4),
				at(15),
			);
			assert.equal(lease2?.epoch, 2);
			await assert.rejects(
				store.appendRoomEvents({
					deliveryId: room.id,
					holderId: "node-a",
					epoch: 1,
					events: [started(room.id, 3)],
				}),
				StaleRoomLeaseError,
			);

			const outbox = await store.claimOutbox("relay-1", at(4), at(20), 10);
			assert.equal(outbox.length, 1);
			assert.deepEqual(
				await store.claimOutbox("relay-2", at(5), at(20), 10),
				[],
			);
			await store.completeOutbox(outbox[0]?.id ?? "", at(5));

			assert.equal(
				await store.insertDurableRun({
					id: run1,
					deliveryId: room.id,
					agentId,
					triggerMessageId: messageId,
					hostKind: "server",
					machineId: null,
					machineName: null,
					runner: "claude-code",
					createdAt: at(3),
				}),
				true,
			);
			assert.equal(
				await store.insertDurableRun({
					id: run1,
					deliveryId: room.id,
					agentId,
					triggerMessageId: messageId,
					hostKind: "server",
					machineId: null,
					machineName: null,
					runner: "claude-code",
					createdAt: at(3),
				}),
				false,
			);
			await store.insertDurableRun({
				id: run2,
				deliveryId: room.id,
				agentId,
				triggerMessageId: messageId,
				hostKind: "server",
				machineId: null,
				machineName: null,
				runner: "claude-code",
				createdAt: at(4),
			});

			const claimed1 = await store.claimServerRun("worker-1", at(5), at(25));
			assert.equal(claimed1?.id, run1);
			assert.equal(claimed1?.leaseEpoch, 1);
			assert.equal(
				await store.claimServerRun("worker-2", at(5), at(25)),
				undefined,
			);

			assert.deepEqual(
				await store.recordDurableRunSteps({
					runId: run1,
					epoch: 0,
					count: 1,
					maxSteps: 2000,
					updatedAt: at(6),
				}),
				{ kind: "fenced" },
			);
			assert.equal(
				await store.settleDurableRun({
					runId: run1,
					epoch: 0,
					updatedAt: at(6),
				}),
				"fenced",
			);
			const settled1 = await store.settleDurableRun({
				runId: run1,
				epoch: 1,
				updatedAt: at(6),
			});
			assert.ok(settled1 !== "fenced" && settled1.status === "finished");

			const claimed2 = await store.claimServerRun("worker-2", at(7), at(25));
			assert.equal(claimed2?.id, run2);
			assert.equal(claimed2?.leaseEpoch, 1);
		});

		test("heartbeatMachine({ register: false }) refuses to resurrect a stopped machine", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			await store.insertUser(ana, at(1));
			const machineId = newId.machine();
			await store.insertMachine(
				{
					id: machineId,
					ownerId: ana.user.id,
					name: "Laptop",
					createdAt: at(1),
				},
				"tok-stop",
			);

			const conn1 = newId.machineConnection();
			const registered = await store.heartbeatMachine({
				id: machineId,
				connectionId: conn1,
				register: true,
				contractVersion: "1.10.0",
				at: at(2),
			});
			assert.deepEqual(registered, {
				replaced: false,
				previousConnectionId: null,
				hurry: false,
			});

			assert.equal(await store.markMachineStopped(machineId), conn1);

			const staleBeat = await store.heartbeatMachine({
				id: machineId,
				connectionId: conn1,
				register: false,
				at: at(3),
			});
			assert.deepEqual(staleBeat, {
				replaced: true,
				previousConnectionId: null,
				hurry: false,
			});

			const stoppedState = await store.machineState(machineId);
			assert.equal(stoppedState?.connectionId, null);
			assert.equal(stoppedState?.intentionalStop, true);
			assert.equal(stoppedState?.lastSeenAt, at(2));

			const conn2 = newId.machineConnection();
			const reregistered = await store.heartbeatMachine({
				id: machineId,
				connectionId: conn2,
				register: true,
				contractVersion: "1.10.0",
				at: at(4),
			});
			assert.deepEqual(reregistered, {
				replaced: false,
				previousConnectionId: null,
				hurry: false,
			});
			const liveState = await store.machineState(machineId);
			assert.equal(liveState?.connectionId, conn2);
			assert.equal(liveState?.intentionalStop, false);
			assert.equal(liveState?.lastSeenAt, at(4));
		});

		test("heartbeatMachine({ register: false }) rejects a replaced connection after the replacement disconnects", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			await store.insertUser(ana, at(1));
			const machineId = newId.machine();
			await store.insertMachine(
				{
					id: machineId,
					ownerId: ana.user.id,
					name: "Laptop",
					createdAt: at(1),
				},
				"tok-replace",
			);

			const conn1 = newId.machineConnection();
			const conn2 = newId.machineConnection();
			await store.heartbeatMachine({
				id: machineId,
				connectionId: conn1,
				register: true,
				contractVersion: "1.10.0",
				at: at(2),
			});
			const replaced = await store.heartbeatMachine({
				id: machineId,
				connectionId: conn2,
				register: true,
				contractVersion: "1.10.0",
				at: at(3),
			});
			assert.deepEqual(replaced, {
				replaced: false,
				previousConnectionId: conn1,
				hurry: false,
			});

			const disconnected = await store.disconnectMachineSession({
				id: machineId,
				connectionId: conn2,
				at: at(4),
				graceMs: 30_000,
			});
			assert.equal(disconnected?.intentional, false);

			const hijackAttempt = await store.heartbeatMachine({
				id: machineId,
				connectionId: conn1,
				register: false,
				at: at(5),
			});
			assert.deepEqual(hijackAttempt, {
				replaced: false,
				expired: true,
				previousConnectionId: null,
				hurry: false,
			});

			const afterConn1 = await store.machineState(machineId);
			assert.equal(afterConn1?.connectionId, null);
			assert.equal(afterConn1?.lastSeenAt, at(3));

			const disconnectedConn2Beat = await store.heartbeatMachine({
				id: machineId,
				connectionId: conn2,
				register: false,
				at: at(6),
			});
			assert.deepEqual(disconnectedConn2Beat, {
				replaced: false,
				expired: true,
				previousConnectionId: null,
				hurry: false,
			});
			assert.equal((await store.machineState(machineId))?.connectionId, null);
		});

		test("fences settleDurableRun and recordDurableRunSteps while reran_pending is true", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const room = delivery("rerun-fence", at(1));
			await store.insertDelivery(room);
			const runId = newId.run();
			const agentId = newId.member();
			const messageId = newId.message();
			assert.equal(
				await store.insertDurableRun({
					id: runId,
					deliveryId: room.id,
					agentId,
					triggerMessageId: messageId,
					hostKind: "server",
					machineId: null,
					machineName: null,
					runner: "claude-code",
					createdAt: at(2),
				}),
				true,
			);
			const claimed = await store.claimServerRun("worker-1", at(3), at(30));
			assert.equal(claimed?.id, runId);
			assert.equal(claimed?.leaseEpoch, 1);

			const markedRerun = await store.renewDurableRunLease({
				runId,
				epoch: 1,
				leaseExpiresAt: at(30),
				reranPending: true,
				updatedAt: at(4),
			});
			assert.equal(markedRerun?.reranPending, true);

			assert.deepEqual(
				await store.recordDurableRunSteps({
					runId,
					epoch: 1,
					batch: 0,
					count: 2,
					maxSteps: 100,
					updatedAt: at(5),
				}),
				{ kind: "fenced" },
			);
			assert.deepEqual(
				await store.recordDurableRunSteps({
					runId,
					count: 2,
					maxSteps: 100,
					updatedAt: at(5),
				}),
				{ kind: "fenced" },
			);
			assert.equal(
				await store.settleDurableRun({
					runId,
					epoch: 1,
					requireNotReranPending: true,
					updatedAt: at(6),
				}),
				"fenced",
			);
			assert.equal((await store.durableRun(runId))?.status, "leased");

			const clearedRerun = await store.renewDurableRunLease({
				runId,
				epoch: 1,
				leaseExpiresAt: at(30),
				reranPending: false,
				updatedAt: at(7),
			});
			assert.equal(clearedRerun?.reranPending, false);

			assert.deepEqual(
				await store.recordDurableRunSteps({
					runId,
					epoch: 1,
					batch: 0,
					count: 2,
					maxSteps: 100,
					updatedAt: at(8),
				}),
				{ kind: "ok", acceptCount: 2, addCutNote: false },
			);
			const settled = await store.settleDurableRun({
				runId,
				epoch: 1,
				requireNotReranPending: true,
				updatedAt: at(9),
			});
			assert.ok(settled !== "fenced" && settled.status === "finished");
		});
	});
}

test("two overlapping PostgreSQL transactions that claim one client ID store one message and both get it", async (t) => {
	const url = await createTestDatabase();
	const first = await openPostgresStore(url);
	t.after(() => first.close());
	const second = await openPostgresStore(url);
	t.after(() => second.close());
	const watcher = new pg.Client({ connectionString: url });
	await watcher.connect();
	t.after(() => watcher.end());
	const room = delivery("room", at(1));
	await first.insertDelivery(room);
	const key = {
		deliveryId: room.id,
		authorId: newId.member(),
		clientMessageId: newId.clientMessage(),
	};
	// As the route does: claim the key, and write the message only if the
	// key is this post's.
	const post = async (store: Store, seq: number) => {
		const id = newId.message();
		const holder = await store.claimClientMessageId(key, id);
		if (holder === id) {
			await store.insertEvents([
				{
					deliveryId: room.id,
					seq,
					at: at(seq),
					kind: "message.posted",
					message: { id, authorId: key.authorId, body: "sent", mentions: [] },
				},
			]);
		}
		return holder;
	};
	let claimed = () => {};
	const firstClaimed = new Promise<void>((resolve) => {
		claimed = resolve;
	});
	let commit = () => {};
	const committing = new Promise<void>((resolve) => {
		commit = resolve;
	});

	const firstAnswer = first.transaction(room.id, async () => {
		const holder = await post(first, 1);
		claimed();
		await committing;
		return holder;
	});
	await firstClaimed;
	const secondAnswer = second.transaction(room.id, () => post(second, 2));
	await eventually(async () => {
		const waiting = await watcher.query<{ count: number }>(
			"SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
		);
		return waiting.rows[0]?.count === 1;
	}, "the second claim waits on the first transaction");
	commit();
	const answers = await Promise.all([firstAnswer, secondAnswer]);

	const mappings = await watcher.query<{ count: number }>(
		"SELECT count(*)::int AS count FROM client_message_ids",
	);
	assert.deepEqual(
		{
			answers,
			messages: (await first.eventsAfter(room.id, 0)).map((event) =>
				event.kind === "message.posted" ? event.message.id : event.kind,
			),
			mappings: mappings.rows[0]?.count,
		},
		{ answers: [answers[0], answers[0]], messages: [answers[0]], mappings: 1 },
	);
});
