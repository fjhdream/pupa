import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Hono } from "hono";
import pg from "pg";
import {
	Handle,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import { newId, RunId } from "../../packages/contract/src/ids.ts";
import { MessageImage } from "../../packages/contract/src/images.ts";
import {
	machineConnectionHeader,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
	version,
} from "../../packages/contract/src/version.ts";
import {
	CreatedImageUpload,
	Email,
	MachineList,
	paths,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { MachineReplacedError, runMachine } from "../machine/run-machine.ts";
import { createLogger } from "../runtime/log.ts";
import { callersOver } from "./callers.ts";
import { createPostgresEventStream } from "./event-stream.ts";
import {
	createPasswords,
	createThrottle,
	newToken,
} from "./modules/accounts/auth.ts";
import { accountRoutes } from "./modules/accounts/routes/accounts.ts";
import { sessionRoutes } from "./modules/accounts/routes/session.ts";
import { createSessions } from "./modules/accounts/sessions.ts";
import { writeImage } from "./modules/images/images.ts";
import {
	createDirectoryObjectStore,
	createS3ObjectStore,
} from "./modules/images/object-store.ts";
import { openRooms } from "./modules/rooms/rooms.ts";
import { deliveryRoutes } from "./modules/rooms/routes/deliveries.ts";
import { createDurableRunCoordinator } from "./modules/runs/durable-runs.ts";
import {
	addMachineRoutes,
	machineRoutes,
} from "./modules/runs/routes/machines.ts";
import { workspaceRoutes } from "./modules/workspaces/routes/workspaces.ts";
import {
	type Database,
	defaultOrgId,
	type Sql,
	StaleRoomLeaseError,
	storeOver,
} from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { startFakeS3Server } from "./test-s3.ts";
import {
	addAgent,
	clientAt,
	createDelivery,
	createMachine,
	eventually,
	finishedRuns,
	invite,
	inviteToJoin,
	json,
	listen,
	outcomeOf,
	queuedRunIds,
	quietLog,
	readEvents,
	say,
	setUpAdmin,
	signUp,
	startPupa,
	tempDir,
} from "./testing.ts";

const tinyPng = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

const silent = createLogger(() => {});

test("1. warm room actors synchronize tail events across gateways for member admission, invite restrictions, cancelRun, and retryRun", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const blockWorker = Promise.withResolvers<void>();

	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const worker = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async () => {
			await blockWorker.promise;
			return { reply: "ok" };
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
		},
	});
	const serverA = await listen(gatewayA.app);
	const serverB = await listen(gatewayB.app);
	const store = await openPostgresStore(databaseUrl);
	t.after(async () => {
		blockWorker.resolve();
		serverA.close();
		serverB.close();
		await Promise.all([
			gatewayA.close(),
			gatewayB.close(),
			worker.close(),
			store.close(),
		]);
	});

	const ana = await setUpAdmin(gatewayA.app);
	const anaA = clientAt(serverA.url, ana.client.cookie);
	const anaB = clientAt(serverB.url, ana.client.cookie);

	const delivery = await createDelivery(anaA, { title: "Cross-gateway state" });
	await say(anaA, delivery.id, "warm actor on gateway A");

	const bo = await inviteToJoin(gatewayB.app, anaB, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const boA = clientAt(serverA.url, bo.client.cookie);
	const boPostOnA = await boA.post(paths.messages(delivery.id), {
		body: "Bo posting on Gateway A immediately",
	});
	assert.equal(boPostOnA.status, 201);

	const boDeliveryOnA = await createDelivery(boA, { title: "Bo owned room" });
	await say(boA, boDeliveryOnA.id, "warm Bo room on A");
	const boDeliveryInvite = await boA.post(paths.invites(boDeliveryOnA.id), {
		email: "ana@example.com",
	});
	assert.equal(boDeliveryInvite.status, 201);
	const { token } = (await json(boDeliveryInvite)) as {
		token: Parameters<typeof paths.acceptInvite>[0];
	};
	const acceptRes = await anaB.post(paths.acceptInvite(token));
	assert.equal(acceptRes.status, 200);
	await addAgent(anaB, boDeliveryOnA.id, "srv", { kind: "server" });

	const illegalInviteOnA = await boA.post(paths.invites(boDeliveryOnA.id), {
		email: "intruder@example.com",
	});
	assert.equal(illegalInviteOnA.status, 403);

	await addAgent(anaB, delivery.id, "claude", { kind: "server" });
	await say(anaB, delivery.id, "@claude first run to cancel");
	let run1Id: ReturnType<typeof queuedRunIds>[number] | undefined;
	await eventually(async () => {
		const evs = await store.eventsAfter(delivery.id, 0);
		run1Id = queuedRunIds(evs)[0];
		if (run1Id === undefined) return false;
		const dr = await store.durableRun(run1Id);
		return dr?.status === "leased";
	}, "run1 leased on worker");
	assert.ok(run1Id);
	const cancelRes = await anaA.post(paths.cancelRun(delivery.id, run1Id));
	assert.equal(cancelRes.status, 202);
	const afterCancel = await store.durableRun(run1Id);
	assert.equal(afterCancel?.cancelRequested, true);
	blockWorker.resolve();
	await readEvents(anaB, delivery.id, finishedRuns(1));

	const retryMachine = await createMachine(anaB, "Retry Box");
	const retryConn = newId.machineConnection();
	const retryHeaders = {
		[contractHeader]: String(contractVersion.machine),
		authorization: `Bearer ${retryMachine.token}`,
		"content-type": "application/json",
	};
	await gatewayB.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: retryHeaders,
		body: JSON.stringify({
			connectionId: retryConn,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	await addAgent(anaB, delivery.id, "macbot", {
		kind: "machine",
		machineId: retryMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(anaB, delivery.id, "@macbot second run that fails");
	const pulledOnB = (await (
		await gatewayB.app.request(machinePaths.pull, {
			method: "POST",
			headers: retryHeaders,
			body: JSON.stringify({
				connectionId: retryConn,
				freeSlots: 1,
				waitMs: 0,
			}),
		})
	).json()) as { jobs: Array<{ runId: string; epoch: number }> };
	const failedJob = pulledOnB.jobs[0];
	assert.ok(failedJob);
	const run2Id = failedJob.runId as ReturnType<typeof queuedRunIds>[number];
	assert.equal(
		(
			await gatewayB.app.request(machinePaths.result(run2Id), {
				method: "POST",
				headers: retryHeaders,
				body: JSON.stringify({
					epoch: failedJob.epoch,
					kind: "failed",
					failure: { reason: "agent", detail: "Simulated failure" },
				}),
			})
		).status,
		204,
	);
	const retryRes = await anaA.post(paths.retryRun(delivery.id, run2Id));
	assert.equal(retryRes.status, 202);
});

test("2. pull-consumer machine on Gateway A executes second and subsequent runs triggered on Gateway B", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const serverA = await listen(gatewayA.app);
	const serverB = await listen(gatewayB.app);
	t.after(async () => {
		serverA.close();
		serverB.close();
		await Promise.all([gatewayA.close(), gatewayB.close()]);
	});

	const ana = await setUpAdmin(gatewayA.app);
	const clientA = clientAt(serverA.url, ana.client.cookie);
	const clientB = clientAt(serverB.url, ana.client.cookie);
	const delivery = await createDelivery(clientA, {
		title: "Cross-gateway pull",
	});
	const createdMachine = await createMachine(clientA, "Laptop");

	let calls = 0;
	const stop = new AbortController();
	const loop = runMachine({
		serverUrl: serverA.url,
		token: createdMachine.token,
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		retryDelaysMs: [10, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: stop.signal,
		runners: {
			"claude-code": async () => {
				calls += 1;
				return { reply: `Run ${calls}` };
			},
		},
	});
	t.after(async () => {
		stop.abort();
		await loop.catch(() => {});
	});

	await eventually(async () => {
		const list = MachineList.parse(
			await json(await clientA.get(paths.machines)),
		);
		return list.machines[0]?.programs["claude-code"].state === "ready";
	}, "machine ready on A");

	await addAgent(clientB, delivery.id, "mac", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(clientB, delivery.id, "@mac turn one");
	await readEvents(clientB, delivery.id, finishedRuns(1));
	await say(clientB, delivery.id, "@mac turn two");
	const evs = await readEvents(clientB, delivery.id, finishedRuns(2));
	const ids = queuedRunIds(evs);
	assert.equal(calls, 2);
	assert.equal(outcomeOf(evs, ids[1])?.kind, "succeeded");
});

test("3. concurrent room.transaction turns keep lastSeq monotonic on rollback and never park an active turn's lease", async (t) => {
	const databaseUrl = await createTestDatabase();
	const pupa = await startPupa({ databaseUrl });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Turn queue" });

	const claimRes = await ana.client.post(paths.createImageUpload(delivery.id), {
		name: "img.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	const claim = CreatedImageUpload.parse(await json(claimRes));
	await pupa.app.request(claim.upload.url, {
		method: claim.upload.method,
		headers: claim.upload.headers,
		body: tinyPng,
	});
	await ana.client.post(paths.completeImageUpload(delivery.id, claim.image.id));
	await ana.client.post(paths.messages(delivery.id), {
		body: "bind once",
		images: [claim.image.id],
	});

	const [validRes, invalidRes] = await Promise.all([
		ana.client.post(paths.messages(delivery.id), { body: "valid concurrent" }),
		ana.client.post(paths.messages(delivery.id), {
			body: "rebind fails",
			images: [claim.image.id],
		}),
	]);
	assert.equal(validRes.status, 201);
	assert.equal(invalidRes.status, 409);

	const nextRes = await ana.client.post(paths.messages(delivery.id), {
		body: "must succeed at next seq",
	});
	assert.equal(nextRes.status, 201);

	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	const roomsA = await openRooms({
		dataDir: tempDir(),
		store: storeA,
		log: silent,
		holderId: "node-a",
		leaseTtlMs: 5_000,
		evictSweepMs: 0,
	});
	t.after(async () => {
		await roomsA.close();
		await storeA.close();
		await storeB.close();
	});

	const userObj: User = {
		id: newId.user(),
		email: Email.parse("owner@example.com"),
		displayName: "Owner",
		isAdmin: true,
	};
	const created = await roomsA.create(
		userObj,
		{
			title: "Lease serialization",
			brief: "",
		},
		{ id: defaultOrgId },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const roomA = await roomsA.activate(created.delivery.id);
	assert.ok(roomA);
	const ownerMemberId = roomA.state().members[0]?.id;
	assert.ok(ownerMemberId);

	const origPark = storeA.parkRoomLease;
	const parkStarted = Promise.withResolvers<void>();
	const releasePark = Promise.withResolvers<void>();
	let delayNextPark = true;
	storeA.parkRoomLease = async (dId, holder, epoch) => {
		if (delayNextPark) {
			delayNextPark = false;
			parkStarted.resolve();
			await releasePark.promise;
		}
		return origPark(dId, holder, epoch);
	};

	const turn1 = roomA.transaction(async () => {});
	await parkStarted.promise;

	const turn2Inside = Promise.withResolvers<void>();
	const releaseTurn2 = Promise.withResolvers<void>();
	const turn2 = roomA.transaction(async () => {
		turn2Inside.resolve();
		await releaseTurn2.promise;
		await roomA.append([
			{
				kind: "message.posted",
				message: {
					id: newId.message(),
					authorId: ownerMemberId,
					body: "protected by active lease",
					mentions: [],
				},
			},
		]);
	});

	releasePark.resolve();
	await turn1;
	await turn2Inside.promise;

	const stolen = await storeB.acquireRoomLease(
		created.delivery.id,
		"node-b",
		new Date().toISOString(),
		new Date(Date.now() + 5_000).toISOString(),
	);
	assert.equal(stolen, undefined);
	releaseTurn2.resolve();
	await turn2;
});

test("4. PostgresEventStream.subscribe catches up events notified during initial eventsAfter replay", async (t) => {
	const databaseUrl = await createTestDatabase();
	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "node-a",
	});
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: storeB,
		log: silent,
		nodeId: "node-b",
	});
	t.after(async () => {
		await streamA.close();
		await streamB.close();
		await storeA.close();
		await storeB.close();
	});

	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const nowIso = new Date().toISOString();
	await storeA.insertDelivery({
		id: deliveryId,
		title: "Gapless",
		brief: "",
		ownerId: memberId,
		createdAt: nowIso,
		orgId: defaultOrgId,
	});
	await storeA.insertEvents([
		{
			deliveryId,
			seq: 1,
			at: nowIso,
			kind: "member.joined",
			member: {
				id: memberId,
				kind: "human",
				userId: newId.user(),
				handle: "ana" as never,
				displayName: "Ana",
				role: "owner",
			},
		},
	]);

	const origEventsAfter = storeB.eventsAfter;
	const replayPaused = Promise.withResolvers<void>();
	const releaseReplay = Promise.withResolvers<void>();
	let pauseOnce = true;
	storeB.eventsAfter = async (dId, seq) => {
		const rows = await origEventsAfter(dId, seq);
		if (pauseOnce && dId === deliveryId && seq === 0) {
			pauseOnce = false;
			replayPaused.resolve();
			await releaseReplay.promise;
		}
		return rows;
	};

	const live: TimelineEvent[] = [];
	const subPromise = streamB.subscribe(deliveryId, 0, (ev) => live.push(ev));
	await replayPaused.promise;

	const ev2: TimelineEvent = {
		deliveryId,
		seq: 2,
		at: new Date().toISOString(),
		kind: "message.posted",
		message: {
			id: newId.message(),
			authorId: memberId,
			body: "during replay",
			mentions: [],
		},
	};
	await storeA.insertEvents([ev2]);
	await streamA.publishEvents(deliveryId, [ev2]);
	await sleep(100);
	releaseReplay.resolve();

	const sub = await subPromise;
	t.after(() => sub.unsubscribe());
	await sleep(100);
	const seen = [...sub.replay.map((e) => e.seq), ...live.map((e) => e.seq)];
	assert.deepEqual(seen, [1, 2]);
});

test("5. createS3ObjectStore.presignDownload sorts canonical query keys in AWS SigV4 ASCII byte order", async (t) => {
	const s3 = await startFakeS3Server();
	t.after(() => s3.close());
	const store = await createS3ObjectStore({
		endpoint: s3.endpoint,
		bucket: s3.bucket,
		region: s3.region,
		accessKeyId: s3.accessKeyId,
		secretAccessKey: s3.secretAccessKey,
	});
	const deliveryId = newId.delivery();
	const imageId = newId.image();
	const key = store.committedKey(deliveryId, imageId);
	await store.putObject(key, tinyPng, "image/png");
	const dl = await store.presignDownload({
		objectKey: key,
		image: {
			id: imageId,
			name: "diagram.png",
			mediaType: "image/png",
			bytes: tinyPng.byteLength,
		},
	});
	assert.equal(dl?.kind, "redirect");
	if (dl?.kind !== "redirect") return;
	const url = new URL(dl.url);
	const keys = url.search
		.slice(1)
		.split("&")
		.map((pair) => pair.split("=")[0] ?? "")
		.filter((k) => k !== "X-Amz-Signature");
	const asciiSorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	assert.deepEqual(keys, asciiSorted);
	const getRes = await fetch(dl.url);
	assert.equal(getRes.status, 200);
});

test("6. claim-check promotes to immutable committed key on completeImageUpload, blocking post-complete overwrites and staging 404 races", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const s3Config = {
		endpoint: s3.endpoint,
		bucket: s3.bucket,
		region: s3.region,
		accessKeyId: s3.accessKeyId,
		secretAccessKey: s3.secretAccessKey,
	};

	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "all",
			s3: s3Config,
		},
	});
	const dirGateway = await startPupa({
		databaseUrl: await createTestDatabase(),
		dataDir: tempDir(),
	});
	const server = await listen(gateway.app);
	t.after(async () => {
		server.close();
		await Promise.all([gateway.close(), dirGateway.close()]);
		await s3.close();
	});

	const ana = await setUpAdmin(gateway.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Immutable claim" });

	const claimRes = await client.post(paths.createImageUpload(delivery.id), {
		name: "safe.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	const claim = CreatedImageUpload.parse(await json(claimRes));
	await fetch(claim.upload.url, {
		method: claim.upload.method,
		headers: claim.upload.headers,
		body: tinyPng,
	});
	const [completeResA, completeResB] = await Promise.all([
		client.post(paths.completeImageUpload(delivery.id, claim.image.id)),
		client.post(paths.completeImageUpload(delivery.id, claim.image.id)),
	]);
	assert.equal(completeResA.status, 200);
	assert.equal(completeResB.status, 200);

	const evilHtml = Buffer.alloc(
		tinyPng.byteLength,
		"<html><script>evil()</script>",
	);
	await fetch(claim.upload.url, {
		method: claim.upload.method,
		headers: claim.upload.headers,
		body: evilHtml,
	});
	const completeAfterOverwrite = await client.post(
		paths.completeImageUpload(delivery.id, claim.image.id),
	);
	assert.equal(completeAfterOverwrite.status, 200);

	const postRes = await client.post(paths.messages(delivery.id), {
		body: "attached",
		images: [claim.image.id],
	});
	assert.equal(postRes.status, 201);

	const redirectRes = await fetch(
		new URL(paths.image(delivery.id, claim.image.id), server.url),
		{
			redirect: "manual",
			headers: {
				[contractHeader]: String(contractVersion.web),
				...(ana.client.cookie === undefined
					? {}
					: { cookie: ana.client.cookie }),
			},
		},
	);
	assert.equal(redirectRes.status, 307);
	const dlRes = await fetch(redirectRes.headers.get("location") ?? "");
	assert.equal(dlRes.status, 200);
	assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), tinyPng);

	const dirAna = await setUpAdmin(dirGateway.app);
	const dirDelivery = await createDelivery(dirAna.client, {
		title: "Dir claim",
	});
	const dirClaimRes = await dirAna.client.post(
		paths.createImageUpload(dirDelivery.id),
		{
			name: "dir.png",
			mediaType: "image/png",
			bytes: tinyPng.byteLength,
		},
	);
	const dirClaim = CreatedImageUpload.parse(await json(dirClaimRes));
	await dirGateway.app.request(dirClaim.upload.url, {
		method: dirClaim.upload.method,
		headers: dirClaim.upload.headers,
		body: tinyPng,
	});
	assert.equal(
		(
			await dirAna.client.post(
				paths.completeImageUpload(dirDelivery.id, dirClaim.image.id),
			)
		).status,
		200,
	);
	const overwriteDirRes = await dirGateway.app.request(dirClaim.upload.url, {
		method: dirClaim.upload.method,
		headers: dirClaim.upload.headers,
		body: evilHtml,
	});
	assert.equal(overwriteDirRes.status >= 400, true);
});

test("7. freeing a slot on a full runMachine claims queued jobs across gateways without aborting the active pull session", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		limits: { disconnectGraceMs: 10_000 },
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});

	const storeA = await openPostgresStore(databaseUrl);
	const rawStreamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: quietLog,
	});
	const delayedStreamA: typeof rawStreamA = {
		...rawStreamA,
		onControl: (listener) =>
			rawStreamA.onControl((sig) => {
				setTimeout(() => listener(sig), 80);
			}),
		waitForSignal: (predicate, timeoutMs, abortSignal) => {
			if (timeoutMs <= 0 || abortSignal?.aborted) return Promise.resolve(false);
			return new Promise<boolean>((resolve) => {
				let settled = false;
				const finish = (matched: boolean) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					abortSignal?.removeEventListener("abort", onAbort);
					off();
					resolve(matched);
				};
				const onAbort = () => finish(false);
				const off = delayedStreamA.onControl((sig) => {
					if (predicate(sig)) finish(true);
				});
				const timer = setTimeout(() => finish(false), timeoutMs);
				timer.unref();
				abortSignal?.addEventListener("abort", onAbort, { once: true });
			});
		},
	};
	const objectStoreA = createDirectoryObjectStore({ dataDir: sharedDir });
	const roomsA = await openRooms({
		dataDir: sharedDir,
		store: storeA,
		log: quietLog,
		eventStream: delayedStreamA,
		holderId: delayedStreamA.nodeId,
		graceMs: 10_000,
	});
	const coordinatorA = createDurableRunCoordinator({
		store: storeA,
		rooms: roomsA,
		eventStream: delayedStreamA,
		objectStore: objectStoreA,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: quietLog,
		role: "control",
		graceMs: 10_000,
	});
	await coordinatorA.ready();
	const closingA = new AbortController();
	const sessionsA = createSessions({
		store: storeA,
		secure: false,
		signIns: undefined,
		eventStream: delayedStreamA,
	});
	const appA = new Hono();
	const servicesA = {
		store: storeA,
		rooms: roomsA,
		sessions: sessionsA,
		coordinator: coordinatorA,
		eventStream: delayedStreamA,
		objectStore: objectStoreA,
		passwords: createPasswords({ concurrency: 4, queue: 64 }),
		throttle: createThrottle({ firstDelayMs: 10, maxDelayMs: 50 }),
		setupCode: undefined,
		heartbeatMs: 25_000,
		log: quietLog,
		closing: closingA.signal,
		localComputer: undefined,
		callers: callersOver(storeA, false),
	};
	sessionRoutes(appA, { ...servicesA, mode: "shared", signIns: undefined });
	accountRoutes(appA, servicesA);
	deliveryRoutes(appA, { ...servicesA, dataDir: sharedDir });
	machineRoutes(appA, { ...servicesA, dataDir: sharedDir });
	workspaceRoutes(appA, { ...servicesA, dataDir: sharedDir });
	addMachineRoutes(appA, servicesA);

	const serverA = await listen(appA);
	const serverB = await listen(gatewayB.app);
	const proxy = createServer(async (req, res) => {
		const target =
			(req.url?.includes("/result") ?? false) ? serverB.url : serverA.url;
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const ac = new AbortController();
		res.on("close", () => {
			if (!res.writableEnded) ac.abort();
		});
		try {
			const headers: Record<string, string> = {};
			for (const [k, v] of Object.entries(req.headers)) {
				if (typeof v === "string" && k !== "host") headers[k] = v;
			}
			const upstream = await fetch(new URL(req.url ?? "/", target), {
				method: req.method,
				headers,
				body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
				signal: ac.signal,
			});
			res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
			res.end(Buffer.from(await upstream.arrayBuffer()));
		} catch {
			if (!res.writableEnded) res.destroy();
		}
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const proxyAddr = proxy.address();
	assert.ok(proxyAddr && typeof proxyAddr !== "string");

	t.after(async () => {
		closingA.abort();
		proxy.close();
		serverA.close();
		serverB.close();
		await coordinatorA.shutdown();
		await roomsA.close();
		sessionsA.close();
		await rawStreamA.close();
		await objectStoreA.close();
		await storeA.close();
		await gatewayB.close();
	});

	const ana = await setUpAdmin(appA);
	const clientA = clientAt(serverA.url, ana.client.cookie);
	const clientB = clientAt(serverB.url, ana.client.cookie);
	const delivery = await createDelivery(clientA, { title: "Slot refill" });
	const createdMachine = await createMachine(clientA, "Box");

	let active = 0;
	let totalCalls = 0;
	const gates = [
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
	];
	const stopMachine = new AbortController();
	const machineLoop = runMachine({
		serverUrl: `http://127.0.0.1:${proxyAddr.port}`,
		token: createdMachine.token,
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		maxJobs: 2,
		retryDelaysMs: [10, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: stopMachine.signal,
		runners: {
			"claude-code": async () => {
				const idx = totalCalls;
				totalCalls += 1;
				active += 1;
				try {
					await gates[idx]?.promise;
					return { reply: `Done ${idx + 1}` };
				} finally {
					active -= 1;
				}
			},
		},
	});
	t.after(async () => {
		stopMachine.abort();
		for (const g of gates) g.resolve();
		await machineLoop.catch(() => {});
	});

	await eventually(async () => {
		const list = MachineList.parse(
			await json(await clientA.get(paths.machines)),
		);
		return list.machines[0]?.programs["claude-code"].state === "ready";
	}, "machine online");

	for (const h of ["m1", "m2", "m3"]) {
		await addAgent(clientA, delivery.id, h, {
			kind: "machine",
			machineId: createdMachine.machine.id,
			acceptsRoomCommands: true,
		});
	}
	await say(clientA, delivery.id, "@m1 @m2 @m3 go");
	await eventually(() => active === 2 && totalCalls === 2, "2 slots full");
	await sleep(120);

	gates[0]?.resolve();
	await eventually(
		() => totalCalls === 3,
		"3rd job pulled immediately when slot 1 freed",
	);

	const listAfter = MachineList.parse(
		await json(await clientB.get(paths.machines)),
	);
	assert.equal(listAfter.machines[0]?.programs["claude-code"].state, "ready");
	gates[1]?.resolve();
	gates[2]?.resolve();
	const allEvents = await readEvents(clientA, delivery.id, finishedRuns(3));
	assert.equal(allEvents.filter((e) => e.kind === "run.waiting").length, 0);
});

test("8. zombie machine holders are fenced when omitting epoch or immediately upon connection replacement", async (t) => {
	const pupa = await startPupa({ limits: { disconnectGraceMs: 10_000 } });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Fencing" });
	const machine = await createMachine(ana.client, "Runner");
	const headers = {
		[contractHeader]: String(contractVersion.machine),
		authorization: `Bearer ${machine.token}`,
		"content-type": "application/json",
	};

	const conn1 = newId.machineConnection();
	await pupa.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers,
		body: JSON.stringify({
			connectionId: conn1,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	await addAgent(ana.client, delivery.id, "bot", {
		kind: "machine",
		machineId: machine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(ana.client, delivery.id, "@bot one");
	const pull1 = (await (
		await pupa.app.request(machinePaths.pull, {
			method: "POST",
			headers,
			body: JSON.stringify({ connectionId: conn1, freeSlots: 1, waitMs: 0 }),
		})
	).json()) as { jobs: Array<{ runId: string; epoch: number }> };
	const job1 = pull1.jobs[0];
	assert.ok(job1);
	assert.equal(job1.epoch, 1);

	const conn2 = newId.machineConnection();
	await pupa.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers,
		body: JSON.stringify({
			connectionId: conn2,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	const pull2 = (await (
		await pupa.app.request(machinePaths.pull, {
			method: "POST",
			headers,
			body: JSON.stringify({ connectionId: conn2, freeSlots: 1, waitMs: 0 }),
		})
	).json()) as { jobs: Array<{ runId: string; epoch: number }> };
	const job1Rerun = pull2.jobs[0];
	assert.ok(job1Rerun);
	assert.equal(job1Rerun.epoch, 2);

	const run1Id = job1.runId as ReturnType<typeof queuedRunIds>[number];
	const noEpochStep = await pupa.app.request(machinePaths.steps(run1Id), {
		method: "POST",
		headers,
		body: JSON.stringify({
			batch: 0,
			steps: [{ kind: "note", text: "zombie" }],
		}),
	});
	const noEpochResult = await pupa.app.request(machinePaths.result(run1Id), {
		method: "POST",
		headers,
		body: JSON.stringify({ kind: "replied", reply: "zombie" }),
	});
	assert.equal(noEpochStep.status, 404);
	assert.equal(noEpochResult.status, 404);

	const validSettle1 = await pupa.app.request(machinePaths.result(run1Id), {
		method: "POST",
		headers,
		body: JSON.stringify({
			epoch: job1Rerun.epoch,
			kind: "replied",
			reply: "conn2 done",
		}),
	});
	assert.equal(validSettle1.status, 204);

	await say(ana.client, delivery.id, "@bot two");
	const pullTask2 = (await (
		await pupa.app.request(machinePaths.pull, {
			method: "POST",
			headers,
			body: JSON.stringify({ connectionId: conn2, freeSlots: 1, waitMs: 0 }),
		})
	).json()) as { jobs: Array<{ runId: string; epoch: number }> };
	const job2 = pullTask2.jobs[0];
	assert.ok(job2);

	const conn3 = newId.machineConnection();
	await pupa.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers,
		body: JSON.stringify({
			connectionId: conn3,
			register: true,
			contractVersion: String(contractVersion.machine),
			runs: [],
		}),
	});
	const run2Id = job2.runId as ReturnType<typeof queuedRunIds>[number];
	const replacedResult = await pupa.app.request(machinePaths.result(run2Id), {
		method: "POST",
		headers,
		body: JSON.stringify({
			epoch: job2.epoch,
			kind: "failed",
			failure: { reason: "agent", detail: "zombie conn2" },
		}),
	});
	assert.equal(replacedResult.status, 404);
});

test("9. legacy SSE machine clients stay online past machineLeaseTtlMs and exited held claims settle on grace expiry", async (t) => {
	const databaseUrl = await createTestDatabase();
	const pupa = await startPupa({
		databaseUrl,
		limits: { disconnectGraceMs: 600, heartbeatMs: 2_000 },
		contract: {
			machine: { current: version(contractVersion.machine), oldestMajor: 1 },
		},
	});
	const store = await openPostgresStore(databaseUrl);
	t.after(async () => {
		await pupa.close();
		await store.close();
	});

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Legacy SSE" });
	const machine = await createMachine(ana.client, "Old Box");
	const legacyHeaders = {
		[contractHeader]: "1.9.0",
		authorization: `Bearer ${machine.token}`,
	};

	const openLegacySse = async () => {
		const res = await pupa.app.request(machinePaths.jobs, {
			headers: legacyHeaders,
		});
		assert.equal(res.status, 200);
		const connectionId = res.headers.get(machineConnectionHeader);
		assert.ok(connectionId);
		assert.ok(res.body);
		const reader = res.body.getReader();
		const pump = (async () => {
			try {
				while (!(await reader.read()).done) {}
			} catch {}
		})();
		const close = async () => {
			await reader.cancel().catch(() => {});
			await pump;
		};
		t.after(close);
		return { connectionId, close };
	};

	const sse1 = await openLegacySse();
	await eventually(async () => {
		const res = await pupa.app.request(machinePaths.programs, {
			method: "POST",
			headers: { ...legacyHeaders, "content-type": "application/json" },
			body: JSON.stringify({
				connectionId: sse1.connectionId,
				programs: readyReport(),
			}),
		});
		return res.status === 204;
	}, "legacy SSE reports programs");

	await addAgent(ana.client, delivery.id, "oldbot", {
		kind: "machine",
		machineId: machine.machine.id,
		acceptsRoomCommands: true,
	});

	await say(ana.client, delivery.id, "@oldbot quiet work");
	await eventually(async () => {
		const evs = await store.eventsAfter(delivery.id, 0);
		return evs.some((e) => e.kind === "run.started");
	}, "legacy SSE job started");

	await sleep(450);
	const list = MachineList.parse(
		await json(await ana.client.get(paths.machines)),
	);
	assert.equal(list.machines[0]?.online, true);
	const midEvents = await store.eventsAfter(delivery.id, 0);
	assert.equal(
		midEvents.some((e) => e.kind === "run.waiting"),
		false,
	);

	const runId = queuedRunIds(midEvents)[0];
	assert.ok(runId);
	await sse1.close();

	const sse2 = await openLegacySse();
	await eventually(async () => {
		const res = await pupa.app.request(machinePaths.held, {
			method: "POST",
			headers: { ...legacyHeaders, "content-type": "application/json" },
			body: JSON.stringify({
				connectionId: sse2.connectionId,
				runs: [{ runId, phase: "exited" }],
			}),
		});
		return res.status === 200;
	}, "legacy SSE claims held exited run");
	await sse2.close();

	await eventually(async () => {
		const dr = await store.durableRun(runId);
		return dr?.status === "finished";
	}, "exited legacy run settles after grace expires");
});

test("10. cancelling a run while its outbox row is claimed by another node never resurrects or executes the run", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	let workerExecutions = 0;

	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const directStore = await openPostgresStore(databaseUrl);
	t.after(async () => {
		await gateway.close();
		await directStore.close();
	});

	const ana = await setUpAdmin(gateway.app);
	const delivery = await createDelivery(ana.client, { title: "Outbox cancel" });
	const agentId = await addAgent(ana.client, delivery.id, "claude", {
		kind: "server",
	});
	const room = await gateway.rooms.activate(delivery.id);
	assert.ok(room);
	const authorId = room.state().members[0]?.id;
	assert.ok(authorId);

	const msgId = newId.message();
	const runId = newId.run();
	const nowMs = Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const prev = (await directStore.eventsAfter(delivery.id, 0)).at(-1)?.seq ?? 0;
	const lease = await directStore.acquireRoomLease(
		delivery.id,
		"stalled-node",
		nowIso,
		new Date(nowMs + 5_000).toISOString(),
	);
	assert.ok(lease);
	const claimed = await directStore.transaction(delivery.id, async () => {
		await directStore.appendRoomEvents({
			deliveryId: delivery.id,
			holderId: "stalled-node",
			epoch: lease.epoch,
			events: [
				{
					deliveryId: delivery.id,
					seq: prev + 1,
					at: nowIso,
					kind: "message.posted",
					message: {
						id: msgId,
						authorId,
						body: "@claude cancel me",
						mentions: [agentId],
					},
				},
				{
					deliveryId: delivery.id,
					seq: prev + 2,
					at: nowIso,
					kind: "run.queued",
					run: { id: runId, agentId, triggerMessageId: msgId },
				},
			],
			outboxItems: [
				{
					id: `obx_run_${runId}`,
					topic: "run.queued",
					deliveryId: delivery.id,
					payload: {
						run: { id: runId, agentId, triggerMessageId: msgId },
						hostKind: "server",
						machineId: null,
						machineName: null,
						runner: "claude-code",
					},
					createdAt: nowIso,
				},
			],
		});
		await directStore.releaseRoomLease(
			delivery.id,
			"stalled-node",
			lease.epoch,
		);

		const claimedAt = Date.now();
		return directStore.claimOutbox(
			"stalled-worker",
			new Date(claimedAt).toISOString(),
			new Date(claimedAt + 300).toISOString(),
			10,
		);
	});
	assert.ok(claimed.some((item) => item.id === `obx_run_${runId}`));

	const cancelRes = await ana.client.post(paths.cancelRun(delivery.id, runId));
	assert.equal(cancelRes.status, 202);

	const worker = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		limits: { disconnectGraceMs: 600 },
		runner: async () => {
			workerExecutions += 1;
			return { reply: "should never run" };
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
		},
	});
	t.after(() => worker.close());

	await sleep(600);
	const evs = await directStore.eventsAfter(delivery.id, 0);
	const finishes = evs.filter(
		(e) => e.kind === "run.finished" && e.runId === runId,
	);
	assert.equal(workerExecutions, 0);
	assert.equal(finishes.length, 1);
});

test("11. headless PUPA_ROLE=worker drains stranded outbox items when control gateways are down", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const ana = await setUpAdmin(gateway.app);
	const delivery = await createDelivery(ana.client, { title: "Worker outbox" });
	const agentId = await addAgent(ana.client, delivery.id, "claude", {
		kind: "server",
	});
	const actor = await gateway.rooms.activate(delivery.id);
	assert.ok(actor);
	const authorId = actor.state().members[0]?.id;
	assert.ok(authorId);
	await gateway.close();

	let workerRuns = 0;
	const worker = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		limits: { disconnectGraceMs: 600 },
		runner: async () => {
			workerRuns += 1;
			return { reply: "Drained by worker" };
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
		},
	});
	const directStore = await openPostgresStore(databaseUrl);
	t.after(async () => {
		await worker.close();
		await directStore.close();
	});

	const nowIso = new Date().toISOString();
	const prev = (await directStore.eventsAfter(delivery.id, 0)).at(-1)?.seq ?? 0;
	const msgId = newId.message();
	const runId = newId.run();
	const lease = await directStore.acquireRoomLease(
		delivery.id,
		"crashed-control",
		nowIso,
		new Date(Date.now() + 2_000).toISOString(),
	);
	assert.ok(lease);
	await directStore.appendRoomEvents({
		deliveryId: delivery.id,
		holderId: "crashed-control",
		epoch: lease.epoch,
		events: [
			{
				deliveryId: delivery.id,
				seq: prev + 1,
				at: nowIso,
				kind: "message.posted",
				message: {
					id: msgId,
					authorId,
					body: "@claude stranded",
					mentions: [agentId],
				},
			},
			{
				deliveryId: delivery.id,
				seq: prev + 2,
				at: nowIso,
				kind: "run.queued",
				run: { id: runId, agentId, triggerMessageId: msgId },
			},
		],
		outboxItems: [
			{
				id: `obx_run_${runId}`,
				topic: "run.queued",
				deliveryId: delivery.id,
				payload: {
					run: { id: runId, agentId, triggerMessageId: msgId },
					hostKind: "server",
					machineId: null,
					machineName: null,
					runner: "claude-code",
				},
				createdAt: nowIso,
			},
		],
	});
	await directStore.releaseRoomLease(
		delivery.id,
		"crashed-control",
		lease.epoch,
	);

	await eventually(() => workerRuns === 1, "worker drains stranded outbox");
	assert.deepEqual(await directStore.pendingOutboxRunIds(), []);
});

