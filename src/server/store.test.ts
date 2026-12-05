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
import {
	type DeliveryId,
	newId,
	type OrgId,
} from "../../packages/contract/src/ids.ts";
import { policy } from "../../packages/contract/src/orgs.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { emptyRoom, reduceRoom } from "../../packages/contract/src/room.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	MachineMount,
	MountName,
	Sha256,
	type WorkspaceFileEntry,
} from "../../packages/contract/src/workspaces.ts";
import { deserializeRoomState, serializeRoomState } from "./room-snapshot.ts";
import {
	DatabaseInUseError,
	defaultOrgId,
	StaleRoomLeaseError,
	type Store,
} from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import { createTestDatabase } from "./test-postgres.ts";

const eventually = async (
	check: () => boolean | Promise<boolean>,
	what: string,
) => {
	const deadline = Date.now() + 5000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await delay(10);
	}
};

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

const delivery = (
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

		test("an invite is accepted once, and closing keeps open only invites from makers the rule names", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const makers = {
				platform: person("platform", true),
				owner: person("owner"),
				admin: person("admin"),
				member: person("member"),
				guest: person("guest"),
			};
			await store.createInitialAdmin(makers.platform, at(1));
			for (const maker of [
				makers.owner,
				makers.admin,
				makers.member,
				makers.guest,
			]) {
				await store.insertUser(maker, at(1));
			}
			const team = { id: newId.org(), name: "team", createdAt: at(1) };
			await store.createOrg(team, makers.owner.user.id);
			await store.addOrgMember(team.id, makers.admin.user.id, "admin", at(1));
			await store.addOrgMember(team.id, makers.member.user.id, "member", at(1));
			const invitedTo = async (title: string) => {
				const room = delivery(title, at(1), team.id);
				await store.insertDelivery(room);
				for (const [name, maker] of Object.entries(makers)) {
					await store.insertInvite({
						tokenHash: `${title}-${name}`,
						deliveryId: room.id,
						email: Email.parse(`${name}@example.com`),
						createdBy: maker.user.id,
						createdAt: at(1),
						expiresAt: at(50),
					});
				}
				return room.id;
			};
			const unexpired = async (title: string) => {
				const names: string[] = [];
				for (const name of Object.keys(makers)) {
					const invite = await store.invite(`${title}-${name}`);
					if (invite?.expiresAt === at(50)) names.push(name);
				}
				return names;
			};

			const plain = await invitedTo("plain");
			const seen = await store.invite("plain-platform");
			assert.equal(seen?.deliveryTitle, "plain");
			assert.equal(seen?.inviterName, "platform");
			assert.equal(seen?.acceptedAt, null);
			assert.deepEqual(await store.inviterOf("plain-member"), makers.member);
			assert.equal(await store.acceptInvite("plain-guest", at(2)), true);
			assert.equal(await store.acceptInvite("plain-guest", at(3)), false);
			assert.equal((await store.invite("plain-guest"))?.acceptedAt, at(2));

			await store.closeInvitesNotAllowedBy(
				plain,
				policy.runServerAgents,
				at(4),
			);
			assert.deepEqual(await unexpired("plain"), ["platform", "guest"]);
			assert.equal((await store.invite("plain-owner"))?.expiresAt, at(4));

			await store.setOrgCapability(team.id, "server_agents", true, at(5));
			const granted = await invitedTo("granted");
			await store.closeInvitesNotAllowedBy(
				granted,
				policy.runServerAgents,
				at(6),
			);
			assert.deepEqual(await unexpired("granted"), [
				"platform",
				"owner",
				"admin",
			]);

			const widened = await invitedTo("widened");
			await store.closeInvitesNotAllowedBy(
				widened,
				{
					...policy.runServerAgents,
					by: [...policy.runServerAgents.by, "member"],
				},
				at(7),
			);
			assert.deepEqual(await unexpired("widened"), [
				"platform",
				"owner",
				"admin",
				"member",
			]);
		});

		test("a new server has the default org, which may run server agents, and its first account owns it", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			const bo = person("bo", true);
			assert.deepEqual(await store.orgStanding(defaultOrgId, ana.user.id), {
				id: defaultOrgId,
				name: "默认团队",
				role: null,
				capabilities: ["server_agents"],
			});
			assert.deepEqual(await store.orgMembers(defaultOrgId), []);

			assert.equal(await store.createInitialAdmin(ana, at(1)), true);
			assert.equal(await store.createInitialAdmin(bo, at(2)), false);

			assert.deepEqual(await store.orgsOf(ana.user.id), [
				{
					id: defaultOrgId,
					name: "默认团队",
					role: "owner",
					capabilities: ["server_agents"],
				},
			]);
			assert.deepEqual(await store.orgsOf(bo.user.id), []);
			assert.deepEqual(await store.orgMembers(defaultOrgId), [
				{
					id: ana.user.id,
					displayName: "ana",
					email: ana.user.email,
					role: "owner",
				},
			]);
		});

		test("an org starts with its owner and no capabilities, takes each person once, and lists orgs in the order they were joined", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			const bo = person("bo");
			const cy = person("cy");
			await store.createInitialAdmin(ana, at(1));
			await store.insertUser(bo, at(1));
			await store.insertUser(cy, at(1));
			const team = { id: newId.org(), name: "团队", createdAt: at(2) };
			await store.createOrg(team, bo.user.id);

			assert.equal(
				await store.addOrgMember(team.id, cy.user.id, "member", at(3)),
				true,
			);
			assert.equal(
				await store.addOrgMember(team.id, cy.user.id, "admin", at(4)),
				false,
			);
			assert.equal(
				await store.addOrgMember(defaultOrgId, cy.user.id, "member", at(5)),
				true,
			);

			assert.deepEqual(await store.orgsOf(bo.user.id), [
				{ id: team.id, name: "团队", role: "owner", capabilities: [] },
			]);
			assert.deepEqual(await store.orgsOf(cy.user.id), [
				{ id: team.id, name: "团队", role: "member", capabilities: [] },
				{
					id: defaultOrgId,
					name: "默认团队",
					role: "member",
					capabilities: ["server_agents"],
				},
			]);
			assert.deepEqual(await store.orgMembers(team.id), [
				{
					id: bo.user.id,
					displayName: "bo",
					email: bo.user.email,
					role: "owner",
				},
				{
					id: cy.user.id,
					displayName: "cy",
					email: cy.user.email,
					role: "member",
				},
			]);
			assert.deepEqual(await store.orgStanding(team.id, ana.user.id), {
				id: team.id,
				name: "团队",
				role: null,
				capabilities: [],
			});
			assert.equal(
				await store.orgStanding(newId.org(), ana.user.id),
				undefined,
			);
		});

		test("a new account joins the org it is made for, and none is kept when its email is taken or its org is missing", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			await store.createInitialAdmin(ana, at(1));
			const team = { id: newId.org(), name: "团队", createdAt: at(1) };
			await store.createOrg(team, ana.user.id);
			const insert = (account: typeof ana, orgId = team.id) =>
				store.transaction("accounts", () =>
					store.insertUserIfAbsent(account, at(2), { orgId, role: "member" }),
				);
			const bo = person("bo");
			const anotherBo = person("bo");
			const cy = person("cy");

			assert.equal(await insert(bo), true);
			assert.equal(await insert(anotherBo), false);
			await assert.rejects(insert(cy, newId.org()));
			assert.deepEqual(await store.orgsOf(bo.user.id), [
				{ id: team.id, name: "团队", role: "member", capabilities: [] },
			]);
			assert.equal(await store.accountById(anotherBo.user.id), undefined);
			assert.equal(await store.accountById(cy.user.id), undefined);
		});

		test("a capability is granted and revoked once each way, and the org reads what it holds", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			await store.createInitialAdmin(ana, at(1));
			const team = { id: newId.org(), name: "team", createdAt: at(2) };
			await store.createOrg(team, ana.user.id);

			for (const second of [3, 4]) {
				assert.deepEqual(
					await store.setOrgCapability(
						team.id,
						"server_agents",
						true,
						at(second),
					),
					["server_agents"],
				);
			}
			assert.deepEqual(
				(await store.orgStanding(team.id, ana.user.id))?.capabilities,
				["server_agents"],
			);
			for (const second of [5, 6]) {
				assert.deepEqual(
					await store.setOrgCapability(
						team.id,
						"server_agents",
						false,
						at(second),
					),
					[],
				);
			}
			assert.deepEqual(await store.orgsOf(ana.user.id), [
				{
					id: defaultOrgId,
					name: "默认团队",
					role: "owner",
					capabilities: ["server_agents"],
				},
				{ id: team.id, name: "team", role: "owner", capabilities: [] },
			]);
		});

		test("lists an org's deliveries, all of them or the ones a person sits in, newest first", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			const bo = person("bo");
			await store.createInitialAdmin(ana, at(1));
			await store.insertUser(bo, at(1));
			const team = { id: newId.org(), name: "team", createdAt: at(1) };
			await store.createOrg(team, bo.user.id);
			const older = delivery("older", at(1), team.id);
			const newer = delivery("newer", at(2), team.id);
			const home = delivery("home", at(3));
			for (const room of [older, newer, home]) {
				await store.insertDelivery(room);
			}
			for (const room of [older, home]) {
				await store.insertEvents([
					{
						deliveryId: room.id,
						seq: 1,
						at: at(4),
						kind: "member.joined",
						member: {
							id: newId.member(),
							kind: "human",
							userId: bo.user.id,
							handle: Handle.parse("bo"),
							displayName: "bo",
							role: "member",
						},
					},
				]);
			}

			assert.deepEqual(await store.deliveriesInOrg(team.id), [newer, older]);
			assert.deepEqual(await store.deliveriesInOrgFor(team.id, bo.user.id), [
				older,
			]);
			assert.deepEqual(
				await store.deliveriesInOrgFor(defaultOrgId, bo.user.id),
				[home],
			);
			assert.deepEqual(
				await store.deliveriesInOrgFor(team.id, ana.user.id),
				[],
			);
			assert.deepEqual(await store.deliveriesForUser(bo.user.id), [
				home,
				older,
			]);
			assert.deepEqual(await store.delivery(newer.id), newer);
		});

		test("an org invite is read with its org and inviter, and accepted once", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			await store.createInitialAdmin(ana, at(1));
			const team = { id: newId.org(), name: "团队", createdAt: at(1) };
			await store.createOrg(team, ana.user.id);
			const email = Email.parse("cy@example.com");
			await store.insertOrgInvite({
				tokenHash: "join",
				orgId: team.id,
				email,
				role: "admin",
				createdBy: ana.user.id,
				createdAt: at(2),
				expiresAt: at(50),
			});

			assert.deepEqual(await store.orgInvite("join"), {
				tokenHash: "join",
				orgId: team.id,
				orgName: "团队",
				email,
				role: "admin",
				createdBy: ana.user.id,
				inviterName: "ana",
				createdAt: at(2),
				expiresAt: at(50),
				acceptedAt: null,
			});
			assert.equal(await store.orgInvite("unknown"), undefined);
			assert.equal(await store.acceptOrgInvite("join", at(3)), true);
			assert.equal(await store.acceptOrgInvite("join", at(4)), false);
			assert.equal((await store.orgInvite("join"))?.acceptedAt, at(3));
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

		test("stores machine mounts on heartbeat, preserves them when omitted, and updates workspaces, syncs, and versioned room artifacts", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const ana = person("ana", true);
			await store.createInitialAdmin(ana, at(1));
			const room = delivery("universal-workspace", at(1));
			await store.insertDelivery(room);
			const machineId = newId.machine();
			await store.insertMachine(
				{
					id: machineId,
					ownerId: ana.user.id,
					name: "Workstation",
					createdAt: at(1),
				},
				"tok-mounts",
			);

			assert.deepEqual((await store.machineState(machineId))?.mounts, []);
			const conn = newId.machineConnection();
			const mounts = [
				MachineMount.parse({ name: "repo", label: "Main Repo" }),
				MachineMount.parse({ name: "assets", label: "Design Assets" }),
			];
			await store.heartbeatMachine({
				id: machineId,
				connectionId: conn,
				register: true,
				contractVersion: "2.0.0",
				mounts,
				at: at(2),
			});
			assert.deepEqual((await store.machineState(machineId))?.mounts, mounts);

			await store.heartbeatMachine({
				id: machineId,
				connectionId: conn,
				at: at(3),
			});
			assert.deepEqual((await store.machineState(machineId))?.mounts, mounts);

			const updatedMounts = [
				MachineMount.parse({ name: "docs", label: "Docs" }),
			];
			await store.heartbeatMachine({
				id: machineId,
				connectionId: conn,
				mounts: updatedMounts,
				at: at(4),
			});
			assert.deepEqual(
				(await store.machineState(machineId))?.mounts,
				updatedMounts,
			);

			const member1 = newId.member();
			const member2 = newId.member();
			const ws1Id = newId.workspace();
			const ws2Id = newId.workspace();
			const ws1 = await store.insertWorkspace({
				id: ws1Id,
				deliveryId: room.id,
				memberId: member1,
				hostKind: "server",
				machineId: null,
				backing: { kind: "remote-desk" },
				syncMode: "auto",
				createdAt: at(5),
				updatedAt: at(5),
			});
			assert.equal(ws1.remoteRevision, 0);
			assert.deepEqual(ws1.manifest, []);
			assert.equal(ws1.lastSyncedAt, null);

			const ws2 = await store.insertWorkspace({
				id: ws2Id,
				deliveryId: room.id,
				memberId: member2,
				hostKind: "machine",
				machineId,
				backing: {
					kind: "host-mount",
					mountName: MountName.parse("docs"),
				},
				syncMode: "manual",
				createdAt: at(6),
				updatedAt: at(6),
			});
			assert.deepEqual(await store.workspace(ws1Id), ws1);
			assert.deepEqual(await store.workspaceByMember(room.id, member2), ws2);
			assert.deepEqual(await store.workspacesOfDelivery(room.id), [ws1, ws2]);

			const switched = await store.updateWorkspacePolicy({
				id: ws2Id,
				syncMode: "auto",
				updatedAt: at(7),
			});
			assert.equal(switched?.syncMode, "auto");
			assert.equal(switched?.updatedAt, at(7));

			const sha1 = Sha256.parse("a".repeat(64));
			const sha2 = Sha256.parse("b".repeat(64));
			const files1: readonly WorkspaceFileEntry[] = [
				{
					path: ArtifactName.parse("slides/deck.pptx"),
					bytes: 2048,
					sha256: sha1,
					mediaType:
						"application/vnd.openxmlformats-officedocument.presentationml.presentation",
				},
			];
			const committed1 = await store.commitWorkspaceManifest({
				id: ws1Id,
				expectedRevision: 0,
				files: files1,
				syncedAt: at(8),
			});
			assert.equal(committed1.ok, true);
			if (committed1.ok) {
				assert.equal(committed1.workspace.remoteRevision, 1);
				assert.deepEqual(committed1.workspace.manifest, files1);
				assert.equal(committed1.workspace.lastSyncedAt, at(8));
			}

			assert.deepEqual(
				await store.commitWorkspaceManifest({
					id: ws1Id,
					expectedRevision: 0,
					files: [],
					syncedAt: at(9),
				}),
				{ ok: false, kind: "conflict", currentRevision: 1 },
			);
			assert.deepEqual(
				await store.commitWorkspaceManifest({
					id: newId.workspace(),
					expectedRevision: 0,
					files: [],
					syncedAt: at(9),
				}),
				{ ok: false, kind: "not-found" },
			);

			const sync1 = await store.enqueueWorkspaceSync({
				id: newId.workspaceSync(),
				workspaceId: ws2Id,
				deliveryId: room.id,
				machineId,
				direction: "pull",
				requestedBy: member1,
				createdAt: at(10),
			});
			const sync2 = await store.enqueueWorkspaceSync({
				id: newId.workspaceSync(),
				workspaceId: ws2Id,
				deliveryId: room.id,
				machineId,
				direction: "push",
				requestedBy: null,
				createdAt: at(11),
			});
			assert.equal(sync1.status, "pending");
			assert.equal(sync2.status, "pending");

			const claimed = await store.claimPendingWorkspaceSyncs(machineId, at(12));
			assert.deepEqual(
				claimed.map((item) => [item.id, item.status]),
				[
					[sync1.id, "running"],
					[sync2.id, "running"],
				],
			);
			assert.deepEqual(
				await store.claimPendingWorkspaceSyncs(machineId, at(13)),
				[],
			);

			assert.equal(
				await store.completeWorkspaceSync({
					syncId: sync1.id,
					machineId: newId.machine(),
					ok: true,
					updatedAt: at(14),
				}),
				undefined,
			);
			const completed1 = await store.completeWorkspaceSync({
				syncId: sync1.id,
				machineId,
				ok: true,
				updatedAt: at(14),
			});
			assert.equal(completed1?.status, "completed");
			assert.equal(completed1?.errorText, null);

			const failed2 = await store.completeWorkspaceSync({
				syncId: sync2.id,
				machineId,
				ok: false,
				error: "disk full",
				updatedAt: at(15),
			});
			assert.equal(failed2?.status, "failed");
			assert.equal(failed2?.errorText, "disk full");
			assert.equal(
				await store.completeWorkspaceSync({
					syncId: sync2.id,
					machineId,
					ok: true,
					updatedAt: at(16),
				}),
				undefined,
			);

			const deckLineage = ArtifactName.parse("deck.pptx");
			const notesLineage = ArtifactName.parse("notes.md");
			const art1Id = newId.artifact();
			const art2Id = newId.artifact();
			const art3Id = newId.artifact();
			const art1 = await store.insertRoomArtifact({
				id: art1Id,
				deliveryId: room.id,
				lineageKey: deckLineage,
				name: deckLineage,
				mediaType:
					"application/vnd.openxmlformats-officedocument.presentationml.presentation",
				bytes: 100,
				sha256: sha1,
				objectKey: `artifacts/${room.id}/${art1Id}`,
				createdBy: member1,
				runId: null,
				workspaceId: ws1Id,
				summary: "initial draft",
				createdAt: at(17),
			});
			assert.equal(art1.version, 1);
			assert.equal(art1.parentArtifactId, null);
			assert.equal(art1.summary, "initial draft");

			const art2 = await store.insertRoomArtifact({
				id: art2Id,
				deliveryId: room.id,
				lineageKey: notesLineage,
				name: notesLineage,
				mediaType: "text/markdown",
				bytes: 50,
				sha256: sha2,
				objectKey: `artifacts/${room.id}/${art2Id}`,
				createdBy: member2,
				runId: newId.run(),
				workspaceId: ws2Id,
				createdAt: at(18),
			});
			assert.equal(art2.version, 1);
			assert.equal(art2.parentArtifactId, null);
			assert.equal("summary" in art2, false);

			const art3 = await store.insertRoomArtifact({
				id: art3Id,
				deliveryId: room.id,
				lineageKey: deckLineage,
				name: deckLineage,
				mediaType:
					"application/vnd.openxmlformats-officedocument.presentationml.presentation",
				bytes: 200,
				sha256: sha2,
				objectKey: `artifacts/${room.id}/${art3Id}`,
				createdBy: member1,
				runId: null,
				workspaceId: ws1Id,
				summary: "v2 polish",
				createdAt: at(19),
			});
			assert.equal(art3.version, 2);
			assert.equal(art3.parentArtifactId, art1Id);

			assert.deepEqual(await store.roomArtifact(room.id, art3Id), art3);
			assert.equal(
				await store.roomArtifact(newId.delivery(), art3Id),
				undefined,
			);
			assert.deepEqual(await store.latestRoomArtifacts(room.id), [art2, art3]);
		});

		test("serializes and deserializes room snapshots with artifacts and workspaces, and loads legacy v1 snapshots without them", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const room = delivery("snapshot-room", at(1));
			await store.insertDelivery(room);
			const deliveryId = room.id;
			const memberId = newId.member();
			const agentId = newId.member();
			const workspaceId = newId.workspace();
			const artifactId = newId.artifact();
			const sha = Sha256.parse("c".repeat(64));
			const events: TimelineEvent[] = [
				{
					deliveryId,
					seq: 1,
					at: at(1),
					kind: "member.joined",
					member: {
						id: agentId,
						kind: "agent",
						handle: Handle.parse("writer"),
						displayName: "Writer",
						agent: {
							runner: "claude-code",
							model: "claude-opus-5-5",
							host: { kind: "server" },
							permissions: defaultClaudePermissions,
							workspace: {
								id: workspaceId,
								backing: { kind: "remote-desk" },
								syncMode: "auto",
							},
						},
					},
				},
				{
					deliveryId,
					seq: 2,
					at: at(2),
					kind: "artifact.published",
					artifact: {
						id: artifactId,
						lineageKey: ArtifactName.parse("report.pdf"),
						name: ArtifactName.parse("report.pdf"),
						version: 1,
						parentArtifactId: null,
						source: {
							kind: "file",
							mediaType: "application/pdf",
							bytes: 1234,
							sha256: sha,
						},
						createdBy: agentId,
						runId: null,
						workspaceId,
						summary: "Q4 summary",
					},
				},
				{
					deliveryId,
					seq: 3,
					at: at(3),
					kind: "artifact.accepted",
					artifactId,
					lineageKey: ArtifactName.parse("report.pdf"),
					acceptedBy: memberId,
					strategy: "manual",
					note: "looks good",
				},
				{
					deliveryId,
					seq: 4,
					at: at(4),
					kind: "workspace.updated",
					workspaceId,
					memberId: agentId,
					syncMode: "manual",
					remoteRevision: 3,
					lastSyncedAt: at(4),
				},
			];
			const state = events.reduce(reduceRoom, emptyRoom);
			const roundTripped = deserializeRoomState(serializeRoomState(state));
			assert.deepEqual(roundTripped, state);

			await store.saveRoomSnapshot(deliveryId, 4, state, at(4));
			assert.deepEqual(await store.roomSnapshot(deliveryId), {
				seq: 4,
				state,
			});

			const legacyPayload = JSON.stringify({
				version: 1,
				lastSeq: 0,
				members: [],
				items: [],
				runs: [],
			});
			const legacyState = deserializeRoomState(legacyPayload);
			assert.deepEqual(legacyState, emptyRoom);
		});

		test("tracks claim ownership, epochs, renewal, reclamation, and workspace exclusion for server workspace syncs", async (t) => {
			const { store } = await open();
			t.after(() => store.close());
			const room = delivery("server-sync-claims", at(1));
			await store.insertDelivery(room);
			const memberId = newId.member();
			const workspaceId = newId.workspace();
			await store.insertWorkspace({
				id: workspaceId,
				deliveryId: room.id,
				memberId,
				hostKind: "server",
				machineId: null,
				backing: { kind: "remote-desk" },
				syncMode: "manual",
				createdAt: at(1),
				updatedAt: at(1),
			});

			const sync1 = await store.enqueueWorkspaceSync({
				id: newId.workspaceSync(),
				workspaceId,
				deliveryId: room.id,
				machineId: null,
				direction: "push",
				requestedBy: memberId,
				createdAt: at(2),
			});
			const sync2 = await store.enqueueWorkspaceSync({
				id: newId.workspaceSync(),
				workspaceId,
				deliveryId: room.id,
				machineId: null,
				direction: "both",
				requestedBy: memberId,
				createdAt: at(3),
			});
			assert.equal(sync1.claimOwner, null);
			assert.equal(sync1.claimEpoch, 0);

			// Claiming must pick at most one sync per workspace and bump epoch 0 -> 1.
			const claimed1 = await store.claimPendingServerWorkspaceSyncs(
				"worker-a",
				at(4),
				at(0),
			);
			assert.equal(claimed1.length, 1);
			assert.equal(claimed1[0]?.id, sync1.id);
			assert.equal(claimed1[0]?.claimOwner, "worker-a");
			assert.equal(claimed1[0]?.claimEpoch, 1);

			// While sync1 is fresh, another worker cannot reclaim sync1 or claim sync2 on the same workspace.
			assert.deepEqual(
				await store.claimPendingServerWorkspaceSyncs("worker-b", at(5), at(3)),
				[],
			);

			// Renewing with mismatched owner or epoch fails; matching claim advances updatedAt.
			assert.equal(
				await store.renewServerWorkspaceSync({
					syncId: sync1.id,
					claimOwner: "worker-b",
					claimEpoch: 1,
					updatedAt: at(6),
				}),
				undefined,
			);
			assert.equal(
				await store.renewServerWorkspaceSync({
					syncId: sync1.id,
					claimOwner: "worker-a",
					claimEpoch: 2,
					updatedAt: at(6),
				}),
				undefined,
			);
			const renewed = await store.renewServerWorkspaceSync({
				syncId: sync1.id,
				claimOwner: "worker-a",
				claimEpoch: 1,
				updatedAt: at(6),
			});
			assert.equal(renewed?.updatedAt, at(6));
			assert.equal(renewed?.claimEpoch, 1);

			// Because updatedAt was renewed to at(6), staleBeforeIso=at(5) does NOT reclaim sync1.
			assert.deepEqual(
				await store.claimPendingServerWorkspaceSyncs("worker-b", at(7), at(5)),
				[],
			);

			// Once stale (updatedAt <= staleBeforeIso), worker-b reclaims sync1 with epoch 2.
			const reclaimed = await store.claimPendingServerWorkspaceSyncs(
				"worker-b",
				at(10),
				at(6),
			);
			assert.equal(reclaimed.length, 1);
			assert.equal(reclaimed[0]?.id, sync1.id);
			assert.equal(reclaimed[0]?.claimOwner, "worker-b");
			assert.equal(reclaimed[0]?.claimEpoch, 2);

			// Stale worker-a (epoch 1) is fenced from renewing, releasing, or completing sync1.
			assert.equal(
				await store.renewServerWorkspaceSync({
					syncId: sync1.id,
					claimOwner: "worker-a",
					claimEpoch: 1,
					updatedAt: at(11),
				}),
				undefined,
			);
			assert.equal(
				await store.releaseServerWorkspaceSync({
					syncId: sync1.id,
					claimOwner: "worker-a",
					claimEpoch: 1,
					updatedAt: at(11),
				}),
				undefined,
			);
			assert.equal(
				await store.completeServerWorkspaceSync({
					syncId: sync1.id,
					claimOwner: "worker-a",
					claimEpoch: 1,
					ok: false,
					error: "stale failure",
					updatedAt: at(11),
				}),
				undefined,
			);
			const stillWorkerB = await store.workspaceSync(sync1.id);
			assert.equal(stillWorkerB?.status, "running");
			assert.equal(stillWorkerB?.claimOwner, "worker-b");
			assert.equal(stillWorkerB?.claimEpoch, 2);

			// Graceful release returns sync1 to pending without resetting claimEpoch, so the next claim bumps to 3.
			const released = await store.releaseServerWorkspaceSync({
				syncId: sync1.id,
				claimOwner: "worker-b",
				claimEpoch: 2,
				updatedAt: at(12),
			});
			assert.equal(released?.status, "pending");
			assert.equal(released?.claimOwner, null);
			assert.equal(released?.claimEpoch, 2);

			const reclaimedAgain = await store.claimPendingServerWorkspaceSyncs(
				"worker-c",
				at(13),
				at(10),
			);
			assert.equal(reclaimedAgain.length, 1);
			assert.equal(reclaimedAgain[0]?.id, sync1.id);
			assert.equal(reclaimedAgain[0]?.claimOwner, "worker-c");
			assert.equal(reclaimedAgain[0]?.claimEpoch, 3);

			const done1 = await store.completeServerWorkspaceSync({
				syncId: sync1.id,
				claimOwner: "worker-c",
				claimEpoch: 3,
				ok: true,
				updatedAt: at(14),
			});
			assert.equal(done1?.status, "completed");

			// An active leased server run on the same workspace blocks sync2 from being claimed
			// until the run lease expires or settles.
			const runId = newId.run();
			await store.insertDurableRun({
				id: runId,
				deliveryId: room.id,
				agentId: memberId,
				triggerMessageId: newId.message(),
				queuedSeq: 1,
				hostKind: "server",
				machineId: null,
				machineName: null,
				runner: "claude-code",
				createdAt: at(14),
			});
			const leased = await store.claimServerRun("worker-run", at(15), at(20));
			assert.equal(leased?.id, runId);
			assert.deepEqual(
				await store.claimPendingServerWorkspaceSyncs(
					"worker-c",
					at(16),
					at(12),
				),
				[],
			);
			await store.settleDurableRun({
				runId,
				epoch: leased?.leaseEpoch,
				updatedAt: at(17),
			});

			const claimed2 = await store.claimPendingServerWorkspaceSyncs(
				"worker-c",
				at(18),
				at(12),
			);
			assert.equal(claimed2.length, 1);
			assert.equal(claimed2[0]?.id, sync2.id);
			assert.equal(claimed2[0]?.claimEpoch, 1);

			// Reciprocal check: while sync2 is running on memberId's workspace,
			// claimServerRun skips memberId's queued run without blocking another
			// agent's run, and claims memberId's run once sync2 finishes.
			const blockedRunId = newId.run();
			const otherMemberId = newId.member();
			const otherRunId = newId.run();
			await store.insertDurableRun({
				id: blockedRunId,
				deliveryId: room.id,
				agentId: memberId,
				triggerMessageId: newId.message(),
				queuedSeq: 2,
				hostKind: "server",
				machineId: null,
				machineName: null,
				runner: "claude-code",
				createdAt: at(19),
			});
			await store.insertDurableRun({
				id: otherRunId,
				deliveryId: room.id,
				agentId: otherMemberId,
				triggerMessageId: newId.message(),
				queuedSeq: 3,
				hostKind: "server",
				machineId: null,
				machineName: null,
				runner: "claude-code",
				createdAt: at(19),
			});

			const claimedOther = await store.claimServerRun(
				"worker-run",
				at(20),
				at(25),
			);
			assert.equal(claimedOther?.id, otherRunId);
			assert.equal(
				await store.claimServerRun("worker-run", at(20), at(25)),
				undefined,
			);

			await store.completeServerWorkspaceSync({
				syncId: sync2.id,
				claimOwner: "worker-c",
				claimEpoch: 1,
				ok: true,
				updatedAt: at(21),
			});
			const unblockedRun = await store.claimServerRun(
				"worker-run",
				at(22),
				at(27),
			);
			assert.equal(unblockedRun?.id, blockedRunId);

			// enqueueOrClaimServerWorkspaceSync queues while a run is leased, then claims immediately once idle.
			const queuedBehindRun = await store.enqueueOrClaimServerWorkspaceSync({
				id: newId.workspaceSync(),
				workspaceId,
				deliveryId: room.id,
				direction: "pull",
				requestedBy: memberId,
				claimOwner: "http-node-1",
				createdAt: at(23),
				claimImmediately: true,
			});
			assert.equal(queuedBehindRun.kind, "queued");
			assert.equal(queuedBehindRun.sync.status, "pending");

			await store.settleDurableRun({
				runId: blockedRunId,
				epoch: unblockedRun?.leaseEpoch,
				updatedAt: at(24),
			});
			// Drain the queued sync before testing immediate claim on an idle workspace.
			const [drained] = await store.claimPendingServerWorkspaceSyncs(
				"worker-c",
				at(25),
				at(12),
			);
			assert.equal(drained?.id, queuedBehindRun.sync.id);
			await store.completeServerWorkspaceSync({
				syncId: queuedBehindRun.sync.id,
				claimOwner: "worker-c",
				claimEpoch: drained?.claimEpoch ?? 0,
				ok: true,
				updatedAt: at(26),
			});

			const immediate = await store.enqueueOrClaimServerWorkspaceSync({
				id: newId.workspaceSync(),
				workspaceId,
				deliveryId: room.id,
				direction: "pull",
				requestedBy: memberId,
				claimOwner: "http-node-1",
				createdAt: at(27),
				claimImmediately: true,
			});
			assert.equal(immediate.kind, "claimed");
			assert.equal(immediate.sync.status, "running");
			assert.equal(immediate.sync.claimOwner, "http-node-1");
			assert.equal(immediate.sync.claimEpoch, 1);

			// While the inline HTTP claim is running, another inline claim queues and claimServerRun is blocked.
			const queuedBehindInline = await store.enqueueOrClaimServerWorkspaceSync({
				id: newId.workspaceSync(),
				workspaceId,
				deliveryId: room.id,
				direction: "push",
				requestedBy: memberId,
				claimOwner: "http-node-2",
				createdAt: at(28),
				claimImmediately: true,
			});
			assert.equal(queuedBehindInline.kind, "queued");
			await store.completeServerWorkspaceSync({
				syncId: immediate.sync.id,
				claimOwner: "http-node-1",
				claimEpoch: 1,
				ok: true,
				updatedAt: at(29),
			});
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

test("simultaneous PostgreSQL claimServerRun and claimPendingServerWorkspaceSyncs are strictly mutually exclusive on the same workspace", async (t) => {
	const url = await createTestDatabase();
	const first = await openPostgresStore(url);
	t.after(() => first.close());
	const second = await openPostgresStore(url);
	t.after(() => second.close());

	const room = delivery("pg-mutex-room", at(1));
	await first.insertDelivery(room);
	const memberId = newId.member();
	const workspaceId = newId.workspace();
	await first.insertWorkspace({
		id: workspaceId,
		deliveryId: room.id,
		memberId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		createdAt: at(1),
		updatedAt: at(1),
	});

	for (let round = 0; round < 12; round += 1) {
		const baseSec = 10 + round * 10;
		const runId = newId.run();
		await first.insertDurableRun({
			id: runId,
			deliveryId: room.id,
			agentId: memberId,
			triggerMessageId: newId.message(),
			queuedSeq: round + 1,
			hostKind: "server",
			machineId: null,
			machineName: null,
			runner: "claude-code",
			createdAt: at(baseSec),
		});
		const sync = await first.enqueueWorkspaceSync({
			id: newId.workspaceSync(),
			workspaceId,
			deliveryId: room.id,
			machineId: null,
			direction: "push",
			requestedBy: memberId,
			createdAt: at(baseSec),
		});

		const [claimedRun, claimedSyncs] = await Promise.all([
			first.claimServerRun("worker-run", at(baseSec + 1), at(baseSec + 8)),
			second.claimPendingServerWorkspaceSyncs(
				"worker-sync",
				at(baseSec + 1),
				at(baseSec - 5),
			),
		]);

		// Exactly one of the two claims must win — never both.
		assert.notEqual(
			claimedRun !== undefined,
			claimedSyncs.length === 1,
			`round ${round}: run=${claimedRun?.id ?? "none"}, syncs=${claimedSyncs.length}`,
		);

		if (claimedRun !== undefined) {
			assert.equal(claimedRun.id, runId);
			await first.settleDurableRun({
				runId: claimedRun.id,
				epoch: claimedRun.leaseEpoch,
				updatedAt: at(baseSec + 2),
			});
			const afterRunSyncs = await second.claimPendingServerWorkspaceSyncs(
				"worker-sync",
				at(baseSec + 3),
				at(baseSec - 5),
			);
			assert.equal(afterRunSyncs.length, 1);
			assert.equal(afterRunSyncs[0]?.id, sync.id);
			await second.completeServerWorkspaceSync({
				syncId: sync.id,
				claimOwner: "worker-sync",
				claimEpoch: afterRunSyncs[0]?.claimEpoch ?? 0,
				ok: true,
				updatedAt: at(baseSec + 4),
			});
		} else {
			assert.equal(claimedSyncs[0]?.id, sync.id);
			await second.completeServerWorkspaceSync({
				syncId: sync.id,
				claimOwner: "worker-sync",
				claimEpoch: claimedSyncs[0]?.claimEpoch ?? 0,
				ok: true,
				updatedAt: at(baseSec + 2),
			});
			const afterSyncRun = await first.claimServerRun(
				"worker-run",
				at(baseSec + 3),
				at(baseSec + 9),
			);
			assert.equal(afterSyncRun?.id, runId);
			await first.settleDurableRun({
				runId,
				epoch: afterSyncRun?.leaseEpoch,
				updatedAt: at(baseSec + 4),
			});
		}
	}

	// Also verify inline HTTP sync immediate claims serialize atomically against claimServerRun.
	for (let round = 0; round < 6; round += 1) {
		const baseSec = 200 + round * 10;
		const runId = newId.run();
		await first.insertDurableRun({
			id: runId,
			deliveryId: room.id,
			agentId: memberId,
			triggerMessageId: newId.message(),
			queuedSeq: 100 + round,
			hostKind: "server",
			machineId: null,
			machineName: null,
			runner: "claude-code",
			createdAt: at(baseSec),
		});
		const inlineId = newId.workspaceSync();
		const [claimedRun, inlineResult] = await Promise.all([
			first.claimServerRun("worker-run", at(baseSec + 1), at(baseSec + 8)),
			second.enqueueOrClaimServerWorkspaceSync({
				id: inlineId,
				workspaceId,
				deliveryId: room.id,
				direction: "pull",
				requestedBy: memberId,
				claimOwner: "http-node",
				createdAt: at(baseSec + 1),
				claimImmediately: true,
			}),
		]);
		assert.notEqual(inlineResult.kind, "not_found");
		assert.notEqual(
			claimedRun !== undefined,
			inlineResult.kind === "claimed",
			`inline round ${round}: run=${claimedRun?.id ?? "none"}, inline=${inlineResult.kind}`,
		);
		if (claimedRun !== undefined) {
			await first.settleDurableRun({
				runId: claimedRun.id,
				epoch: claimedRun.leaseEpoch,
				updatedAt: at(baseSec + 2),
			});
			const [drained] = await second.claimPendingServerWorkspaceSyncs(
				"worker-sync",
				at(baseSec + 3),
				at(baseSec - 5),
			);
			assert.equal(drained?.id, inlineId);
			await second.completeServerWorkspaceSync({
				syncId: inlineId,
				claimOwner: "worker-sync",
				claimEpoch: drained?.claimEpoch ?? 0,
				ok: true,
				updatedAt: at(baseSec + 4),
			});
		} else {
			assert.equal(inlineResult.kind, "claimed");
			await second.completeServerWorkspaceSync({
				syncId: inlineId,
				claimOwner: "http-node",
				claimEpoch: inlineResult.sync.claimEpoch,
				ok: true,
				updatedAt: at(baseSec + 2),
			});
			const afterInlineRun = await first.claimServerRun(
				"worker-run",
				at(baseSec + 3),
				at(baseSec + 9),
			);
			assert.equal(afterInlineRun?.id, runId);
			await first.settleDurableRun({
				runId,
				epoch: afterInlineRun?.leaseEpoch,
				updatedAt: at(baseSec + 4),
			});
		}
	}
});
