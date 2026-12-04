import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Handle } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { finishRun } from "./decisions.ts";
import { openRooms } from "./rooms.ts";
import { defaultOrgId, StaleRoomLeaseError } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-rooms-"));
	dirs.push(dir);
	return dir;
};

const silent = createLogger(() => {});

const person = (name: string, isAdmin: boolean): User => ({
	id: newId.user(),
	email: Email.parse(`${name}@example.com`),
	displayName: name,
	isAdmin,
});

const open = async () => {
	const dataDir = tempDir();
	const store = await openPostgresStore(await createTestDatabase());
	const rooms = await openRooms({ dataDir, store, log: silent });
	return { dataDir, store, rooms };
};

test("a delivery without a chosen directory is created there and registered", async (t) => {
	const { dataDir, store, rooms } = await open();
	t.after(async () => {
		await rooms.close();
		await store.close();
	});
	const ana = person("ana", false);

	const created = await rooms.create(
		ana,
		{
			title: "Ship the beta",
			brief: "notes",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: false },
	);

	assert.equal(created.ok, true);
	if (!created.ok) return;
	const workspace = join(dataDir, "workspaces", created.delivery.id);
	assert.equal(created.delivery.workspaceDir, null);
	assert.equal(created.delivery.brief, "notes");
	assert.equal(statSync(join(workspace, ".git")).isDirectory(), true);
	const room = await rooms.activate(created.delivery.id);
	assert.equal(room?.delivery.workspaceDir, workspace);
	const [owner] = room?.state().members ?? [];
	assert.equal(owner?.kind, "human");
	assert.equal(owner?.kind === "human" ? owner.userId : undefined, ana.id);
	assert.deepEqual(
		(await store.deliveries()).map((delivery) => delivery.id),
		[created.delivery.id],
	);
});

test("an administrator's workspace is the directory the path really points at", async (t) => {
	const { store, rooms } = await open();
	t.after(async () => {
		await rooms.close();
		await store.close();
	});
	const root = tempDir();
	mkdirSync(join(root, "repo", "nested"), { recursive: true });
	mkdirSync(join(root, "repo", "project"));
	symlinkSync(join(root, "repo", "nested"), join(root, "link"));

	const created = await rooms.create(
		person("ana", true),
		{
			title: "Through a link",
			brief: "",
			workspaceDir: `${root}/link/../project`,
		},
		{ id: defaultOrgId, mayChooseWorkspace: true },
	);

	assert.equal(created.ok, true);
	if (!created.ok) return;
	const place = realpathSync(join(root, "repo", "project"));
	assert.equal(created.delivery.workspaceDir, place);
	assert.equal(
		(await rooms.activate(created.delivery.id))?.state().context.focus,
		`在 ${basename(place)}：Through a link`,
	);
});