test("12. local SQLite restart does not execute queued server runs already failed by planRecovery, and machine reruns refresh seenContext", async (t) => {
	const localDir = tempDir();
	const entryKey1 = newToken.entry();
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();

	const firstPupa = await startPupa({
		dataDir: localDir,
		runner: async ({ prompt }) => {
			if (prompt.includes("first")) {
				firstStarted.resolve();
				await releaseFirst.promise;
				return { reply: "first done" };
			}
			return { reply: "second" };
		},
		mode: {
			kind: "local",
			entryKey: entryKey1,
			person: { displayName: "Local" },
			computer: {
				bindingDir: localDir,
				workspacesRoot: localDir,
				machineName: "Mac",
				connect: async () => "stopped",
			},
		},
	});
	const server1 = await listen(firstPupa.app);
	const entry1 = await fetch(new URL(`/enter?key=${entryKey1}`, server1.url), {
		redirect: "manual",
	});
	const cookie1 = entry1.headers.get("set-cookie")?.split(";")[0];
	assert.ok(cookie1);
	const client1 = clientAt(server1.url, cookie1);
	const localDelivery = await createDelivery(client1, { title: "Local boot" });
	await addAgent(client1, localDelivery.id, "claude", { kind: "server" });

	await say(client1, localDelivery.id, "@claude first");
	await firstStarted.promise;
	await say(client1, localDelivery.id, "@claude second");
	server1.close();
	releaseFirst.resolve();
	await firstPupa.close();

	let secondBootCalls = 0;
	const entryKey2 = newToken.entry();
	const secondPupa = await startPupa({
		dataDir: localDir,
		runner: async () => {
			secondBootCalls += 1;
			return { reply: "ghost" };
		},
		mode: {
			kind: "local",
			entryKey: entryKey2,
			person: { displayName: "Local" },
			computer: {
				bindingDir: localDir,
				workspacesRoot: localDir,
				machineName: "Mac",
				connect: async () => "stopped",
			},
		},
	});
	t.after(() => secondPupa.close());
	await sleep(250);
	assert.equal(secondBootCalls, 0);

	const sharedPupa = await startPupa({ limits: { disconnectGraceMs: 10_000 } });
	const sharedServer = await listen(sharedPupa.app);
	t.after(async () => {
		sharedServer.close();
		await sharedPupa.close();
	});
	const ana = await setUpAdmin(sharedPupa.app);
	const client = clientAt(sharedServer.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Rerun context" });
	const createdMachine = await createMachine(client, "Mac");

	const attempt1Started = Promise.withResolvers<void>();
	const stop1 = new AbortController();
	const loop1 = runMachine({
		serverUrl: sharedServer.url,
		token: createdMachine.token,
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		retryDelaysMs: [10, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: stop1.signal,
		runners: {
			"claude-code": async (req) => {
				attempt1Started.resolve();
				await sleep(30_000, undefined, { signal: req.signal }).catch(() => {});
				return { reply: "aborted" };
			},
		},
	});
	await eventually(async () => {
		const list = MachineList.parse(
			await json(await client.get(paths.machines)),
		);
		return list.machines[0]?.programs["claude-code"].state === "ready";
	}, "machine 1 ready");

	await addAgent(client, delivery.id, "mac", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(client, delivery.id, "@mac update goal");
	await attempt1Started.promise;
	stop1.abort();
	await loop1.catch(() => {});

	const patchRes = await client.post(paths.context(delivery.id), {
		patches: [{ op: "set", field: "goal", value: "Updated goal" }],
		base: { goal: "" },
	});
	assert.equal(patchRes.status, 204);

	const stop2 = new AbortController();
	const loop2 = runMachine({
		serverUrl: sharedServer.url,
		token: createdMachine.token,
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		retryDelaysMs: [10, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: stop2.signal,
		runners: {
			"claude-code": async () => ({
				reply:
					'Done.\n```pupa-context\n{"patches":[{"op":"set","field":"goal","value":"Final goal"}]}\n```',
			}),
		},
	});
	t.after(async () => {
		stop2.abort();
		await loop2.catch(() => {});
	});

	const evs = await readEvents(client, delivery.id, finishedRuns(1));
	const replies = evs.flatMap((e) =>
		e.kind === "message.posted" ? [e.message.body] : [],
	);
	assert.equal(
		replies.some((b) => b.includes("这次没有改约定")),
		false,
	);
});

test("13. runMachine exits promptly with MachineReplacedError when an exited job is retrying settle against a 503 server", async (t) => {
	const runId = newId.run();
	let pulledOnce = false;
	let resultAttempts = 0;

	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", async () => {
			if (req.url === machinePaths.heartbeat) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify(
						resultAttempts === 0
							? {
									replaced: false,
									hurry: false,
									leaseTtlMs: 90,
									keepRunIds: [runId],
									abortRunIds: [],
								}
							: {
									replaced: true,
									hurry: false,
									leaseTtlMs: 90,
									keepRunIds: [],
									abortRunIds: [runId],
								},
					),
				);
				return;
			}
			if (req.url === machinePaths.pull) {
				if (!pulledOnce) {
					pulledOnce = true;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							replaced: false,
							abortRunIds: [],
							jobs: [
								{
									runId,
									epoch: 1,
									prompt: "hi",
									systemPrompt: "sys",
									workspace: {
										id: newId.workspace(),
										backing: { kind: "remote-desk" },
										syncMode: "manual",
										pullBeforeRun: false,
										pushAfterRun: false,
										remoteRevision: 0,
										artifacts: [],
									},
									agent: {
										runner: "claude-code",
										model: "claude-sonnet-5-5",
									},
								},
							],
						}),
					);
					return;
				}
				await sleep(40);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						replaced: resultAttempts > 0,
						jobs: [],
						abortRunIds: [],
					}),
				);
				return;
			}
			if (req.url === machinePaths.result(runId)) {
				resultAttempts += 1;
				res.writeHead(503, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						error: { code: "internal", message: "Overloaded" },
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
	});

	const port = await new Promise<number>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolve(typeof addr === "object" && addr ? addr.port : 0);
		});
	});
	const cleanupSignal = new AbortController();
	t.after(async () => {
		cleanupSignal.abort();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const machinePromise = runMachine({
		serverUrl: `http://127.0.0.1:${port}`,
		token: newToken.machine(),
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		retryDelaysMs: [20, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: cleanupSignal.signal,
		runners: {
			"claude-code": async () => ({ reply: "done" }),
		},
	});

	const outcome = await Promise.race([
		machinePromise.then(
			() => "resolved" as const,
			(err: unknown) =>
				err instanceof MachineReplacedError
					? ("replaced" as const)
					: ("other_error" as const),
		),
		sleep(600).then(() => "hung_forever" as const),
	]);
	cleanupSignal.abort();
	await machinePromise.catch(() => {});
	assert.equal(outcome, "replaced");
});

test("14. per-agent run claiming preserves room event order across out-of-order outbox materialization", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const setupNode = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const setupServer = await listen(setupNode.app);
	const ana = await setUpAdmin(setupNode.app);
	const client = clientAt(setupServer.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Ordered outbox" });
	const agentId = await addAgent(client, delivery.id, "claude", {
		kind: "server",
	});
	setupServer.close();
	await setupNode.close();

	const directStore = await openPostgresStore(databaseUrl);
	const writerRooms = await openRooms({
		dataDir: sharedDir,
		store: directStore,
		log: silent,
		reconcileStartup: false,
	});
	t.after(async () => {
		await writerRooms.close();
		await directStore.close();
	});

	const preDrainNow = new Date().toISOString();
	const preExisting = await directStore.claimOutbox(
		"setup-drain",
		preDrainNow,
		new Date(Date.now() + 5_000).toISOString(),
		32,
	);
	for (const item of preExisting) {
		await directStore.completeOutbox(item.id, preDrainNow);
	}

	await writerRooms.withRoom(delivery.id, async (room) => {
		const owner = room.state().members.find((m) => m.kind === "human");
		assert.ok(owner);
		const msg1 = newId.message();
		const run1 = newId.run();
		await room.append([
			{
				kind: "message.posted",
				message: {
					id: msg1,
					authorId: owner.id,
					body: "@claude first-task",
					mentions: [agentId],
				},
			},
			{
				kind: "run.queued",
				run: { id: run1, agentId, triggerMessageId: msg1 },
			},
		]);
		const msg2 = newId.message();
		const run2 = newId.run();
		await room.append([
			{
				kind: "message.posted",
				message: {
					id: msg2,
					authorId: owner.id,
					body: "@claude second-task",
					mentions: [agentId],
				},
			},
			{
				kind: "run.queued",
				run: { id: run2, agentId, triggerMessageId: msg2 },
			},
		]);
	});

	const nowMs = Date.now();
	const stalledClaim = await directStore.claimOutbox(
		"stalled-coordinator",
		new Date(nowMs).toISOString(),
		new Date(nowMs + 350).toISOString(),
		2,
	);
	assert.equal(stalledClaim.length, 2);
	assert.equal(stalledClaim[1]?.topic, "run.queued");

	const executedOrder: string[] = [];
	const worker = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async ({ prompt }) => {
			const requestLine = prompt.split("Request to act on:\n")[1] ?? "";
			if (requestLine.includes("first-task")) executedOrder.push("first");
			if (requestLine.includes("second-task")) executedOrder.push("second");
			return { reply: "ok" };
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
		},
	});
	t.after(() => worker.close());

	await sleep(150);
	assert.deepEqual(executedOrder, []);

	await eventually(
		() => executedOrder.length === 2,
		"both queued runs eventually finish after stalled outbox lease expires",
	);
	assert.deepEqual(executedOrder, ["first", "second"]);
});

test("15. expired image sweep atomically deletes unbound claims before removing object bytes", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const s3Config = {
		endpoint: s3.endpoint,
		bucket: s3.bucket,
		region: s3.region,
		accessKeyId: s3.accessKeyId,
		secretAccessKey: s3.secretAccessKey,
	};

	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "all",
			s3: s3Config,
		},
	});
	const server = await listen(gateway.app);

	const realStore = await openPostgresStore(databaseUrl);
	const sweeperStream = await createPostgresEventStream({
		databaseUrl,
		store: realStore,
		log: silent,
		nodeId: "sweeper-node",
	});
	const sweeperObjects = await createS3ObjectStore({
		...s3Config,
		configureLifecycle: false,
	});
	const sweeperRooms = await openRooms({
		dataDir: sharedDir,
		store: realStore,
		eventStream: sweeperStream,
		log: silent,
		holderId: "sweeper-node",
		reconcileStartup: false,
	});

	const expiredSelected = Promise.withResolvers<void>();
	const allowSweepContinue = Promise.withResolvers<void>();
	let interceptExpired = false;
	const proxyStore = new Proxy(realStore, {
		get(target, prop, receiver) {
			if (prop === "expiredImageClaims") {
				return async (nowIso: string, limit: number) => {
					const found = await target.expiredImageClaims(nowIso, limit);
					if (interceptExpired && found.length > 0) {
						interceptExpired = false;
						expiredSelected.resolve();
						await allowSweepContinue.promise;
					}
					return found;
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});

	let sweeperNow = Date.now();
	t.mock.timers.enable({ apis: ["setInterval"] });
	const sweeper = createDurableRunCoordinator({
		role: "control",
		store: proxyStore,
		rooms: sweeperRooms,
		eventStream: sweeperStream,
		objectStore: sweeperObjects,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		now: () => sweeperNow,
	});
	t.mock.timers.reset();
	await sweeper.ready();

	t.after(async () => {
		server.close();
		await sweeper.shutdown();
		await sweeperRooms.close();
		await sweeperObjects.close();
		await sweeperStream.close();
		await realStore.close();
		await gateway.close();
		await s3.close();
	});

	const ana = await setUpAdmin(gateway.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Claim race" });

	const claimRes = await client.post(paths.createImageUpload(delivery.id), {
		name: "race.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	const claim = CreatedImageUpload.parse(await json(claimRes));
	await fetch(claim.upload.url, {
		method: claim.upload.method,
		headers: claim.upload.headers,
		body: tinyPng,
	});
	const completeRes = await client.post(
		paths.completeImageUpload(delivery.id, claim.image.id),
	);
	assert.equal(completeRes.status, 200);

	interceptExpired = true;
	sweeperNow = Date.now() + 25 * 60 * 60 * 1000;
	const sweepTask = sweeper.reconcileOnce();
	await expiredSelected.promise;

	const postRes = await client.post(paths.messages(delivery.id), {
		body: "bound right before sweep delete",
		images: [claim.image.id],
	});
	assert.equal(postRes.status, 201);

	allowSweepContinue.resolve();
	await sweepTask;

	const redirectRes = await fetch(
		new URL(paths.image(delivery.id, claim.image.id), server.url),
		{
			headers: {
				cookie: ana.client.cookie,
				[contractHeader]: contractVersion.web,
			},
			redirect: "manual",
		},
	);
	assert.equal(redirectRes.status, 307);
	const s3Location = redirectRes.headers.get("location");
	assert.ok(s3Location);
	const downloadRes = await fetch(s3Location);
	assert.equal(downloadRes.status, 200);
	assert.deepEqual(
		Buffer.from(await downloadRes.arrayBuffer()),
		Buffer.from(tinyPng),
	);
});

test("16. runMachine serializes sidecar quick pulls with the main pull loop so capacity is never advertised twice", async (t) => {
	const job1 = newId.run();
	const job2 = newId.run();
	const job3 = newId.run();
	const queue = [job1, job2, job3];
	const executed: string[] = [];

	const finishJob1 = Promise.withResolvers<void>();
	const zeroSlotObserved = Promise.withResolvers<void>();
	const releaseZeroSlotPoll = Promise.withResolvers<void>();

	let inFlightPositivePulls = 0;
	let maxConcurrentPositivePulls = 0;

	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", async () => {
			if (req.url === machinePaths.heartbeat) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						replaced: false,
						hurry: false,
						leaseTtlMs: 5_000,
						keepRunIds: [job1, job2, job3],
						abortRunIds: [],
					}),
				);
				return;
			}
			if (req.url === machinePaths.pull) {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
					freeSlots: number;
					waitMs: number;
				};
				if (body.freeSlots === 0) {
					zeroSlotObserved.resolve();
					await releaseZeroSlotPoll.promise;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({ replaced: false, abortRunIds: [], jobs: [] }),
					);
					return;
				}
				inFlightPositivePulls += 1;
				maxConcurrentPositivePulls = Math.max(
					maxConcurrentPositivePulls,
					inFlightPositivePulls,
				);
				try {
					if (body.waitMs === 0) {
						releaseZeroSlotPoll.resolve();
						await sleep(60);
					}
					const nextId = queue.shift();
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							replaced: false,
							abortRunIds: [],
							jobs:
								nextId === undefined
									? []
									: [
											{
												runId: nextId,
												epoch: 1,
												prompt: nextId,
												systemPrompt: "sys",
												workspace: {
													id: newId.workspace(),
													backing: { kind: "remote-desk" },
													syncMode: "manual",
													pullBeforeRun: false,
													pushAfterRun: false,
													remoteRevision: 0,
													artifacts: [],
												},
												agent: {
													runner: "claude-code",
													model: "claude-sonnet-5-5",
												},
											},
										],
						}),
					);
				} finally {
					inFlightPositivePulls -= 1;
				}
				return;
			}
			if (req.url?.includes("/result")) {
				res.writeHead(204);
				res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
	});

	const port = await new Promise<number>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolve(typeof addr === "object" && addr ? addr.port : 0);
		});
	});
	const stop = new AbortController();
	t.after(async () => {
		stop.abort();
		releaseZeroSlotPoll.resolve();
		finishJob1.resolve();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const loop = runMachine({
		serverUrl: `http://127.0.0.1:${port}`,
		token: newToken.machine(),
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		maxJobs: 1,
		retryDelaysMs: [10, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: stop.signal,
		runners: {
			"claude-code": async ({ prompt }) => {
				executed.push(prompt);
				if (prompt === job1) {
					await finishJob1.promise;
				}
				return { reply: "done" };
			},
		},
	});

	await zeroSlotObserved.promise;
	finishJob1.resolve();

	await eventually(
		() => executed.length === 3,
		"all three sequential jobs execute without dropping any leased job",
	);
	assert.equal(maxConcurrentPositivePulls, 1);
	assert.deepEqual(executed, [job1, job2, job3]);

	stop.abort();
	await loop.catch(() => {});
});

test("17. reconcileOnce atomically verifies lease expiration so a concurrent worker renewal is not failed as server-restarted", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const jobStarted = Promise.withResolvers<void>();
	const finishJob = Promise.withResolvers<void>();

	const node = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async () => {
			jobStarted.resolve();
			await finishJob.promise;
			return { reply: "renewed-and-replied" };
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "all",
		},
	});
	const server = await listen(node.app);

	const realStore = await openPostgresStore(databaseUrl);
	const sweeperStream = await createPostgresEventStream({
		databaseUrl,
		store: realStore,
		log: silent,
		nodeId: "control-sweeper",
	});
	const sweeperObjects = createDirectoryObjectStore({ dataDir: sharedDir });
	const sweeperRooms = await openRooms({
		dataDir: sharedDir,
		store: realStore,
		eventStream: sweeperStream,
		log: silent,
		holderId: "control-sweeper",
		reconcileStartup: false,
	});

	let sweeperNow = Date.now();
	let renewDuringSnapshot = false;
	const proxyStore = new Proxy(realStore, {
		get(target, prop, receiver) {
			if (prop === "expiredLeasedRuns") {
				return async (nowIso: string, limit: number) => {
					const expired = await target.expiredLeasedRuns(nowIso, limit);
					if (renewDuringSnapshot && expired.length > 0) {
						renewDuringSnapshot = false;
						for (const run of expired) {
							await target.renewDurableRunLease({
								runId: run.id,
								epoch: run.leaseEpoch,
								leaseExpiresAt: new Date(sweeperNow + 60_000).toISOString(),
								updatedAt: new Date(sweeperNow).toISOString(),
							});
						}
					}
					return expired;
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});

	t.mock.timers.enable({ apis: ["setInterval"] });
	const sweeper = createDurableRunCoordinator({
		role: "control",
		store: proxyStore,
		rooms: sweeperRooms,
		eventStream: sweeperStream,
		objectStore: sweeperObjects,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		now: () => sweeperNow,
	});
	t.mock.timers.reset();
	await sweeper.ready();

	t.after(async () => {
		finishJob.resolve();
		server.close();
		await sweeper.shutdown();
		await sweeperRooms.close();
		await sweeperObjects.close();
		await sweeperStream.close();
		await realStore.close();
		await node.close();
	});

	const ana = await setUpAdmin(node.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Atomic expiry" });
	await addAgent(client, delivery.id, "claude", { kind: "server" });

	await say(client, delivery.id, "@claude hold-lease");
	const initialEvents = await readEvents(
		client,
		delivery.id,
		(evs) => queuedRunIds(evs).length >= 1,
	);
	const [runId] = queuedRunIds(initialEvents);
	assert.ok(runId);
	await jobStarted.promise;

	renewDuringSnapshot = true;
	sweeperNow = Date.now() + 30_000;
	await sweeper.reconcileOnce();

	finishJob.resolve();
	const events = await readEvents(client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, runId)?.kind, "succeeded");
});

test("18. legacy pre-1.10 machine clients receive 200 image bytes instead of 307 redirects when S3 is enabled", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		contract: {
			machine: { current: version(contractVersion.machine), oldestMajor: 1 },
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "all",
			s3: {
				endpoint: s3.endpoint,
				bucket: s3.bucket,
				region: s3.region,
				accessKeyId: s3.accessKeyId,
				secretAccessKey: s3.secretAccessKey,
			},
		},
	});
	const server = await listen(gateway.app);
	t.after(async () => {
		await gateway.close();
		server.close();
		await s3.close();
	});

	const ana = await setUpAdmin(gateway.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Legacy S3 image" });
	const createdMachine = await createMachine(client, "LegacyMac");

	const legacyHeaders = {
		authorization: `Bearer ${createdMachine.token}`,
		[contractHeader]: "1.9.0",
	};
	const sseRes = await gateway.app.request(machinePaths.jobs, {
		headers: legacyHeaders,
	});
	assert.equal(sseRes.status, 200);
	const connectionId = sseRes.headers.get(machineConnectionHeader);
	assert.ok(connectionId);
	assert.ok(sseRes.body);
	const reader = sseRes.body.getReader();
	const pump = (async () => {
		try {
			while (!(await reader.read()).done) {}
		} catch {}
	})();
	t.after(async () => {
		await reader.cancel().catch(() => {});
		await pump;
	});

	await eventually(async () => {
		const progRes = await gateway.app.request(machinePaths.programs, {
			method: "POST",
			headers: {
				...legacyHeaders,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				connectionId,
				programs: readyReport(),
			}),
		});
		return progRes.status === 204;
	}, "legacy SSE reports programs");

	await addAgent(client, delivery.id, "mac", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});

	const claimRes = await client.post(paths.createImageUpload(delivery.id), {
		name: "legacy.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	const claim = CreatedImageUpload.parse(await json(claimRes));
	await fetch(claim.upload.url, {
		method: claim.upload.method,
		headers: claim.upload.headers,
		body: tinyPng,
	});
	const completeRes = await client.post(
		paths.completeImageUpload(delivery.id, claim.image.id),
	);
	assert.equal(completeRes.status, 200);

	const postRes = await client.post(paths.messages(delivery.id), {
		body: "@mac describe image",
		images: [claim.image.id],
	});
	assert.equal(postRes.status, 201);
	const queuedEvents = await readEvents(
		client,
		delivery.id,
		(evs) => queuedRunIds(evs).length >= 1,
	);
	const [runId] = queuedRunIds(queuedEvents);
	assert.ok(runId);

	const imageRes = await fetch(
		new URL(machinePaths.jobImage(runId, claim.image.id), server.url),
		{
			headers: {
				authorization: `Bearer ${createdMachine.token}`,
				[contractHeader]: "1.9.0",
			},
			redirect: "error",
		},
	);
	assert.equal(imageRes.status, 200);
	assert.deepEqual(
		Buffer.from(await imageRes.arrayBuffer()),
		Buffer.from(tinyPng),
	);
});