test("creating a delivery writes the current step from the title, the brief, and the directory", async (t) => {
	const { dataDir, store, rooms } = await open();
	t.after(async () => {
		await rooms.close();
		await store.close();
	});
	const admin = person("ana", true);
	const project = realpathSync(tempDir());
	const title = "给 pupa 增加日间夜间模式";
	const brief = "默认随 system 切换，设置里可以改回手动。";

	const created = await rooms.create(
		admin,
		{
			title,
			brief,
			workspaceDir: project,
		},
		{ id: defaultOrgId, mayChooseWorkspace: true },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const room = await rooms.activate(created.delivery.id);
	assert.ok(room);
	assert.equal(
		room.state().context.focus,
		`在 ${basename(project)}：${title}。${brief}`,
	);
	assert.equal(room.state().context.focus.includes(project), false);
	assert.equal(room.state().context.goal, "");
	assert.deepEqual(room.state().context.decisions, []);

	const plain = await rooms.create(
		person("bo", false),
		{
			title: "只有标题",
			brief: "",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: false },
	);
	assert.equal(plain.ok, true);
	if (!plain.ok) return;
	const plainRoom = await rooms.activate(plain.delivery.id);
	assert.equal(plainRoom?.state().context.focus, "只有标题");
	assert.equal(plainRoom?.state().context.focus.includes(dataDir), false);

	const titled = await rooms.create(
		admin,
		{
			title: "只有标题和目录",
			brief: "",
			workspaceDir: project,
		},
		{ id: defaultOrgId, mayChooseWorkspace: true },
	);
	assert.equal(titled.ok, true);
	if (!titled.ok) return;
	assert.equal(
		(await rooms.activate(titled.delivery.id))?.state().context.focus,
		`在 ${basename(project)}：只有标题和目录`,
	);
});

test("a workspace that is not a directory is refused and stores nothing", async (t) => {
	const { store, rooms } = await open();
	t.after(async () => {
		await rooms.close();
		await store.close();
	});
	const admin = person("ana", true);
	const file = join(tempDir(), "notes.txt");
	writeFileSync(file, "x");

	assert.deepEqual(
		await rooms.create(
			admin,
			{ title: "File", brief: "", workspaceDir: file },
			{ id: defaultOrgId, mayChooseWorkspace: true },
		),
		{ ok: false, kind: "workspace_not_a_directory" },
	);
	assert.deepEqual(
		await rooms.create(
			admin,
			{
				title: "Relative",
				brief: "",
				workspaceDir: "relative/dir",
			},
			{ id: defaultOrgId, mayChooseWorkspace: true },
		),
		{ ok: false, kind: "workspace_not_a_directory" },
	);
	assert.deepEqual(await store.deliveries(), []);
});

test("someone who is not an administrator cannot choose a server directory", async (t) => {
	const { store, rooms } = await open();
	t.after(async () => {
		await rooms.close();
		await store.close();
	});

	const created = await rooms.create(
		person("bo", false),
		{
			title: "Elsewhere",
			brief: "",
			workspaceDir: tempDir(),
		},
		{ id: defaultOrgId, mayChooseWorkspace: false },
	);

	assert.equal(created.ok, false);
	if (created.ok || created.kind !== "rejected") return;
	assert.equal(created.rejection.kind, "admin_only");
	assert.deepEqual(await store.deliveries(), []);
});

test("an agent patch is rebuilt inside the append transaction", async (t) => {
	const { store, rooms } = await open();
	t.after(async () => {
		await rooms.close();
		await store.close();
	});
	const created = await rooms.create(
		person("ana", false),
		{
			title: "Agreement",
			brief: "",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: false },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const room = await rooms.activate(created.delivery.id);
	assert.ok(room);
	const owner = room.state().members[0];
	assert.equal(owner?.kind, "human");
	if (owner?.kind !== "human") return;
	await room.append([
		{
			kind: "context.patched",
			authorId: owner.id,
			patches: [{ op: "set-list", field: "constraints", value: ["A", "B"] }],
		},
	]);
	const seen = { ...room.state().context, constraints: ["A", "B"] };
	const reply = [
		"我改了第一条。",
		"```pupa-context",
		JSON.stringify({
			patches: [{ op: "replace", field: "constraints", index: 0, value: "Z" }],
		}),
		"```",
	].join("\n");

	let holding = false;
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const blocking = room.transaction(async () => {
		holding = true;
		await hold;
		await room.append([
			{
				kind: "context.patched",
				authorId: owner.id,
				patches: [{ op: "set-list", field: "constraints", value: ["B"] }],
			},
		]);
	});
	const deadline = Date.now() + 2_000;
	while (!holding) {
		assert.ok(Date.now() <= deadline, "the first transaction did not start");
		await delay(5);
	}
	const finishing = room.append((state) =>
		finishRun(
			state,
			{ id: newId.run(), agentId: newId.member() },
			{ kind: "replied", reply },
			seen,
		),
	);
	release();
	await Promise.all([blocking, finishing]);

	assert.deepEqual(room.state().context.constraints, ["B"]);
});

test("a transaction held open in one room does not hold up an append in another room", async (t) => {
	const { store, rooms } = await open();
	t.after(async () => {
		await rooms.close();
		await store.close();
	});
	const ana = person("ana", false);
	const first = await rooms.create(
		ana,
		{
			title: "First",
			brief: "",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: false },
	);
	const second = await rooms.create(
		ana,
		{
			title: "Second",
			brief: "",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: false },
	);
	assert.equal(first.ok && second.ok, true);
	if (!first.ok || !second.ok) return;
	const held = await rooms.activate(first.delivery.id);
	const other = await rooms.activate(second.delivery.id);
	assert.ok(held && other);
	const owner = other.state().members[0];
	assert.ok(owner);
	const opened = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const holding = held.transaction(async () => {
		opened.resolve();
		await release.promise;
	});
	await opened.promise;
	const appended = other.append([
		{
			kind: "context.patched",
			authorId: owner.id,
			patches: [{ op: "set-list", field: "constraints", value: ["A"] }],
		},
	]);
	const outcome = await Promise.race([
		appended.then(() => "appended"),
		delay(2_000, "held up", { ref: false }),
	]);
	release.resolve();
	await holding;
	assert.equal(outcome, "appended");
	assert.deepEqual(other.state().context.constraints, ["A"]);
});

test("reopening the database fails runs the previous process left unfinished, once", async (t) => {
	const dataDir = tempDir();
	const databaseUrl = await createTestDatabase();
	const lines: string[] = [];
	const log = createLogger((line) => lines.push(line));
	const firstStore = await openPostgresStore(databaseUrl);
	const first = await openRooms({ dataDir, store: firstStore, log });
	const created = await first.create(
		person("ana", true),
		{
			title: "Ship",
			brief: "",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: true },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const room = await first.activate(created.delivery.id);
	assert.ok(room);
	const runId = newId.run();
	await room.append([
		{
			kind: "run.queued",
			run: {
				id: runId,
				agentId: newId.member(),
				triggerMessageId: newId.message(),
			},
		},
		{ kind: "run.started", runId },
	]);
	await first.close();
	await firstStore.close();

	lines.length = 0;
	const secondStore = await openPostgresStore(databaseUrl);
	try {
		const second = await openRooms({ dataDir, store: secondStore, log });
		const restored = (await second.activate(created.delivery.id))
			?.state()
			.runs.get(runId);
		assert.equal(restored?.status.kind, "finished");
		if (restored?.status.kind === "finished") {
			assert.deepEqual(restored.status.outcome, {
				kind: "failed",
				failure: { reason: "server-restarted" },
			});
		}
		assert.match(lines.join("\n"), /runs\.recovered/);
		await second.close();
	} finally {
		await secondStore.close();
	}

	lines.length = 0;
	const thirdStore = await openPostgresStore(databaseUrl);
	const third = await openRooms({ dataDir, store: thirdStore, log });
	t.after(async () => {
		await third.close();
		await thirdStore.close();
	});
	assert.equal(third.activeCount(), 0);
	assert.equal(
		lines.some((line) => line.includes("runs.recovered")),
		false,
	);
});

test("a second restart keeps a machine run until the deadline from its last heartbeat", async (t) => {
	const dataDir = tempDir();
	const databaseUrl = await createTestDatabase();
	const ana = person("ana", true);
	const seen = "2026-11-28T00:00:10.000Z";
	const seenMs = Date.parse(seen);
	const graceMs = 120_000;
	const deadline = new Date(seenMs + graceMs).toISOString();
	const machineId = newId.machine();
	const agentId = newId.member();
	const humanId = newId.member();
	const runId = newId.run();
	const messageId = newId.message();

	const firstStore = await openPostgresStore(databaseUrl);
	await firstStore.insertUser(
		{ user: ana, passwordHash: "hash" },
		"2026-11-28T00:00:00.000Z",
	);
	await firstStore.insertMachine(
		{
			id: machineId,
			ownerId: ana.id,
			name: "laptop",
			createdAt: "2026-11-28T00:00:00.000Z",
		},
		"token",
	);
	await firstStore.touchMachine(machineId, seen);
	const first = await openRooms({ dataDir, store: firstStore, log: silent });
	const created = await first.create(
		ana,
		{
			title: "Ship",
			brief: "",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: true },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const room = await first.activate(created.delivery.id);
	assert.ok(room);
	await room.append([
		{
			kind: "member.joined",
			member: {
				id: humanId,
				handle: Handle.parse("ana"),
				displayName: "Ana",
				kind: "human",
				userId: ana.id,
				role: "owner",
			},
		},
		{
			kind: "member.joined",
			member: {
				id: agentId,
				handle: Handle.parse("claude"),
				displayName: "Claude",
				kind: "agent",
				agent: {
					runner: "claude-code",
					model: "claude-haiku-5-5",
					host: { kind: "machine", machineId, machineName: "laptop" },
					permissions: defaultClaudePermissions,
				},
			},
		},
		{
			kind: "message.posted",
			message: {
				id: messageId,
				authorId: humanId,
				body: "@claude go",
				mentions: [agentId],
			},
		},
		{
			kind: "run.queued",
			run: { id: runId, agentId, triggerMessageId: messageId },
		},
		{ kind: "run.started", runId },
	]);
	await first.close();
	await firstStore.close();

	const secondStore = await openPostgresStore(databaseUrl);
	const second = await openRooms({
		dataDir,
		store: secondStore,
		log: silent,
		graceMs,
		now: () => seenMs + 30_000,
	});
	const waiting = (await second.activate(created.delivery.id))
		?.state()
		.runs.get(runId);
	assert.equal(waiting?.status.kind, "waiting");
	if (waiting?.status.kind === "waiting") {
		assert.equal(waiting.status.deadline, deadline);
	}
	assert.equal(
		second.recoveries.some((recovery) => recovery.run.id === runId),
		true,
	);
	await second.close();
	await secondStore.close();

	const thirdStore = await openPostgresStore(databaseUrl);
	const third = await openRooms({
		dataDir,
		store: thirdStore,
		log: silent,
		graceMs,
		now: () => seenMs + 90_000,
	});
	const still = (await third.activate(created.delivery.id))
		?.state()
		.runs.get(runId);
	assert.equal(still?.status.kind, "waiting");
	if (still?.status.kind === "waiting") {
		assert.equal(still.status.deadline, deadline);
	}
	assert.equal(
		third.recoveries.some((recovery) => recovery.run.id === runId),
		true,
	);
	await third.close();
	await thirdStore.close();

	const fourthStore = await openPostgresStore(databaseUrl);
	const fourth = await openRooms({
		dataDir,
		store: fourthStore,
		log: silent,
		graceMs,
		now: () => seenMs + graceMs + 1_000,
	});
	t.after(async () => {
		await fourth.close();
		await fourthStore.close();
	});
	const late = (await fourth.activate(created.delivery.id))
		?.state()
		.runs.get(runId);
	assert.equal(late?.status.kind, "finished");
	if (late?.status.kind === "finished") {
		assert.equal(late.status.outcome.kind, "failed");
		if (late.status.outcome.kind === "failed") {
			assert.equal(late.status.outcome.failure.reason, "machine-disconnected");
		}
	}
	assert.equal(
		fourth.recoveries.some((recovery) => recovery.run.id === runId),
		false,
	);
});

test("virtual actors boot with zero active rooms, snapshot history, evict when idle, and sync monotonic epochs across nodes", async (t) => {
	const dataDir = tempDir();
	const databaseUrl = await createTestDatabase();
	let clock = 1_000_000;
	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	const roomsA = await openRooms({
		dataDir,
		store: storeA,
		log: silent,
		holderId: "node-a",
		snapshotEveryEvents: 5,
		idleEvictMs: 100,
		evictSweepMs: 0,
		now: () => clock,
	});
	const roomsB = await openRooms({
		dataDir,
		store: storeB,
		log: silent,
		holderId: "node-b",
		snapshotEveryEvents: 5,
		idleEvictMs: 100,
		evictSweepMs: 0,
		now: () => clock,
	});
	t.after(async () => {
		await roomsA.close();
		await roomsB.close();
		await storeA.close();
		await storeB.close();
	});

	const ana = person("ana", false);
	const created = await roomsA.create(
		ana,
		{
			title: "Virtual Actor",
			brief: "snapshotting",
			workspaceDir: null,
		},
		{ id: defaultOrgId, mayChooseWorkspace: false },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const deliveryId = created.delivery.id;

	const actorA = await roomsA.activate(deliveryId);
	assert.ok(actorA);
	const ownerId = actorA.state().members[0]?.id ?? newId.member();
	for (let i = 0; i < 6; i += 1) {
		await actorA.append([
			{
				kind: "message.posted",
				message: {
					id: newId.message(),
					authorId: ownerId,
					body: `msg-${i}`,
					mentions: [],
				},
			},
		]);
	}
	const snap = await storeA.roomSnapshot(deliveryId);
	assert.ok(snap !== undefined && snap.seq >= 5);

	clock += 500;
	assert.equal(await roomsA.evictIdle(clock), 1);
	assert.equal(roomsA.activeCount(), 0);

	const storeCold = await openPostgresStore(databaseUrl);
	const roomsCold = await openRooms({
		dataDir,
		store: storeCold,
		log: silent,
		holderId: "node-cold",
		evictSweepMs: 0,
		now: () => clock,
	});
	t.after(async () => {
		await roomsCold.close();
		await storeCold.close();
	});
	assert.equal(roomsCold.activeCount(), 0);

	const reactivatedB = await roomsB.activate(deliveryId);
	assert.ok(reactivatedB);
	assert.equal(reactivatedB.replayedEventsCount(), 0);
	assert.equal(reactivatedB.state().lastSeq, 8);

	await reactivatedB.append([
		{
			kind: "message.posted",
			message: {
				id: newId.message(),
				authorId: ownerId,
				body: "from-node-b",
				mentions: [],
			},
		},
	]);
	const epochB = reactivatedB.epoch();
	assert.ok(epochB >= 2);

	const reactivatedCold = await roomsCold.activate(deliveryId);
	assert.ok(reactivatedCold);
	assert.equal(reactivatedCold.replayedEventsCount(), 1);
	assert.equal(reactivatedCold.state().lastSeq, 9);

	await assert.rejects(
		storeA.appendRoomEvents({
			deliveryId,
			holderId: "node-a",
			epoch: 1,
			events: [
				{
					deliveryId,
					seq: 10,
					at: new Date(clock).toISOString(),
					kind: "message.posted",
					message: {
						id: newId.message(),
						authorId: ownerId,
						body: "zombie",
						mentions: [],
					},
				},
			],
		}),
		StaleRoomLeaseError,
	);
});