test("19. completeImageUpload releases completion claims on S3 failures and recovers abandoned completing claims", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "all",
			s3: {
				endpoint: s3.endpoint,
				bucket: s3.bucket,
				region: s3.region,
				accessKeyId: s3.accessKeyId,
				secretAccessKey: s3.secretAccessKey,
			},
		},
	});
	const server = await listen(gateway.app);
	const directStore = await openPostgresStore(databaseUrl);

	t.after(async () => {
		await gateway.close();
		server.close();
		await directStore.close();
		await s3.close();
	});

	const ana = await setUpAdmin(gateway.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, {
		title: "Recover completing",
	});

	const claimRes1 = await client.post(paths.createImageUpload(delivery.id), {
		name: "transient.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	const claim1 = CreatedImageUpload.parse(await json(claimRes1));
	await fetch(claim1.upload.url, {
		method: claim1.upload.method,
		headers: claim1.upload.headers,
		body: tinyPng,
	});

	s3.failNextCopy();
	const failedComplete = await client.post(
		paths.completeImageUpload(delivery.id, claim1.image.id),
	);
	assert.equal(failedComplete.status >= 500, true);

	const retryComplete = await client.post(
		paths.completeImageUpload(delivery.id, claim1.image.id),
	);
	assert.equal(retryComplete.status, 200);

	const claimRes2 = await client.post(paths.createImageUpload(delivery.id), {
		name: "abandoned.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	const claim2 = CreatedImageUpload.parse(await json(claimRes2));
	await fetch(claim2.upload.url, {
		method: claim2.upload.method,
		headers: claim2.upload.headers,
		body: tinyPng,
	});

	await directStore.updateImageClaimObjectKey(
		delivery.id,
		claim2.image.id,
		`staging/${delivery.id}/completing_1_${claim2.image.id}`,
	);
	const recoveredComplete = await client.post(
		paths.completeImageUpload(delivery.id, claim2.image.id),
	);
	assert.equal(recoveredComplete.status, 200);
});

test("20. a pull-consumer heartbeat that omits a leased run releases it while a pull is open", {
	timeout: 20_000,
}, async (t) => {
	const pupa = await startPupa({ limits: { disconnectGraceMs: 10_000 } });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Dropped lease" });
	const machine = await createMachine(ana.client, "Box");
	const headers = {
		[contractHeader]: String(contractVersion.machine),
		authorization: `Bearer ${machine.token}`,
		"content-type": "application/json",
	};
	const connectionId = newId.machineConnection();
	assert.equal(
		(
			await pupa.app.request(machinePaths.heartbeat, {
				method: "POST",
				headers,
				body: JSON.stringify({
					connectionId,
					register: true,
					contractVersion: String(contractVersion.machine),
					programs: readyReport(),
					runs: [],
				}),
			})
		).status,
		200,
	);
	await addAgent(ana.client, delivery.id, "bot", {
		kind: "machine",
		machineId: machine.machine.id,
		acceptsRoomCommands: true,
	});
	await ana.client.post(paths.messages(delivery.id), { body: "@bot once" });
	const first = (await (
		await pupa.app.request(machinePaths.pull, {
			method: "POST",
			headers,
			body: JSON.stringify({ connectionId, freeSlots: 1, waitMs: 0 }),
		})
	).json()) as { jobs: Array<{ runId: string; epoch: number }> };
	const dropped = first.jobs[0];
	assert.ok(dropped);

	const openPull = pupa.app.request(machinePaths.pull, {
		method: "POST",
		headers,
		body: JSON.stringify({ connectionId, freeSlots: 0, waitMs: 8_000 }),
	});
	await sleep(5_000);
	assert.equal(
		(
			await pupa.app.request(machinePaths.heartbeat, {
				method: "POST",
				headers,
				body: JSON.stringify({
					connectionId,
					contractVersion: String(contractVersion.machine),
					runs: [],
				}),
			})
		).status,
		200,
	);
	const second = (await (
		await pupa.app.request(machinePaths.pull, {
			method: "POST",
			headers,
			body: JSON.stringify({ connectionId, freeSlots: 1, waitMs: 0 }),
		})
	).json()) as { jobs: Array<{ runId: string; epoch: number }> };
	const again = second.jobs[0];
	assert.ok(again);
	assert.equal(again.runId, dropped.runId);
	assert.equal(again.epoch, dropped.epoch + 1);
	await pupa.close();
	await Promise.resolve(openPull).catch(() => undefined);
});

test("21. cross-gateway heartbeatMachine CAS never overwrites a concurrently registered replacement connection", async (t) => {
	const databaseUrl = await createTestDatabase();
	const storeB = await openPostgresStore(databaseUrl);

	const poolA = new pg.Pool({ connectionString: databaseUrl, max: 4 });
	let interceptMachineRead = false;
	const selectReadDone = Promise.withResolvers<void>();
	const allowUpdateContinue = Promise.withResolvers<void>();

	const wrapSql = (client: pg.Pool | pg.PoolClient): Sql => ({
		query: async (sql, params = []) => {
			const result = await client.query(sql, [...params]);
			if (
				interceptMachineRead &&
				sql.includes("FROM machines WHERE id = $1 AND revoked_at IS NULL")
			) {
				interceptMachineRead = false;
				selectReadDone.resolve();
				await allowUpdateContinue.promise;
			}
			return { rows: result.rows, changes: result.rowCount ?? 0 };
		},
		script: async (sql) => {
			await client.query(sql);
		},
	});

	const dbA: Database = {
		...wrapSql(poolA),
		hold: async (work) => {
			const client = await poolA.connect();
			try {
				return await work(wrapSql(client));
			} finally {
				client.release();
			}
		},
		close: async () => {
			await poolA.end().catch(() => undefined);
		},
	};
	const storeA = storeOver(dbA);

	t.after(async () => {
		allowUpdateContinue.resolve();
		await storeA.close();
		await storeB.close();
	});

	const ownerId = newId.user();
	await storeB.insertUser(
		{
			user: {
				id: ownerId,
				email: Email.parse("owner@example.com"),
				displayName: "Owner",
				isAdmin: true,
			},
			passwordHash: "hash",
		},
		new Date().toISOString(),
	);
	const machineId = newId.machine();
	await storeB.insertMachine(
		{
			id: machineId,
			ownerId,
			name: "Mac",
			createdAt: new Date().toISOString(),
		},
		"tok-hash",
	);

	const conn1 = newId.machineConnection();
	const conn2 = newId.machineConnection();

	await storeB.heartbeatMachine({
		id: machineId,
		connectionId: conn1,
		register: true,
		contractVersion: contractVersion.machine,
		at: new Date(1_000).toISOString(),
	});

	interceptMachineRead = true;
	const staleBeatPromise = storeA.heartbeatMachine({
		id: machineId,
		connectionId: conn1,
		register: false,
		at: new Date(2_000).toISOString(),
	});
	await selectReadDone.promise;

	const registerRes = await storeB.heartbeatMachine({
		id: machineId,
		connectionId: conn2,
		register: true,
		contractVersion: contractVersion.machine,
		at: new Date(3_000).toISOString(),
	});
	assert.equal(registerRes?.replaced, false);
	assert.equal(registerRes?.previousConnectionId, conn1);

	allowUpdateContinue.resolve();
	const staleBeat = await staleBeatPromise;
	assert.equal(staleBeat?.replaced, true);

	const finalState = await storeB.machineState(machineId);
	assert.equal(finalState?.connectionId, conn2);

	const nextBeatConn2 = await storeB.heartbeatMachine({
		id: machineId,
		connectionId: conn2,
		register: false,
		at: new Date(4_000).toISOString(),
	});
	assert.equal(nextBeatConn2?.replaced, false);
});

test("22. concurrent setup requests across gateways create only one administrator and return 409 setup_done to losers", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	let hashArrivals = 0;
	const bothHashing = Promise.withResolvers<void>();
	const barrierPasswords = {
		hash: async (password: string) => {
			hashArrivals += 1;
			if (hashArrivals >= 2) bothHashing.resolve();
			await Promise.race([bothHashing.promise, sleep(200)]);
			return `hashed:${password}`;
		},
		verify: async (password: string, stored: string) =>
			stored === `hashed:${password}`,
	};

	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		passwords: barrierPasswords,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		passwords: barrierPasswords,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const directStore = await openPostgresStore(databaseUrl);
	t.after(async () => {
		await Promise.all([gatewayA.close(), gatewayB.close()]);
		await directStore.close();
	});

	const codes = await directStore.activeSetupCodes();
	const code = codes[0];

	const [resA, resB] = await Promise.all([
		gatewayA.app.request(paths.setup, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({
				...(code === undefined ? {} : { code }),
				email: "admin-a@example.com",
				displayName: "Admin A",
				password: "correct-horse-battery",
			}),
		}),
		gatewayB.app.request(paths.setup, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({
				...(code === undefined ? {} : { code }),
				email: "admin-b@example.com",
				displayName: "Admin B",
				password: "correct-horse-battery",
			}),
		}),
	]);

	const statuses = [resA.status, resB.status].sort((a, b) => a - b);
	assert.deepEqual(statuses, [201, 409]);

	const users = await directStore.users();
	assert.equal(users.length, 1);
	assert.equal(users[0]?.isAdmin, true);
});

test("24. restarting during machine grace keeps a started waiting run recoverable", async (t) => {
	const dataDir = tempDir();
	const databaseUrl = await createTestDatabase();
	const seen = "2026-11-28T00:00:10.000Z";
	const seenMs = Date.parse(seen);
	const graceMs = 120_000;
	const deadline = new Date(seenMs + graceMs).toISOString();
	const machineId = newId.machine();
	const agentId = newId.member();
	const humanId = newId.member();
	const runId = newId.run();
	const laterRunId = newId.run();
	const messageId = newId.message();
	const ana: User = {
		id: newId.user(),
		email: Email.parse("grace@example.com"),
		displayName: "Grace",
		isAdmin: true,
	};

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
			title: "Grace",
			brief: "",
		},
		{ id: defaultOrgId },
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

	let clock = seenMs + 30_000;
	const store = await openPostgresStore(databaseUrl);
	const stream = await createPostgresEventStream({
		databaseUrl,
		store,
		log: silent,
		nodeId: "grace-restart",
	});
	const objects = createDirectoryObjectStore({ dataDir });
	const rooms = await openRooms({
		dataDir,
		store,
		eventStream: stream,
		log: silent,
		holderId: "grace-restart",
		graceMs,
		now: () => clock,
	});
	t.mock.timers.enable({ apis: ["setInterval"] });
	const coordinator = createDurableRunCoordinator({
		store,
		rooms,
		eventStream: stream,
		objectStore: objects,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs,
		now: () => clock,
	});
	t.after(async () => {
		await coordinator.shutdown();
		await rooms.close();
		await stream.close();
		await objects.close();
		await store.close();
	});
	await coordinator.ready();

	const recovered = await store.durableRun(runId);
	assert.equal(recovered?.status, "waiting");
	assert.ok(recovered?.startedAt);
	assert.equal(recovered?.graceDeadline, deadline);
	const laterConn = newId.machineConnection();
	await store.connectMachineSession({
		id: machineId,
		connectionId: laterConn,
		contractVersion: String(contractVersion.machine),
		at: new Date(clock).toISOString(),
	});
	assert.deepEqual(
		await store.claimMachineRuns({
			machineId,
			connectionId: laterConn,
			readyRunners: ["claude-code"],
			limit: 1,
			nowIso: new Date(clock).toISOString(),
			leaseExpiresAtIso: new Date(clock + 60_000).toISOString(),
		}),
		[],
	);

	clock = seenMs + graceMs + 1_000;
	await coordinator.reconcileOnce();
	assert.equal((await store.durableRun(runId))?.status, "finished");
	await store.insertDurableRun({
		id: laterRunId,
		deliveryId: created.delivery.id,
		agentId,
		triggerMessageId: newId.message(),
		hostKind: "machine",
		machineId,
		machineName: "laptop",
		runner: "claude-code",
		queuedSeq: (recovered?.queuedSeq ?? 0) + 1,
		createdAt: new Date(clock).toISOString(),
	});
	const later = await store.claimMachineRuns({
		machineId,
		connectionId: laterConn,
		readyRunners: ["claude-code"],
		limit: 1,
		nowIso: new Date(clock).toISOString(),
		leaseExpiresAtIso: new Date(clock + 60_000).toISOString(),
	});
	assert.equal(later[0]?.id, laterRunId);
});

test("23. an offline sweep does not fail a queued run a reconnecting pull already leased", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const store = await openPostgresStore(databaseUrl);
	const stream = await createPostgresEventStream({
		databaseUrl,
		store,
		log: silent,
		nodeId: "offline-sweep",
	});
	const objects = createDirectoryObjectStore({ dataDir: sharedDir });
	const rooms = await openRooms({
		dataDir: sharedDir,
		store,
		eventStream: stream,
		log: silent,
		holderId: "offline-sweep",
		reconcileStartup: false,
	});
	const owner = {
		user: {
			id: newId.user(),
			email: Email.parse("offline@example.com"),
			displayName: "Offline",
			isAdmin: true,
		} satisfies User,
		passwordHash: "hash",
	};
	await store.insertUser(owner, new Date(0).toISOString());
	const delivery = {
		id: newId.delivery(),
		title: "Offline race",
		brief: "",
		ownerId: newId.member(),
		createdAt: new Date(0).toISOString(),
		orgId: defaultOrgId,
	};
	await store.insertDelivery(delivery);
	const machineId = newId.machine();
	await store.insertMachine(
		{
			id: machineId,
			ownerId: owner.user.id,
			name: "Box",
			createdAt: new Date(0).toISOString(),
		},
		"token-hash",
	);
	const runId = newId.run();
	await store.insertDurableRun({
		id: runId,
		deliveryId: delivery.id,
		agentId: newId.member(),
		triggerMessageId: newId.message(),
		hostKind: "machine",
		machineId,
		machineName: "Box",
		runner: "claude-code",
		queuedSeq: 1,
		createdAt: new Date(0).toISOString(),
	});
	const racing = new Proxy(store, {
		get(target, prop, receiver) {
			if (prop === "unfinishedDurableRuns") {
				return async () => {
					const rows = await target.unfinishedDurableRuns();
					for (const run of rows) {
						if (
							run.id === runId &&
							run.hostKind === "machine" &&
							run.status === "queued"
						) {
							const reconnectedConn = newId.machineConnection();
							await target.connectMachineSession({
								id: machineId,
								connectionId: reconnectedConn,
								contractVersion: String(contractVersion.machine),
								at: new Date().toISOString(),
							});
							await target.claimMachineRuns({
								machineId,
								connectionId: reconnectedConn,
								readyRunners: ["claude-code"],
								limit: 1,
								nowIso: new Date().toISOString(),
								leaseExpiresAtIso: new Date(Date.now() + 60_000).toISOString(),
							});
						}
					}
					return rows;
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	const coordinator = createDurableRunCoordinator({
		store: racing,
		rooms,
		eventStream: stream,
		objectStore: objects,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs: 1_000,
	});
	t.after(async () => {
		await coordinator.shutdown();
		await rooms.close();
		await stream.close();
		await objects.close();
		await store.close();
	});
	await coordinator.ready();
	await coordinator.reconcileOnce();
	const run = await store.durableRun(runId);
	assert.equal(run?.status, "leased");
	assert.equal(run?.leaseEpoch, 1);
});

test("24. createS3ObjectStore preserves existing bucket lifecycle and CORS policies while enabling cross-origin direct uploads", async (t) => {
	const s3 = await startFakeS3Server();
	s3.seedLifecycleXml(
		[
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
			"<Rule>",
			"<ID>keep-audit-logs</ID>",
			"<Filter><Prefix>logs/</Prefix></Filter>",
			"<Status>Enabled</Status>",
			"<Expiration><Days>365</Days></Expiration>",
			"</Rule>",
			"</LifecycleConfiguration>",
		].join(""),
	);
	s3.seedCorsXml(
		[
			'<?xml version="1.0" encoding="UTF-8"?>',
			"<CORSConfiguration>",
			"<CORSRule>",
			"<ID>keep-cdn-origin</ID>",
			"<AllowedOrigin>https://cdn.example.com</AllowedOrigin>",
			"<AllowedMethod>GET</AllowedMethod>",
			"</CORSRule>",
			"</CORSConfiguration>",
		].join(""),
	);

	const databaseUrl = await createTestDatabase();
	const gateway = await startPupa({
		databaseUrl,
		dataDir: tempDir(),
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: new URL("https://pupa.example.com"),
			role: "all",
			s3: {
				endpoint: s3.endpoint,
				publicEndpoint: s3.endpoint,
				bucket: s3.bucket,
				region: s3.region,
				accessKeyId: s3.accessKeyId,
				secretAccessKey: s3.secretAccessKey,
			},
		},
	});
	t.after(async () => {
		await gateway.close();
		await s3.close();
	});

	const mergedLifecycle = s3.lifecycleXml() ?? "";
	assert.equal(mergedLifecycle.includes("<ID>keep-audit-logs</ID>"), true);
	assert.equal(mergedLifecycle.includes("<Prefix>logs/</Prefix>"), true);
	assert.equal(
		mergedLifecycle.includes("<ID>pupa-expire-uncommitted-staging</ID>"),
		true,
	);
	assert.equal(mergedLifecycle.includes("<Prefix>staging/</Prefix>"), true);

	const mergedCors = s3.corsXml() ?? "";
	assert.equal(mergedCors.includes("<ID>keep-cdn-origin</ID>"), true);
	assert.equal(
		mergedCors.includes("<ID>pupa-direct-object-transfer</ID>"),
		true,
	);
	assert.equal(
		mergedCors.includes(
			"<AllowedOrigin>https://pupa.example.com</AllowedOrigin>",
		),
		true,
	);

	const tmpStore = await openPostgresStore(databaseUrl);
	const codes = await tmpStore.activeSetupCodes();
	await tmpStore.close();
	const setupRes = await gateway.app.request(paths.setup, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			[contractHeader]: contractVersion.web,
		},
		body: JSON.stringify({
			code: codes[0],
			email: "ana@example.com",
			displayName: "Ana",
			password: "correct-horse-battery",
		}),
	});
	assert.equal(setupRes.status, 201);
	const cookie = setupRes.headers.get("set-cookie")?.split(";")[0];
	assert.ok(cookie);

	const createDelRes = await gateway.app.request(paths.deliveries, {
		method: "POST",
		headers: {
			cookie,
			"content-type": "application/json",
			[contractHeader]: contractVersion.web,
		},
		body: JSON.stringify({
			title: "CORS upload",
			brief: "",
		}),
	});
	assert.equal(createDelRes.status, 201);
	const createdDelivery = (await createDelRes.json()) as { id: string };

	const claimRes = await gateway.app.request(
		`/api/deliveries/${createdDelivery.id}/images/uploads`,
		{
			method: "POST",
			headers: {
				cookie,
				"content-type": "application/json",
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({
				name: "preflight.png",
				mediaType: "image/png",
				bytes: tinyPng.byteLength,
			}),
		},
	);
	assert.equal(claimRes.status, 201);
	const claim = CreatedImageUpload.parse(await claimRes.json());

	const preflight = await fetch(claim.upload.url, {
		method: "OPTIONS",
		headers: {
			origin: "https://pupa.example.com",
			"access-control-request-method": "PUT",
			"access-control-request-headers": "content-type",
		},
	});
	assert.equal(preflight.status, 200);
	assert.equal(
		preflight.headers.get("access-control-allow-origin"),
		"https://pupa.example.com",
	);
	assert.equal(
		preflight.headers.get("access-control-allow-methods")?.includes("PUT"),
		true,
	);
});

test("25. server worker renews its run lease during room-lease contention in job preparation and outbox offline settlement fences against reconnected pulls", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const controlNode = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const server = await listen(controlNode.app);
	const directStore = await openPostgresStore(databaseUrl);

	const ana = await setUpAdmin(controlNode.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Prep contention" });
	const agentId = await addAgent(client, delivery.id, "claude", {
		kind: "server",
	});

	const writerRooms = await openRooms({
		dataDir: sharedDir,
		store: directStore,
		log: silent,
		reconcileStartup: false,
	});
	const runId = newId.run();
	await writerRooms.withRoom(delivery.id, async (room) => {
		const owner = room.state().members.find((m) => m.kind === "human");
		assert.ok(owner);
		const msgId = newId.message();
		await room.append([
			{
				kind: "message.posted",
				message: {
					id: msgId,
					authorId: owner.id,
					body: "@claude survive contention",
					mentions: [agentId],
				},
			},
			{
				kind: "run.queued",
				run: { id: runId, agentId, triggerMessageId: msgId },
			},
		]);
	});
	await writerRooms.close();

	const lockNow = Date.now();
	const blockingLease = await directStore.acquireRoomLease(
		delivery.id,
		"contending-holder",
		new Date(lockNow).toISOString(),
		new Date(lockNow + 2_200).toISOString(),
	);
	assert.ok(blockingLease);

	const workerNode = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async () => ({ reply: "survived-prep-contention" }),
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
		},
	});

	t.after(async () => {
		await Promise.all([controlNode.close(), workerNode.close()]);
		server.close();
		await directStore.close();
	});

	await sleep(1_900);
	await directStore.releaseRoomLease(
		delivery.id,
		"contending-holder",
		blockingLease.epoch,
	);

	const events = await readEvents(client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, runId)?.kind, "succeeded");
});

test("26. large multi-job machine pulls stay below maxFrameChars per batch and execute all queued jobs without reconnecting", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	let registerCount = 0;
	const pullSizes: number[] = [];
	const node = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async () => ({ reply: "R".repeat(124 * 1024) }),
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "all",
		},
	});
	const server = await listen(node.app, async (request, env) => {
		const pathname = new URL(request.url).pathname;
		if (pathname === machinePaths.heartbeat) {
			const body = (await request.clone().json()) as { register?: boolean };
			if (body.register === true) registerCount += 1;
		}
		if (pathname !== machinePaths.pull) return undefined;
		const response = await node.app.fetch(request, env);
		if (!response.ok) return response;
		const text = await response.text();
		pullSizes.push(text.length);
		return new Response(text, {
			status: response.status,
			headers: response.headers,
		});
	});
	const directStore = await openPostgresStore(databaseUrl);
	const stopMachine = new AbortController();
	let machineLoop: Promise<void> | undefined;
	t.after(async () => {
		stopMachine.abort();
		await machineLoop?.catch(() => undefined);
		await node.close();
		server.close();
		await directStore.close();
	});

	const ana = await setUpAdmin(node.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Large batch pull" });
	const createdMachine = await createMachine(client, "Heavy Puller");

	await addAgent(client, delivery.id, "seeder", { kind: "server" });
	for (let index = 0; index < 10; index += 1) {
		await say(client, delivery.id, `@seeder seed ${index}`);
		await readEvents(client, delivery.id, finishedRuns(index + 1));
	}

	let completedLocal = 0;
	machineLoop = runMachine({
		serverUrl: server.url,
		token: createdMachine.token,
		workspacesRoot: tempDir(),
		runners: {
			"claude-code": async ({ prompt }) => {
				assert.ok(prompt.length > 1_150_000);
				completedLocal += 1;
				return { reply: "batch-ok" };
			},
		},
		probe: async () => readyReport(),
		log: quietLog,
		signal: stopMachine.signal,
		retryDelaysMs: [20, 40],
	});
	await eventually(async () => {
		const list = MachineList.parse(
			await json(await client.get(paths.machines)),
		);
		return (
			list.machines.find((item) => item.id === createdMachine.machine.id)
				?.programs["claude-code"].state === "ready"
		);
	}, "machine reports ready before adding agents");

	const handles = Array.from({ length: 8 }, (_, index) => `heavy${index}`);
	for (const handle of handles) {
		await addAgent(client, delivery.id, handle, {
			kind: "machine",
			machineId: createdMachine.machine.id,
			acceptsRoomCommands: true,
		});
	}

	await say(
		client,
		delivery.id,
		`${handles.map((handle) => `@${handle}`).join(" ")} summarize all`,
	);

	await eventually(
		() => completedLocal === 8 || registerCount >= 2,
		"machine either completes all 8 jobs or drops the oversized pull and reconnects",
	);
	assert.equal(registerCount, 1);
	assert.equal(completedLocal, 8);
	const events = await readEvents(client, delivery.id, finishedRuns(18));
	const runIds = queuedRunIds(events).slice(10);
	assert.equal(runIds.length, 8);
	for (const runId of runIds) {
		assert.equal(outcomeOf(events, runId)?.kind, "succeeded");
	}
	const nonEmptyPulls = pullSizes.filter((chars) => chars > 256);
	assert.ok(nonEmptyPulls.length >= 2);
	for (const chars of nonEmptyPulls) {
		assert.ok(chars < 8 * 1024 * 1024);
	}
});

test("27. pullMachineJobs fences run claims against a replacement connection registered after initial machineState read", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const serverB = await listen(gatewayB.app);
	const ana = await setUpAdmin(gatewayB.app);
	const clientB = clientAt(serverB.url, ana.client.cookie);
	const delivery = await createDelivery(clientB, {
		title: "Pull replace race",
	});
	const createdMachine = await createMachine(clientB, "Raced Box");

	const conn1 = newId.machineConnection();
	const conn2 = newId.machineConnection();
	const machineHeaders = {
		[contractHeader]: String(contractVersion.machine),
		authorization: `Bearer ${createdMachine.token}`,
		"content-type": "application/json",
	};

	await gatewayB.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: machineHeaders,
		body: JSON.stringify({
			connectionId: conn1,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	await addAgent(clientB, delivery.id, "bot", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(clientB, delivery.id, "@bot run only on replacement");

	const storeA = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "pull-race-a",
	});
	const objectsA = createDirectoryObjectStore({ dataDir: sharedDir });
	const roomsA = await openRooms({
		dataDir: sharedDir,
		store: storeA,
		eventStream: streamA,
		log: silent,
		holderId: "pull-race-a",
		reconcileStartup: false,
	});

	let triggerReplacementOnTouch = false;
	const racingStoreA = new Proxy(storeA, {
		get(target, prop, receiver) {
			if (prop === "touchMachine") {
				return async (id: typeof createdMachine.machine.id, at: string) => {
					await target.touchMachine(id, at);
					if (triggerReplacementOnTouch) {
						triggerReplacementOnTouch = false;
						const reg = await gatewayB.app.request(machinePaths.heartbeat, {
							method: "POST",
							headers: machineHeaders,
							body: JSON.stringify({
								connectionId: conn2,
								register: true,
								contractVersion: String(contractVersion.machine),
								programs: readyReport(),
								runs: [],
							}),
						});
						assert.equal(reg.status, 200);
					}
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	const coordinatorA = createDurableRunCoordinator({
		store: racingStoreA,
		rooms: roomsA,
		eventStream: streamA,
		objectStore: objectsA,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
	});

	t.after(async () => {
		await coordinatorA.shutdown();
		await roomsA.close();
		await streamA.close();
		await objectsA.close();
		await storeA.close();
		await gatewayB.close();
		serverB.close();
	});

	await coordinatorA.ready();
	await coordinatorA.drainOutboxOnce();

	triggerReplacementOnTouch = true;
	const stalePull = await coordinatorA.pullMachineJobs(
		createdMachine.machine.id,
		createdMachine.machine.name,
		{ connectionId: conn1, freeSlots: 1, waitMs: 0 },
	);
	assert.ok(stalePull);
	assert.equal(stalePull.replaced, true);
	assert.deepEqual(stalePull.jobs, []);

	const freshPullRes = await gatewayB.app.request(machinePaths.pull, {
		method: "POST",
		headers: machineHeaders,
		body: JSON.stringify({ connectionId: conn2, freeSlots: 1, waitMs: 0 }),
	});
	assert.equal(freshPullRes.status, 200);
	const freshPull = (await freshPullRes.json()) as {
		replaced: boolean;
		jobs: Array<{ runId: string }>;
	};
	assert.equal(freshPull.replaced, false);
	assert.equal(freshPull.jobs.length, 1);
});

test("28. pullMachineJobs refuses to dispatch a job cancelled while buildMachineJobForRun is preparing it", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const server = await listen(gateway.app);
	const ana = await setUpAdmin(gateway.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, {
		title: "Start fence cancel",
	});
	const createdMachine = await createMachine(client, "Fenced Box");

	const conn = newId.machineConnection();
	const machineHeaders = {
		[contractHeader]: String(contractVersion.machine),
		authorization: `Bearer ${createdMachine.token}`,
		"content-type": "application/json",
	};
	await gateway.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: machineHeaders,
		body: JSON.stringify({
			connectionId: conn,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	await addAgent(client, delivery.id, "bot", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(client, delivery.id, "@bot cancel during prep");

	const storeA = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "start-fence-node",
	});
	const objectsA = createDirectoryObjectStore({ dataDir: sharedDir });
	const roomsA = await openRooms({
		dataDir: sharedDir,
		store: storeA,
		eventStream: streamA,
		log: silent,
		holderId: "start-fence-node",
		reconcileStartup: false,
	});

	let cancelBeforeStart = false;
	const racingStore = new Proxy(storeA, {
		get(target, prop, receiver) {
			if (prop === "updateDurableRunStart") {
				return async (
					input: Parameters<typeof target.updateDurableRunStart>[0],
				) => {
					if (cancelBeforeStart) {
						cancelBeforeStart = false;
						await target.requestDurableRunCancel(
							input.runId,
							new Date().toISOString(),
						);
					}
					return target.updateDurableRunStart(input);
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	const coordinatorA = createDurableRunCoordinator({
		store: racingStore,
		rooms: roomsA,
		eventStream: streamA,
		objectStore: objectsA,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
	});

	t.after(async () => {
		await coordinatorA.shutdown();
		await roomsA.close();
		await streamA.close();
		await objectsA.close();
		await storeA.close();
		await gateway.close();
		server.close();
	});

	await coordinatorA.ready();
	await coordinatorA.drainOutboxOnce();

	cancelBeforeStart = true;
	const pulled = await coordinatorA.pullMachineJobs(
		createdMachine.machine.id,
		createdMachine.machine.name,
		{ connectionId: conn, freeSlots: 1, waitMs: 0 },
	);
	assert.ok(pulled);
	assert.deepEqual(pulled.jobs, []);

	const events = await readEvents(client, delivery.id, finishedRuns(1));
	const [runId] = queuedRunIds(events);
	assert.ok(runId);
	assert.equal(outcomeOf(events, runId)?.kind, "cancelled");
});

test("29. stale setup codes left by crashed gateways expire while live gateways refresh their setup codes", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const directStore = await openPostgresStore(databaseUrl);

	const staleCode = "stale-crashed-gateway-code";
	await directStore.registerSetupCode(
		"crashed-gateway-node",
		staleCode,
		new Date(Date.now() - 10 * 60_000).toISOString(),
	);

	const liveGateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "0.0.0.0",
			publicUrl: new URL("https://pupa.example.com"),
			role: "control",
		},
	});

	t.after(async () => {
		await liveGateway.close();
		await directStore.close();
	});

	const allCodes = await directStore.activeSetupCodes(
		new Date(Date.now() - 20 * 60_000).toISOString(),
		60 * 60_000,
	);
	void allCodes;
	const initialCodes = await directStore.activeSetupCodes();
	const liveCode = initialCodes.find((code) => code !== staleCode);
	assert.ok(liveCode);

	const rejected = await liveGateway.app.request(paths.setup, {
		method: "POST",
		headers: {
			origin: "https://pupa.example.com",
			"content-type": "application/json",
			[contractHeader]: contractVersion.web,
		},
		body: JSON.stringify({
			email: "intruder@example.com",
			displayName: "Intruder",
			password: "correct-horse-battery",
			code: staleCode,
		}),
	});
	assert.equal(rejected.status, 403);

	const accepted = await liveGateway.app.request(paths.setup, {
		method: "POST",
		headers: {
			origin: "https://pupa.example.com",
			"content-type": "application/json",
			[contractHeader]: contractVersion.web,
		},
		body: JSON.stringify({
			email: "admin@example.com",
			displayName: "Admin",
			password: "correct-horse-battery",
			code: liveCode,
		}),
	});
	assert.equal(accepted.status, 201);
});

test("30. cold room activation synchronizes concurrent cross-gateway invite acceptance before seatedIn checks membership", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const serverA = await listen(gatewayA.app);
	const ana = await setUpAdmin(gatewayA.app);
	const clientA = clientAt(serverA.url, ana.client.cookie);
	const delivery = await createDelivery(clientA, { title: "Cold sync race" });
	const createdInvite = await invite(clientA, delivery.id, "bo@example.com");

	const storeB = await openPostgresStore(databaseUrl);
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: storeB,
		log: silent,
		nodeId: "cold-gateway-b",
	});
	const objectsB = createDirectoryObjectStore({ dataDir: sharedDir });

	let pauseColdOpen = false;
	const coldEventsRead = Promise.withResolvers<void>();
	const releaseColdOpen = Promise.withResolvers<void>();
	const racingStoreB = new Proxy(storeB, {
		get(target, prop, receiver) {
			if (prop === "eventsAfter") {
				return async (id: typeof delivery.id, after: number) => {
					const rows = await target.eventsAfter(id, after);
					if (pauseColdOpen && id === delivery.id) {
						pauseColdOpen = false;
						coldEventsRead.resolve();
						await releaseColdOpen.promise;
					}
					return rows;
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});

	const roomsB = await openRooms({
		dataDir: sharedDir,
		store: racingStoreB,
		eventStream: streamB,
		log: silent,
		holderId: "cold-gateway-b",
		evictSweepMs: 0,
		reconcileStartup: false,
	});
	const coordinatorB = createDurableRunCoordinator({
		store: racingStoreB,
		rooms: roomsB,
		eventStream: streamB,
		objectStore: objectsB,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
	});
	const sessionsB = createSessions({
		store: racingStoreB,
		secure: false,
		signIns: undefined,
		eventStream: streamB,
	});
	const appB = new Hono();
	const servicesB = {
		store: racingStoreB,
		rooms: roomsB,
		sessions: sessionsB,
		coordinator: coordinatorB,
		eventStream: streamB,
		objectStore: objectsB,
		passwords: createPasswords({ concurrency: 2, queue: 8 }),
		throttle: createThrottle({ firstDelayMs: 10, maxDelayMs: 50 }),
		setupCode: undefined,
		heartbeatMs: 25_000,
		log: silent,
		closing: new AbortController().signal,
		localComputer: undefined,
		callers: callersOver(racingStoreB, false),
	};
	accountRoutes(appB, servicesB);
	sessionRoutes(appB, { ...servicesB, mode: "shared", signIns: undefined });
	deliveryRoutes(appB, { ...servicesB, dataDir: sharedDir });
	addMachineRoutes(appB, servicesB);
	machineRoutes(appB, { ...servicesB, dataDir: sharedDir });
	workspaceRoutes(appB, { ...servicesB, dataDir: sharedDir });
	const serverB = await listen(appB);

	t.after(async () => {
		releaseColdOpen.resolve();
		sessionsB.close();
		await coordinatorB.shutdown();
		await roomsB.close();
		await streamB.close();
		await objectsB.close();
		await storeB.close();
		serverB.close();
		await gatewayA.close();
		serverA.close();
	});

	await coordinatorB.ready();

	pauseColdOpen = true;
	const coldOpenPromise = roomsB.activate(delivery.id);
	await coldEventsRead.promise;

	const bo = await signUp(gatewayA.app, createdInvite.token, "Bo");
	const boClientOnB = clientAt(serverB.url, bo.client.cookie);
	const postPromise = boClientOnB.post(paths.messages(delivery.id), {
		body: "Bo speaks immediately on cold gateway B",
	});
	await sleep(25);
	releaseColdOpen.resolve();

	const [postRes] = await Promise.all([postPromise, coldOpenPromise]);
	assert.equal(postRes.status, 201);
});

test("31. multi-job pull delayed past holdMs while assembling a second job is not released as dropped by a concurrent cross-gateway heartbeat", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	let clock = Date.parse("2026-07-01T00:00:00.000Z");

	const setupNode = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const setupServer = await listen(setupNode.app);
	const ana = await setUpAdmin(setupNode.app);
	const client = clientAt(setupServer.url, ana.client.cookie);
	const delivery1 = await createDelivery(client, { title: "Room One" });
	const delivery2 = await createDelivery(client, { title: "Room Two" });
	const createdMachine = await createMachine(client, "Multi-Room Box");

	const conn = newId.machineConnection();
	const machineHeaders = {
		[contractHeader]: String(contractVersion.machine),
		authorization: `Bearer ${createdMachine.token}`,
		"content-type": "application/json",
	};
	await setupNode.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: machineHeaders,
		body: JSON.stringify({
			connectionId: conn,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	await addAgent(client, delivery1.id, "bot1", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await addAgent(client, delivery2.id, "bot2", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(client, delivery1.id, "@bot1 first job");
	await say(client, delivery2.id, "@bot2 second job");
	await setupNode.close();
	setupServer.close();

	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "pull-node-a",
	});
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: storeB,
		log: silent,
		nodeId: "hb-node-b",
	});
	const objectsA = createDirectoryObjectStore({ dataDir: sharedDir });
	const objectsB = createDirectoryObjectStore({ dataDir: sharedDir });
	const roomsA = await openRooms({
		dataDir: sharedDir,
		store: storeA,
		eventStream: streamA,
		log: silent,
		holderId: "pull-node-a",
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clock,
	});
	const roomsB = await openRooms({
		dataDir: sharedDir,
		store: storeB,
		eventStream: streamB,
		log: silent,
		holderId: "hb-node-b",
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clock,
	});
	const coordinatorA = createDurableRunCoordinator({
		store: storeA,
		rooms: roomsA,
		eventStream: streamA,
		objectStore: objectsA,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		now: () => clock,
	});
	const coordinatorB = createDurableRunCoordinator({
		store: storeB,
		rooms: roomsB,
		eventStream: streamB,
		objectStore: objectsB,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		now: () => clock,
	});

	t.after(async () => {
		await coordinatorA.shutdown();
		await coordinatorB.shutdown();
		await roomsA.close();
		await roomsB.close();
		await streamA.close();
		await streamB.close();
		await objectsA.close();
		await objectsB.close();
		await storeA.close();
		await storeB.close();
	});

	await coordinatorA.ready();
	await coordinatorB.ready();
	await coordinatorA.drainOutboxOnce();
	await storeA.heartbeatMachine({
		id: createdMachine.machine.id,
		connectionId: conn,
		register: true,
		contractVersion: String(contractVersion.machine),
		programs: readyReport(),
		at: new Date(clock).toISOString(),
	});

	const blockingLease = await storeB.acquireRoomLease(
		delivery2.id,
		"contending-holder",
		new Date(clock).toISOString(),
		new Date(clock + 60_000).toISOString(),
	);
	assert.ok(blockingLease);

	const pullPromise = coordinatorA.pullMachineJobs(
		createdMachine.machine.id,
		createdMachine.machine.name,
		{ connectionId: conn, freeSlots: 2, waitMs: 0 },
	);

	await eventually(async () => {
		const runs = await storeB.durableRunsOfMachine(createdMachine.machine.id);
		return runs.some((run) => run.startedAt !== null);
	}, "first job finished room start preparation while second job waits on room lease");

	clock += 8_000;
	const hbRes = await coordinatorB.heartbeatMachine(createdMachine.machine.id, {
		connectionId: conn,
		register: false,
		runs: [],
	});
	assert.equal(hbRes?.replaced, false);

	await storeB.releaseRoomLease(
		delivery2.id,
		"contending-holder",
		blockingLease.epoch,
	);

	const pulled = await pullPromise;
	assert.ok(pulled);
	assert.equal(pulled.jobs.length, 2);

	const secondPull = await coordinatorA.pullMachineJobs(
		createdMachine.machine.id,
		createdMachine.machine.name,
		{ connectionId: conn, freeSlots: 2, waitMs: 0 },
	);
	assert.ok(secondPull);
	assert.deepEqual(secondPull.jobs, []);
});

test("32. concurrent cross-gateway image deletion and postMessage never commit a message pointing to deleted object bytes", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const s3Config = {
		endpoint: s3.endpoint,
		publicEndpoint: s3.endpoint,
		bucket: s3.bucket,
		region: s3.region,
		accessKeyId: s3.accessKeyId,
		secretAccessKey: s3.secretAccessKey,
	};

	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
			s3: s3Config,
		},
	});
	const serverB = await listen(gatewayB.app);
	t.after(async () => {
		await gatewayB.close();
		serverB.close();
		await s3.close();
	});

	const ana = await setUpAdmin(gatewayB.app);
	const clientB = clientAt(serverB.url, ana.client.cookie);
	const delivery = await createDelivery(clientB, {
		title: "Image delete race",
	});

	const uploadRes = await clientB.post(paths.createImageUpload(delivery.id), {
		name: "race.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	assert.equal(uploadRes.status, 201);
	const created = CreatedImageUpload.parse(await json(uploadRes));
	assert.ok(created.upload);
	const putRes = await fetch(created.upload.url, {
		method: "PUT",
		headers: created.upload.headers,
		body: tinyPng,
	});
	assert.equal(putRes.status, 200);
	const completeRes = await clientB.post(
		paths.completeImageUpload(delivery.id, created.image.id),
	);
	assert.equal(completeRes.status, 200);

	const storeA = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "image-post-a",
	});
	const objectsA = await createS3ObjectStore(s3Config);

	let deleteAfterReadClaim = false;
	let deleteResponseStatus = 0;
	const racingStoreA = new Proxy(storeA, {
		get(target, prop, receiver) {
			if (prop === "imageClaim") {
				return async (
					delId: typeof delivery.id,
					imgId: typeof created.image.id,
				) => {
					const row = await target.imageClaim(delId, imgId);
					if (deleteAfterReadClaim && imgId === created.image.id) {
						deleteAfterReadClaim = false;
						const delRes = await clientB.delete(
							paths.deleteImage(delivery.id, created.image.id),
						);
						deleteResponseStatus = delRes.status;
					}
					return row;
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});

	const roomsA = await openRooms({
		dataDir: sharedDir,
		store: racingStoreA,
		eventStream: streamA,
		log: silent,
		holderId: "image-post-a",
		evictSweepMs: 0,
		reconcileStartup: false,
	});
	const coordinatorA = createDurableRunCoordinator({
		store: racingStoreA,
		rooms: roomsA,
		eventStream: streamA,
		objectStore: objectsA,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
	});
	const sessionsA = createSessions({
		store: racingStoreA,
		secure: false,
		signIns: undefined,
		eventStream: streamA,
	});
	const appA = new Hono();
	const servicesA = {
		store: racingStoreA,
		rooms: roomsA,
		sessions: sessionsA,
		coordinator: coordinatorA,
		eventStream: streamA,
		objectStore: objectsA,
		passwords: createPasswords({ concurrency: 2, queue: 8 }),
		throttle: createThrottle({ firstDelayMs: 10, maxDelayMs: 50 }),
		setupCode: undefined,
		heartbeatMs: 25_000,
		log: silent,
		closing: new AbortController().signal,
		localComputer: undefined,
		callers: callersOver(racingStoreA, false),
	};
	accountRoutes(appA, servicesA);
	sessionRoutes(appA, { ...servicesA, mode: "shared", signIns: undefined });
	deliveryRoutes(appA, { ...servicesA, dataDir: sharedDir });
	addMachineRoutes(appA, servicesA);
	machineRoutes(appA, { ...servicesA, dataDir: sharedDir });
	workspaceRoutes(appA, { ...servicesA, dataDir: sharedDir });
	const serverA = await listen(appA);
	const clientA = clientAt(serverA.url, ana.client.cookie);

	t.after(async () => {
		sessionsA.close();
		await coordinatorA.shutdown();
		await roomsA.close();
		await streamA.close();
		await objectsA.close();
		await storeA.close();
		serverA.close();
	});

	await coordinatorA.ready();

	deleteAfterReadClaim = true;
	const postRes = await clientA.post(paths.messages(delivery.id), {
		body: "Look at this attachment",
		images: [created.image.id],
	});

	if (postRes.status === 201) {
		assert.equal(deleteResponseStatus, 409);
		const readImg = await fetch(
			new URL(paths.image(delivery.id, created.image.id), serverB.url),
			{
				headers: { cookie: ana.client.cookie },
				redirect: "follow",
			},
		);
		assert.equal(readImg.status, 200);
		assert.deepEqual(Buffer.from(await readImg.arrayBuffer()), tinyPng);
	} else {
		assert.equal(postRes.status, 404);
		assert.equal(deleteResponseStatus, 204);
	}
});

test("33. pullMachineJobs renews earlier claimed job leases throughout batch preparation so a concurrent sweeper never strands them", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	let clock = Date.parse("2026-08-01T00:00:00.000Z");

	const setupNode = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const setupServer = await listen(setupNode.app);
	const ana = await setUpAdmin(setupNode.app);
	const client = clientAt(setupServer.url, ana.client.cookie);
	const delivery1 = await createDelivery(client, { title: "Prep Lease 1" });
	const delivery2 = await createDelivery(client, { title: "Prep Lease 2" });
	const createdMachine = await createMachine(client, "Slow Prep Box");

	const conn = newId.machineConnection();
	const machineHeaders = {
		[contractHeader]: String(contractVersion.machine),
		authorization: `Bearer ${createdMachine.token}`,
		"content-type": "application/json",
	};
	await setupNode.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: machineHeaders,
		body: JSON.stringify({
			connectionId: conn,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	await addAgent(client, delivery1.id, "bot1", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await addAgent(client, delivery2.id, "bot2", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(client, delivery1.id, "@bot1 first slow-prep job");
	await say(client, delivery2.id, "@bot2 second slow-prep job");
	await setupNode.close();
	setupServer.close();

	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "prep-renew-a",
	});
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: storeB,
		log: silent,
		nodeId: "prep-sweeper-b",
	});
	const objectsA = createDirectoryObjectStore({ dataDir: sharedDir });
	const objectsB = createDirectoryObjectStore({ dataDir: sharedDir });
	const roomsA = await openRooms({
		dataDir: sharedDir,
		store: storeA,
		eventStream: streamA,
		log: silent,
		holderId: "prep-renew-a",
		graceMs: 4_000,
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clock,
	});
	const roomsB = await openRooms({
		dataDir: sharedDir,
		store: storeB,
		eventStream: streamB,
		log: silent,
		holderId: "prep-sweeper-b",
		graceMs: 4_000,
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clock,
	});
	const coordinatorA = createDurableRunCoordinator({
		store: storeA,
		rooms: roomsA,
		eventStream: streamA,
		objectStore: objectsA,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs: 4_000,
		now: () => clock,
	});
	const coordinatorB = createDurableRunCoordinator({
		store: storeB,
		rooms: roomsB,
		eventStream: streamB,
		objectStore: objectsB,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs: 4_000,
		now: () => clock,
	});

	t.after(async () => {
		await coordinatorA.shutdown();
		await coordinatorB.shutdown();
		await roomsA.close();
		await roomsB.close();
		await streamA.close();
		await streamB.close();
		await objectsA.close();
		await objectsB.close();
		await storeA.close();
		await storeB.close();
	});

	await coordinatorA.ready();
	await coordinatorB.ready();
	await coordinatorA.drainOutboxOnce();
	await storeA.heartbeatMachine({
		id: createdMachine.machine.id,
		connectionId: conn,
		register: true,
		contractVersion: String(contractVersion.machine),
		programs: readyReport(),
		at: new Date(clock).toISOString(),
	});

	const blockingLease = await storeB.acquireRoomLease(
		delivery2.id,
		"contending-holder",
		new Date(clock).toISOString(),
		new Date(clock + 60_000).toISOString(),
	);
	assert.ok(blockingLease);

	const pullPromise = coordinatorA.pullMachineJobs(
		createdMachine.machine.id,
		createdMachine.machine.name,
		{ connectionId: conn, freeSlots: 2, waitMs: 0 },
	);

	await eventually(async () => {
		const runs = await storeB.durableRunsOfMachine(createdMachine.machine.id);
		return runs.some((run) => run.startedAt !== null);
	}, "first job claimed and prepared while second job waits on room lease");

	for (let step = 0; step < 3; step += 1) {
		await sleep(650);
		clock += 750;
	}
	await sleep(650);
	// The first call may join a sweep that read the clock before the last advance.
	await coordinatorB.reconcileOnce();
	await coordinatorB.reconcileOnce();

	await storeB.releaseRoomLease(
		delivery2.id,
		"contending-holder",
		blockingLease.epoch,
	);

	const pulled = await pullPromise;
	assert.ok(pulled);
	assert.equal(pulled.jobs.length, 2);
	const allRuns = await storeB.durableRunsOfMachine(createdMachine.machine.id);
	assert.equal(allRuns.length, 2);
	for (const r of allRuns) {
		assert.equal(r.status, "leased");
		assert.notEqual(r.dispatchedAt, null);
	}
});

test("34. appendRoomEvents locks room_leases through commit so a stalled gateway cannot collide on sequence numbers with a new epoch holder", async (t) => {
	const databaseUrl = await createTestDatabase();

	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	t.after(async () => {
		await storeA.close();
		await storeB.close();
	});

	const owner = {
		user: {
			id: newId.user(),
			email: Email.parse("lease-lock@example.com"),
			displayName: "Lease Lock",
			isAdmin: true,
		} satisfies User,
		passwordHash: "hash",
	};
	await storeA.insertUser(owner, "2026-09-01T00:00:00.000Z");
	const deliveryId = newId.delivery();
	const memberId = newId.member();
	await storeA.insertDelivery({
		id: deliveryId,
		title: "Atomic lease append",
		brief: "",
		ownerId: memberId,
		createdAt: "2026-09-01T00:00:00.000Z",
		orgId: defaultOrgId,
	});

	const t0 = Date.parse("2026-09-01T00:00:00.000Z");
	const lease1 = await storeA.acquireRoomLease(
		deliveryId,
		"gateway-a",
		new Date(t0).toISOString(),
		new Date(t0 + 1_000).toISOString(),
	);
	assert.ok(lease1);
	assert.equal(lease1.epoch, 1);

	let acquiredNewLease = false;
	let newLeasePromise: Promise<unknown> | undefined;
	await storeA.transaction(deliveryId, async () => {
		const appendPromise = storeA.appendRoomEvents({
			deliveryId,
			holderId: "gateway-a",
			epoch: lease1.epoch,
			events: [
				{
					deliveryId,
					seq: 1,
					at: new Date(t0 + 500).toISOString(),
					kind: "message.posted",
					message: {
						id: newId.message(),
						authorId: memberId,
						body: "committed under epoch 1",
						mentions: [],
					},
				},
			],
		});
		await appendPromise;

		newLeasePromise = storeB
			.acquireRoomLease(
				deliveryId,
				"gateway-b",
				new Date(t0 + 5_000).toISOString(),
				new Date(t0 + 10_000).toISOString(),
			)
			.then((res) => {
				acquiredNewLease = true;
				return res;
			});

		await sleep(80);
		assert.equal(acquiredNewLease, false);
	});

	const lease2 = (await newLeasePromise) as { epoch: number } | undefined;
	assert.ok(lease2);
	assert.equal(lease2.epoch, 2);
	const tailOnB = await storeB.eventsAfter(deliveryId, 0);
	assert.equal(tailOnB.length, 1);
	assert.equal(tailOnB[0]?.seq, 1);

	await assert.rejects(
		() =>
			storeA.appendRoomEvents({
				deliveryId,
				holderId: "gateway-a",
				epoch: 1,
				events: [
					{
						deliveryId,
						seq: 2,
						at: new Date(t0 + 6_000).toISOString(),
						kind: "message.posted",
						message: {
							id: newId.message(),
							authorId: memberId,
							body: "stale epoch write",
							mentions: [],
						},
					},
				],
			}),
		StaleRoomLeaseError,
	);
});

test("35. transient S3 HTTP 503 during completeImageUpload inspection preserves uploaded bytes and claim for clean retry", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
			s3: {
				endpoint: s3.endpoint,
				publicEndpoint: s3.endpoint,
				bucket: s3.bucket,
				region: s3.region,
				accessKeyId: s3.accessKeyId,
				secretAccessKey: s3.secretAccessKey,
			},
		},
	});
	const server = await listen(gateway.app);
	t.after(async () => {
		await gateway.close();
		server.close();
		await s3.close();
	});

	const ana = await setUpAdmin(gateway.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Transient S3 503" });

	const uploadRes = await client.post(paths.createImageUpload(delivery.id), {
		name: "retryable.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	assert.equal(uploadRes.status, 201);
	const created = CreatedImageUpload.parse(await json(uploadRes));
	assert.ok(created.upload);
	const putRes = await fetch(created.upload.url, {
		method: "PUT",
		headers: created.upload.headers,
		body: tinyPng,
	});
	assert.equal(putRes.status, 200);

	s3.failNextGetWithStatus(503);
	const transientRes = await client.post(
		paths.completeImageUpload(delivery.id, created.image.id),
	);
	assert.equal(transientRes.status, 500);

	const retryRes = await client.post(
		paths.completeImageUpload(delivery.id, created.image.id),
	);
	assert.equal(retryRes.status, 200);

	const postRes = await client.post(paths.messages(delivery.id), {
		body: "Completed on retry without re-uploading",
		images: [created.image.id],
	});
	assert.equal(postRes.status, 201);
});

test("36. finishMachineRun atomically honors a cancellation committed while waiting for the room lease", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const serverA = await listen(gatewayA.app);

	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const serverB = await listen(gatewayB.app);

	t.after(async () => {
		await gatewayA.close();
		await gatewayB.close();
		serverA.close();
		serverB.close();
	});

	const ana = await setUpAdmin(gatewayA.app);
	const clientA = clientAt(serverA.url, ana.client.cookie);
	const clientB = clientAt(serverB.url, ana.client.cookie);
	const delivery = await createDelivery(clientA, {
		title: "Cancel vs result race",
	});
	const createdMachine = await createMachine(clientA, "Result-Race-Box");
	const connectionId = newId.machineConnection();
	const authHeaders = {
		authorization: `Bearer ${createdMachine.token}`,
		[contractHeader]: String(contractVersion.machine),
		"content-type": "application/json",
	};

	const regRes = await fetch(new URL(machinePaths.heartbeat, serverA.url), {
		method: "POST",
		headers: authHeaders,
		body: JSON.stringify({
			connectionId,
			register: true,
			contractVersion: String(contractVersion.machine),
			programs: readyReport(),
			runs: [],
		}),
	});
	assert.equal(regRes.status, 200);

	await addAgent(clientA, delivery.id, "claude", {
		kind: "machine",
		machineId: createdMachine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(clientA, delivery.id, "@claude patch-if-not-cancelled");

	const pullRes = await fetch(new URL(machinePaths.pull, serverA.url), {
		method: "POST",
		headers: authHeaders,
		body: JSON.stringify({
			connectionId,
			freeSlots: 1,
			waitMs: 1_000,
		}),
	});
	assert.equal(pullRes.status, 200);
	const pulled = (await pullRes.json()) as {
		jobs: Array<{ runId: string; epoch?: number }>;
	};
	assert.equal(pulled.jobs.length, 1);
	const job = pulled.jobs[0];
	assert.ok(job);
	const runId = RunId.parse(job.runId);

	const directStore = await openPostgresStore(databaseUrl);
	t.after(async () => {
		await directStore.close();
	});

	const holdNow = Date.now();
	const heldLease = await directStore.acquireRoomLease(
		delivery.id,
		"external_lease_holder",
		new Date(holdNow).toISOString(),
		new Date(holdNow + 5_000).toISOString(),
	);
	assert.ok(heldLease);

	const replyWithPatch = [
		"Should not be accepted",
		"",
		"```pupa-context",
		JSON.stringify({
			patches: [
				{
					op: "set",
					field: "goal",
					value: "hijacked-by-cancelled-run",
				},
			],
		}),
		"```",
	].join("\n");

	const resultPromise = fetch(
		new URL(machinePaths.result(runId), serverA.url),
		{
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				kind: "replied",
				epoch: job.epoch,
				reply: replyWithPatch,
			}),
		},
	);

	await sleep(80);

	const cancelRes = await clientB.post(paths.cancelRun(delivery.id, runId), {});
	assert.equal(cancelRes.status, 202);

	await directStore.releaseRoomLease(
		delivery.id,
		"external_lease_holder",
		heldLease.epoch,
	);

	const resultRes = await resultPromise;
	assert.equal(resultRes.status, 404);

	const events = await readEvents(clientA, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, runId)?.kind, "cancelled");
	assert.equal(
		events.some(
			(e) =>
				e.kind === "message.posted" &&
				e.message.body.includes("Should not be accepted"),
		),
		false,
	);
	assert.equal(
		events.some(
			(e) =>
				e.kind === "context.patched" &&
				e.patches.some(
					(p) =>
						p.op === "set" &&
						p.field === "goal" &&
						p.value === "hijacked-by-cancelled-run",
				),
		),
		false,
	);
});

test("37. reconnecting machine after graceDeadline expiry before sweep settles omitted started run as machine-disconnected instead of rerunning", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	let clock = Date.parse("2026-12-02T16:00:00.000Z");

	const store = await openPostgresStore(databaseUrl);
	const stream = await createPostgresEventStream({
		databaseUrl,
		store,
		log: silent,
		nodeId: "node_grace_race",
	});
	const objectStore = createDirectoryObjectStore({ dataDir: sharedDir });
	const rooms = await openRooms({
		dataDir: sharedDir,
		store,
		log: silent,
		eventStream: stream,
		holderId: "node_grace_race",
		reconcileStartup: false,
		now: () => clock,
	});
	const coordinator = createDurableRunCoordinator({
		store,
		rooms,
		eventStream: stream,
		objectStore,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs: 2_200,
		now: () => clock,
	});
	await coordinator.ready();

	t.after(async () => {
		await coordinator.shutdown();
		await rooms.close();
		await objectStore.close();
		await stream.close();
		await store.close();
	});

	const user: User = {
		id: newId.user(),
		email: Email.parse("grace@example.com"),
		displayName: "Grace",
		isAdmin: true,
	};
	await store.insertUser(
		{ user, passwordHash: "unused" },
		new Date(clock).toISOString(),
	);
	const machineId = newId.machine();
	await store.insertMachine(
		{
			id: machineId,
			ownerId: user.id,
			name: "Grace-Laptop",
			createdAt: new Date(clock).toISOString(),
		},
		"hash_grace_laptop",
	);

	const conn1 = newId.machineConnection();
	await coordinator.heartbeatMachine(machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: String(contractVersion.machine),
		programs: readyReport(),
		runs: [],
	});

	const created = await rooms.create(
		user,
		{
			title: "Grace expiry race",
			brief: "",
		},
		{ id: defaultOrgId },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const deliveryId = created.delivery.id;

	const agentId = newId.member();
	const msgId = newId.message();
	const runId = newId.run();
	await rooms.withRoom(deliveryId, async (room) => {
		const owner = room.state().members.find((m) => m.kind === "human");
		assert.ok(owner);
		await room.append([
			{
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse("claude"),
					displayName: "Claude",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: {
							kind: "machine",
							machineId,
							machineName: "Grace-Laptop",
						},
					},
				},
			},
			{
				kind: "message.posted",
				message: {
					id: msgId,
					authorId: owner.id,
					body: "@claude check grace",
					mentions: [agentId],
				},
			},
			{
				kind: "run.queued",
				run: { id: runId, agentId, triggerMessageId: msgId },
			},
		]);
	});

	const firstPull = await coordinator.pullMachineJobs(
		machineId,
		"Grace-Laptop",
		{
			connectionId: conn1,
			freeSlots: 1,
			waitMs: 0,
		},
	);
	assert.equal(firstPull?.jobs.length, 1);

	const dropAbort = new AbortController();
	const pullWait = coordinator.pullMachineJobs(
		machineId,
		"Grace-Laptop",
		{
			connectionId: conn1,
			freeSlots: 1,
			waitMs: 2_000,
		},
		{ signal: dropAbort.signal },
	);
	await sleep(30);
	dropAbort.abort();
	await pullWait;

	const waitingRun = await store.durableRun(runId);
	assert.equal(waitingRun?.status, "waiting");
	assert.ok(waitingRun?.graceDeadline !== null);

	clock += 2_400;

	const conn2 = newId.machineConnection();
	await coordinator.heartbeatMachine(machineId, {
		connectionId: conn2,
		register: true,
		contractVersion: String(contractVersion.machine),
		programs: readyReport(),
		runs: [],
	});

	const secondPull = await coordinator.pullMachineJobs(
		machineId,
		"Grace-Laptop",
		{
			connectionId: conn2,
			freeSlots: 1,
			waitMs: 0,
		},
	);
	assert.equal(secondPull?.jobs.length, 0);

	const finalRun = await store.durableRun(runId);
	assert.equal(finalRun?.status, "finished");

	const events = await store.eventsAfter(deliveryId, 0);
	assert.deepEqual(outcomeOf(events, runId), {
		kind: "failed",
		failure: {
			reason: "machine-disconnected",
			machineName: "Grace-Laptop",
		},
	});
});

test("38. enabling S3 on an existing deployment preserves legacy dataDir image downloads for machine and server runs", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	const machineWorkspace = tempDir();

	const legacyGateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const legacyServer = await listen(legacyGateway.app);
	const ana = await setUpAdmin(legacyGateway.app);
	const legacyClient = clientAt(legacyServer.url, ana.client.cookie);
	const delivery = await createDelivery(legacyClient, {
		title: "Legacy image S3 upgrade",
	});
	const createdMachine = await createMachine(legacyClient, "S3-Upgrade-Laptop");

	const legacyImage = MessageImage.parse({
		id: newId.image(),
		name: "legacy.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	writeImage(sharedDir, delivery.id, legacyImage, tinyPng);

	const machineAgentId = newId.member();
	const serverAgentId = newId.member();
	const msgId = newId.message();
	const failedMachineRunId = newId.run();
	await legacyGateway.rooms.withRoom(delivery.id, async (room) => {
		const owner = room.state().members.find((m) => m.kind === "human");
		assert.ok(owner);
		await room.append([
			{
				kind: "member.joined",
				member: {
					id: machineAgentId,
					kind: "agent",
					handle: Handle.parse("claude-box"),
					displayName: "Claude Box",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: {
							kind: "machine",
							machineId: createdMachine.machine.id,
							machineName: "S3-Upgrade-Laptop",
						},
					},
				},
			},
			{
				kind: "member.joined",
				member: {
					id: serverAgentId,
					kind: "agent",
					handle: Handle.parse("claude-srv"),
					displayName: "Claude Server",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: { kind: "server" },
					},
				},
			},
			{
				kind: "message.posted",
				message: {
					id: msgId,
					authorId: owner.id,
					body: "@claude-box @claude-srv inspect legacy image",
					mentions: [machineAgentId, serverAgentId],
					images: [legacyImage],
				},
			},
			{
				kind: "run.queued",
				run: {
					id: failedMachineRunId,
					agentId: machineAgentId,
					triggerMessageId: msgId,
				},
			},
			{
				kind: "run.finished",
				runId: failedMachineRunId,
				outcome: {
					kind: "failed",
					failure: {
						reason: "machine-offline",
						machineName: "S3-Upgrade-Laptop",
					},
				},
			},
		]);
	});

	legacyServer.close();
	await legacyGateway.close();

	let serverSeenBytes: Buffer | undefined;
	const s3Gateway = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async (req) => {
			const img = req.images?.[0];
			if (img !== undefined) {
				serverSeenBytes = readFileSync(img.path);
			}
			return { reply: "server read legacy image" };
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "all",
			s3: {
				endpoint: s3.endpoint,
				publicEndpoint: s3.endpoint,
				bucket: s3.bucket,
				region: s3.region,
				accessKeyId: s3.accessKeyId,
				secretAccessKey: s3.secretAccessKey,
			},
		},
	});
	const s3Server = await listen(s3Gateway.app);
	const stopMachine = new AbortController();
	let machineSeenBytes: Buffer | undefined;
	const machineLoop = runMachine({
		serverUrl: s3Server.url,
		token: createdMachine.token,
		workspacesRoot: machineWorkspace,
		childrenDir: machineWorkspace,
		runners: {
			"claude-code": async (req) => {
				const img = req.images?.[0];
				if (img !== undefined) {
					machineSeenBytes = readFileSync(img.path);
				}
				return { reply: "machine read legacy image" };
			},
		},
		probe: async () => readyReport(),
		log: quietLog,
		signal: stopMachine.signal,
		retryDelaysMs: [10, 10],
	});

	t.after(async () => {
		stopMachine.abort();
		await machineLoop.catch(() => undefined);
		s3Server.close();
		await s3Gateway.close();
		await s3.close();
	});

	const s3Client = clientAt(s3Server.url, ana.client.cookie);
	await eventually(async () => {
		const res = await s3Client.get(paths.machines);
		const parsed = MachineList.parse(await json(res));
		const m = parsed.machines.find(
			(item) => item.id === createdMachine.machine.id,
		);
		return m?.online === true && m.programs["claude-code"].state === "ready";
	}, "machine online on S3 gateway");

	const retryMachineRes = await s3Client.post(
		paths.retryRun(delivery.id, failedMachineRunId),
		{},
	);
	assert.equal(retryMachineRes.status, 202);

	const serverRunId = newId.run();
	await s3Gateway.rooms.withRoom(delivery.id, (room) =>
		room.append([
			{
				kind: "run.queued",
				run: {
					id: serverRunId,
					agentId: serverAgentId,
					triggerMessageId: msgId,
				},
			},
		]),
	);

	const events = await readEvents(s3Client, delivery.id, finishedRuns(3));
	const allRunIds = queuedRunIds(events);
	assert.equal(allRunIds.length, 3);
	assert.equal(outcomeOf(events, allRunIds[1])?.kind, "succeeded");
	assert.equal(outcomeOf(events, serverRunId)?.kind, "succeeded");
	assert.deepEqual(machineSeenBytes, tinyPng);
	assert.deepEqual(serverSeenBytes, tinyPng);
});

test("39. cross-gateway stale heartbeat paused after heartbeatMachine CAS cannot overwrite replacement connection waiting reranPending state", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const rawStoreA = await openPostgresStore(databaseUrl);
	let pauseAliveRenew = false;
	let notifyPaused = () => {};
	const pausedAtRenew = new Promise<void>((resolve) => {
		notifyPaused = resolve;
	});
	let releasePaused = () => {};
	const resumeGate = new Promise<void>((resolve) => {
		releasePaused = resolve;
	});

	const storeA = new Proxy(rawStoreA, {
		get(target, prop, receiver) {
			if (prop === "renewDurableRunLease") {
				return async (
					input: Parameters<typeof target.renewDurableRunLease>[0],
				) => {
					if (pauseAliveRenew && input.status === "leased") {
						pauseAliveRenew = false;
						notifyPaused();
						await resumeGate;
					}
					return target.renewDurableRunLease(input);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "node_stale_hb_a",
	});
	const objA = createDirectoryObjectStore({ dataDir: sharedDir });
	const roomsA = await openRooms({
		dataDir: sharedDir,
		store: storeA,
		log: silent,
		eventStream: streamA,
		holderId: "node_stale_hb_a",
		reconcileStartup: false,
	});
	const coordinatorA = createDurableRunCoordinator({
		store: storeA,
		rooms: roomsA,
		eventStream: streamA,
		objectStore: objA,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs: 10_000,
	});
	await coordinatorA.ready();

	const storeB = await openPostgresStore(databaseUrl);
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: storeB,
		log: silent,
		nodeId: "node_stale_hb_b",
	});
	const objB = createDirectoryObjectStore({ dataDir: sharedDir });
	const roomsB = await openRooms({
		dataDir: sharedDir,
		store: storeB,
		log: silent,
		eventStream: streamB,
		holderId: "node_stale_hb_b",
		reconcileStartup: false,
	});
	const coordinatorB = createDurableRunCoordinator({
		store: storeB,
		rooms: roomsB,
		eventStream: streamB,
		objectStore: objB,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silent,
		role: "control",
		graceMs: 10_000,
	});
	await coordinatorB.ready();

	t.after(async () => {
		releasePaused();
		await coordinatorA.shutdown();
		await coordinatorB.shutdown();
		await roomsA.close();
		await roomsB.close();
		await objA.close();
		await objB.close();
		await streamA.close();
		await streamB.close();
		await rawStoreA.close();
		await storeB.close();
	});

	const user: User = {
		id: newId.user(),
		email: Email.parse("fencedhb@example.com"),
		displayName: "Fenced HB",
		isAdmin: true,
	};
	await rawStoreA.insertUser(
		{ user, passwordHash: "unused" },
		new Date().toISOString(),
	);
	const machineId = newId.machine();
	await rawStoreA.insertMachine(
		{
			id: machineId,
			ownerId: user.id,
			name: "Fenced-HB-Box",
			createdAt: new Date().toISOString(),
		},
		"hash_fenced_hb",
	);

	const conn1 = newId.machineConnection();
	await coordinatorA.heartbeatMachine(machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: String(contractVersion.machine),
		programs: readyReport(),
		runs: [],
	});

	const created = await roomsA.create(
		user,
		{
			title: "Stale heartbeat renewal race",
			brief: "",
		},
		{ id: defaultOrgId },
	);
	assert.equal(created.ok, true);
	if (!created.ok) return;
	const deliveryId = created.delivery.id;

	const agentId = newId.member();
	const msgId = newId.message();
	const runId = newId.run();
	await roomsA.withRoom(deliveryId, async (room) => {
		const owner = room.state().members.find((m) => m.kind === "human");
		assert.ok(owner);
		await room.append([
			{
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse("claude"),
					displayName: "Claude",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: {
							kind: "machine",
							machineId,
							machineName: "Fenced-HB-Box",
						},
					},
				},
			},
			{
				kind: "message.posted",
				message: {
					id: msgId,
					authorId: owner.id,
					body: "@claude fence renewal",
					mentions: [agentId],
				},
			},
			{
				kind: "run.queued",
				run: { id: runId, agentId, triggerMessageId: msgId },
			},
		]);
	});

	const pulled1 = await coordinatorA.pullMachineJobs(
		machineId,
		"Fenced-HB-Box",
		{
			connectionId: conn1,
			freeSlots: 1,
			waitMs: 0,
		},
	);
	assert.equal(pulled1?.jobs.length, 1);
	const epoch1 = pulled1?.jobs[0]?.epoch ?? 1;

	pauseAliveRenew = true;
	const staleHbPromise = coordinatorA.heartbeatMachine(machineId, {
		connectionId: conn1,
		register: false,
		runs: [{ runId, epoch: epoch1, phase: "alive" }],
	});
	await pausedAtRenew;

	const conn2 = newId.machineConnection();
	const reg2 = await coordinatorB.heartbeatMachine(machineId, {
		connectionId: conn2,
		register: true,
		contractVersion: String(contractVersion.machine),
		programs: readyReport(),
		runs: [],
	});
	assert.equal(reg2?.replaced, false);

	const afterReg2 = await storeB.durableRun(runId);
	assert.equal(afterReg2?.status, "waiting");
	assert.equal(afterReg2?.reranPending, true);

	releasePaused();
	const staleHbRes = await staleHbPromise;
	assert.equal(staleHbRes?.replaced, true);

	const afterStaleHb = await storeB.durableRun(runId);
	assert.equal(afterStaleHb?.status, "waiting");
	assert.equal(afterStaleHb?.reranPending, true);
	assert.equal(afterStaleHb?.leaseHolder, conn2);

	const pulled2 = await coordinatorB.pullMachineJobs(
		machineId,
		"Fenced-HB-Box",
		{
			connectionId: conn2,
			freeSlots: 1,
			waitMs: 0,
		},
	);
	assert.equal(pulled2?.jobs.length, 1);
	assert.equal(pulled2?.jobs[0]?.runId, runId);
});

test("40. legacy SSE client reconnecting after abrupt gateway failure recovers and reruns omitted run still leased to old connection", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		limits: { disconnectGraceMs: 4_000, heartbeatMs: 25_000 },
		contract: {
			machine: { current: version(contractVersion.machine), oldestMajor: 1 },
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		limits: { disconnectGraceMs: 4_000, heartbeatMs: 25_000 },
		contract: {
			machine: { current: version(contractVersion.machine), oldestMajor: 1 },
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const directStore = await openPostgresStore(databaseUrl);

	t.after(async () => {
		await gatewayA.close();
		await gatewayB.close();
		await directStore.close();
	});

	const ana = await setUpAdmin(gatewayA.app);
	const delivery = await createDelivery(ana.client, {
		title: "Legacy SSE abrupt crash recovery",
	});
	const machine = await createMachine(ana.client, "Legacy-Crash-Box");
	const legacyHeaders = {
		[contractHeader]: "1.9.0",
		authorization: `Bearer ${machine.token}`,
	};

	const openLegacyStreamOn = async (app: Hono) => {
		const res = await app.request(machinePaths.jobs, {
			headers: legacyHeaders,
		});
		assert.equal(res.status, 200);
		const connectionId = res.headers.get(machineConnectionHeader);
		assert.ok(connectionId);
		assert.ok(res.body);
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		const receivedRunIds: string[] = [];
		let buffer = "";
		const pump = (async () => {
			try {
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) break;
					buffer += decoder.decode(chunk.value, { stream: true });
					const lines = buffer.split("\n");
					buffer = lines.pop() ?? "";
					for (const line of lines) {
						if (!line.startsWith("data: ")) continue;
						const parsed = JSON.parse(line.slice(6)) as {
							kind?: string;
							job?: { runId: string };
						};
						if (parsed.kind === "job" && parsed.job !== undefined) {
							receivedRunIds.push(parsed.job.runId);
						}
					}
				}
			} catch {}
		})();
		const close = async () => {
			await reader.cancel().catch(() => {});
			await pump;
		};
		t.after(close);
		return { connectionId, receivedRunIds, close };
	};

	const sse1 = await openLegacyStreamOn(gatewayA.app);
	await eventually(async () => {
		const prog1 = await gatewayA.app.request(machinePaths.programs, {
			method: "POST",
			headers: { ...legacyHeaders, "content-type": "application/json" },
			body: JSON.stringify({
				connectionId: sse1.connectionId,
				programs: readyReport(),
			}),
		});
		return prog1.status === 204;
	}, "sse1 reports programs");

	await addAgent(ana.client, delivery.id, "oldbot", {
		kind: "machine",
		machineId: machine.machine.id,
		acceptsRoomCommands: true,
	});
	await say(ana.client, delivery.id, "@oldbot survive abrupt crash");

	await eventually(
		() => sse1.receivedRunIds.length === 1,
		"sse1 received initial job",
	);
	const runId = RunId.parse(sse1.receivedRunIds[0]);
	const leasedBefore = await directStore.durableRun(runId);
	assert.equal(leasedBefore?.status, "leased");
	assert.equal(leasedBefore?.leaseHolder, sse1.connectionId);

	const sse2 = await openLegacyStreamOn(gatewayB.app);
	await eventually(async () => {
		const prog2 = await gatewayB.app.request(machinePaths.programs, {
			method: "POST",
			headers: { ...legacyHeaders, "content-type": "application/json" },
			body: JSON.stringify({
				connectionId: sse2.connectionId,
				programs: readyReport(),
			}),
		});
		return prog2.status === 204;
	}, "sse2 reports programs");

	await eventually(
		() => sse2.receivedRunIds.includes(runId),
		"sse2 received recovered job without waiting for 75s legacy lease expiry",
	);

	const resFinish = await gatewayB.app.request(machinePaths.result(runId), {
		method: "POST",
		headers: { ...legacyHeaders, "content-type": "application/json" },
		body: JSON.stringify({
			kind: "replied",
			reply: "recovered cleanly on sse2",
		}),
	});
	assert.equal(resFinish.status, 204);

	const events = await directStore.eventsAfter(delivery.id, 0);
	assert.equal(outcomeOf(events, runId)?.kind, "succeeded");
});
