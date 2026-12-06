import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	connect as connectTcp,
	createServer as createTcpServer,
} from "node:net";
import { test } from "node:test";
import { newId } from "../../packages/contract/src/ids.ts";
import { machinePaths } from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	CreatedImageUpload,
	PostMessageResponse,
	paths,
	UploadedImage,
	webApi,
} from "../../packages/contract/src/web-api.ts";
import { runMachine } from "../machine/run-machine.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { newToken } from "./modules/accounts/auth.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { startFakeS3Server } from "./test-s3.ts";
import {
	addAgent,
	clientAt,
	clientFor,
	collect,
	createDelivery,
	createMachine,
	eventually,
	expectError,
	finishedRuns,
	inviteToJoin,
	json,
	listen,
	openEvents,
	outcomeOf,
	queuedRunIds,
	quietLog,
	readEvents,
	readUntilClosed,
	say,
	setUpAdmin,
	startPupa,
	tempDir,
} from "./testing.ts";

const tinyPng = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

const startSwitchableTcpProxy = async (initialPort: number) => {
	let targetPort = initialPort;
	const sockets = new Set<{ destroy(): void }>();
	const server = createTcpServer((client) => {
		const upstream = connectTcp(targetPort, "127.0.0.1");
		sockets.add(client);
		sockets.add(upstream);
		const cleanup = () => {
			sockets.delete(client);
			sockets.delete(upstream);
			client.destroy();
			upstream.destroy();
		};
		client.on("error", cleanup);
		upstream.on("error", cleanup);
		client.on("close", cleanup);
		upstream.on("close", cleanup);
		client.pipe(upstream);
		upstream.pipe(client);
	});
	const port = await new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr === null || typeof addr === "string") {
				reject(new Error("Expected TCP address"));
				return;
			}
			resolve(addr.port);
		});
	});
	return {
		url: `http://127.0.0.1:${port}`,
		switchTo: (nextPort: number) => {
			targetPort = nextPort;
			for (const s of [...sockets]) s.destroy();
			sockets.clear();
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const s of [...sockets]) s.destroy();
				sockets.clear();
				server.close(() => resolve());
			}),
	};
};

test("stateless HTTP and SSE gateways separate control plane from headless data-plane workers and broadcast across nodes with Last-Event-ID catch-up", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	let gatewayRunnerCalls = 0;
	let workerRunnerCalls = 0;

	const forbidOnGateway: AgentRunner = async () => {
		gatewayRunnerCalls += 1;
		throw new Error("Control-plane gateway must not execute agent runs");
	};
	const workerRunner: AgentRunner = async (_req, emit) => {
		workerRunnerCalls += 1;
		emit({ kind: "note", text: "Running on worker" });
		return { reply: "Handled by data-plane worker." };
	};

	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: forbidOnGateway,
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
		runner: forbidOnGateway,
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
		runner: workerRunner,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
		},
	});
	const serverA = await listen(gatewayA.app);
	const serverB = await listen(gatewayB.app);
	t.after(async () => {
		serverA.close();
		serverB.close();
		await Promise.all([gatewayA.close(), gatewayB.close(), worker.close()]);
	});

	const anaOnA = await setUpAdmin(gatewayA.app);
	const cookie = anaOnA.client.cookie;
	assert.ok(cookie);
	const clientA = clientAt(serverA.url, cookie);
	const clientB = clientAt(serverB.url, cookie);

	const sessionOnB = await clientB.get(paths.session);
	assert.equal(sessionOnB.status, 200);

	const delivery = await createDelivery(clientA, { title: "Cluster room" });
	await addAgent(clientA, delivery.id, "claude", { kind: "server" });

	const liveStreamOnB = await openEvents(clientB, delivery.id);
	const collectingOnB = collect(liveStreamOnB, finishedRuns(1));

	await say(clientA, delivery.id, "@claude ship distributed architecture");
	const liveEvents = await collectingOnB;

	assert.equal(gatewayRunnerCalls, 0);
	assert.equal(workerRunnerCalls, 1);
	const runId = queuedRunIds(liveEvents)[0];
	assert.equal(outcomeOf(liveEvents, runId)?.kind, "succeeded");
	assert.equal(
		liveEvents.some(
			(e) =>
				e.kind === "run.progress" &&
				e.step.kind === "note" &&
				e.step.text === "Running on worker",
		),
		true,
	);

	const lastSeenSeq = liveEvents.at(-1)?.seq ?? 0;
	const msgOne = await say(
		clientA,
		delivery.id,
		"First message while disconnected",
	);
	const msgTwo = await say(
		clientA,
		delivery.id,
		"Second message while disconnected",
	);

	const resumedEvents = await readEvents(
		clientB,
		delivery.id,
		(events) =>
			events.some(
				(e) => e.kind === "message.posted" && e.message.id === msgTwo,
			),
		{ lastEventId: lastSeenSeq },
	);
	assert.equal(
		resumedEvents.every((e) => e.seq > lastSeenSeq),
		true,
	);
	assert.deepEqual(
		resumedEvents
			.filter((e) => e.kind === "message.posted")
			.map((e) => e.message.id),
		[msgOne, msgTwo],
	);

	const bo = await inviteToJoin(gatewayA.app, clientA, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const boOnB = clientAt(serverB.url, bo.client.cookie);
	const boStreamOnB = await openEvents(boOnB, delivery.id);
	const boClosed = readUntilClosed(boStreamOnB, 3_000);

	const resetRes = await clientA.post(paths.passwordReset(bo.user.id));
	assert.equal(resetRes.status, 200);
	await boClosed;

	const sharedClaimRes = await clientA.post(
		paths.createImageUpload(delivery.id),
		{
			name: "cross-gateway.png",
			mediaType: "image/png",
			bytes: tinyPng.byteLength,
		},
	);
	assert.equal(sharedClaimRes.status, 201);
	const sharedClaim = CreatedImageUpload.parse(await json(sharedClaimRes));
	const crossGatewayPut = await fetch(
		new URL(sharedClaim.upload.url, serverB.url),
		{
			method: sharedClaim.upload.method,
			headers: sharedClaim.upload.headers,
			body: tinyPng,
		},
	);
	assert.equal(crossGatewayPut.status, 200);
	const crossGatewayComplete = await clientA.post(
		paths.completeImageUpload(delivery.id, sharedClaim.image.id),
	);
	assert.equal(crossGatewayComplete.status, 200);
});

test("virtual actors boot with zero rooms in memory, serve CQRS reads without waking actors, snapshot history, evict on idle, and fence room leases with monotonic epochs", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();

	const gatewayA = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		limits: { roomSnapshotEveryEvents: 4, roomIdleEvictMs: 20 },
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	t.after(() => gatewayA.close());

	const ana = await setUpAdmin(gatewayA.app);
	const delivery = await createDelivery(ana.client, { title: "Actor room" });
	await addAgent(ana.client, delivery.id, "claude", { kind: "server" });
	for (let i = 0; i < 6; i += 1) {
		await say(ana.client, delivery.id, `Note ${i}`);
	}

	const actorOnA = gatewayA.rooms.peek(delivery.id);
	assert.ok(actorOnA);
	const epochA = actorOnA.epoch();
	assert.ok(epochA >= 1);

	const evictedA = await gatewayA.rooms.evictIdle(Date.now() + 1_000);
	assert.equal(evictedA, 1);
	assert.equal(gatewayA.rooms.activeCount(), 0);

	const gatewayB = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		limits: { roomSnapshotEveryEvents: 4, roomIdleEvictMs: 20 },
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	t.after(() => gatewayB.close());

	assert.equal(gatewayB.rooms.activeCount(), 0);

	const anaOnB = clientFor(gatewayB.app, ana.client.cookie);
	const listed = webApi.deliveries.reply.parse(
		await json(await anaOnB.get(paths.deliveries)),
	);
	assert.equal(listed.deliveries.length, 1);
	assert.equal(listed.deliveries[0]?.id, delivery.id);
	assert.equal(gatewayB.rooms.activeCount(), 0);

	const readiness = webApi.agentReadiness.reply.parse(
		await json(await anaOnB.get(paths.agentReadiness(delivery.id))),
	);
	assert.equal(readiness.blocked.length, 0);
	assert.equal(gatewayB.rooms.activeCount(), 0);

	const historyEvents = await readEvents(
		anaOnB,
		delivery.id,
		(events) => events.length >= 9,
	);
	assert.equal(historyEvents.length >= 9, true);
	assert.equal(gatewayB.rooms.activeCount(), 0);

	await say(anaOnB, delivery.id, "Wake virtual actor on gateway B");
	assert.equal(gatewayB.rooms.activeCount(), 1);
	const actorOnB = gatewayB.rooms.peek(delivery.id);
	assert.ok(actorOnB);
	assert.ok(actorOnB.epoch() > epochA);
	assert.ok(actorOnB.replayedEventsCount() < historyEvents.length);

	const [contendedA, contendedB] = await Promise.all([
		say(ana.client, delivery.id, "Concurrent write on A"),
		say(anaOnB, delivery.id, "Concurrent write on B"),
	]);
	const afterContention = await readEvents(
		anaOnB,
		delivery.id,
		(events) =>
			events.some(
				(e) => e.kind === "message.posted" && e.message.id === contendedA,
			) &&
			events.some(
				(e) => e.kind === "message.posted" && e.message.id === contendedB,
			),
	);
	assert.equal(afterContention.length >= 12, true);

	await eventually(
		() =>
			gatewayA.rooms.activeCount() === 0 && gatewayB.rooms.activeCount() === 0,
		"background idle eviction sweep passivates both gateways",
	);
});

test("transactional outbox recovers stranded run.queued rows and pull-consumer machines enforce slot backpressure, fail over across gateways, and fence stale epochs", async (t) => {
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	let serverRuns = 0;

	const gatewayA = await startPupa({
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
	const worker = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async () => {
			serverRuns += 1;
			return { reply: "Recovered from transactional outbox." };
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
	const portA = Number(new URL(serverA.url).port);
	const portB = Number(new URL(serverB.url).port);
	const proxy = await startSwitchableTcpProxy(portA);
	const directStore = await openPostgresStore(databaseUrl);

	let gatewayAClosed = false;
	t.after(async () => {
		await proxy.close();
		serverA.close();
		serverB.close();
		await Promise.all([
			gatewayAClosed ? Promise.resolve() : gatewayA.close(),
			gatewayB.close(),
			worker.close(),
			directStore.close(),
		]);
	});

	const ana = await setUpAdmin(gatewayA.app);
	const clientB = clientAt(serverB.url, ana.client.cookie);
	const delivery = await createDelivery(clientB, { title: "Outbox and pull" });
	const serverAgentId = await addAgent(clientB, delivery.id, "srv", {
		kind: "server",
	});

	const actorOnB = await gatewayB.rooms.activate(delivery.id);
	assert.ok(actorOnB);
	const authorMemberId = [...actorOnB.state().members.values()].find(
		(m) => m.kind === "human",
	)?.id;
	assert.ok(authorMemberId);
	await gatewayB.rooms.evictIdle(Date.now() + 100_000);

	const strandedMsgId = newId.message();
	const strandedRunId = newId.run();
	const nowIso = new Date().toISOString();
	const existingEvents = await directStore.eventsAfter(delivery.id, 0);
	const prev = existingEvents.at(-1)?.seq ?? 0;
	const crashedHolder = "crashed-gateway-node";
	const lease = await directStore.acquireRoomLease(
		delivery.id,
		crashedHolder,
		nowIso,
		new Date(Date.now() + 5_000).toISOString(),
	);
	assert.ok(lease);
	await directStore.appendRoomEvents({
		deliveryId: delivery.id,
		holderId: crashedHolder,
		epoch: lease.epoch,
		events: [
			{
				deliveryId: delivery.id,
				seq: prev + 1,
				at: nowIso,
				kind: "message.posted",
				message: {
					id: strandedMsgId,
					authorId: authorMemberId,
					body: "@srv crash right after commit",
					mentions: [serverAgentId],
				},
			},
			{
				deliveryId: delivery.id,
				seq: prev + 2,
				at: nowIso,
				kind: "run.queued",
				run: {
					id: strandedRunId,
					agentId: serverAgentId,
					triggerMessageId: strandedMsgId,
				},
			},
		],
		outboxItems: [
			{
				topic: "run.queued",
				deliveryId: delivery.id,
				payload: {
					run: {
						id: strandedRunId,
						agentId: serverAgentId,
						triggerMessageId: strandedMsgId,
					},
					hostKind: "server",
					machineId: null,
					machineName: null,
					runner: "claude-code",
				},
				createdAt: nowIso,
			},
			{
				topic: "room.events",
				deliveryId: delivery.id,
				payload: { fromSeq: prev + 1, toSeq: prev + 2 },
				createdAt: nowIso,
			},
		],
	});
	await directStore.releaseRoomLease(delivery.id, crashedHolder, lease.epoch);

	const outboxEvents = await readEvents(clientB, delivery.id, finishedRuns(1));
	assert.equal(serverRuns, 1);
	assert.equal(outcomeOf(outboxEvents, strandedRunId)?.kind, "succeeded");
	assert.deepEqual(await directStore.pendingOutboxRunIds(), []);

	const createdMachine = await createMachine(clientB, "Cluster runner");
	const machineStop = new AbortController();
	let activeMachineJobs = 0;
	let peakMachineJobs = 0;
	let totalMachineCalls = 0;
	const gates = [
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
	];
	const machineLoop = runMachine({
		serverUrl: proxy.url,
		token: createdMachine.token,
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		maxJobs: 2,
		retryDelaysMs: [10, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: machineStop.signal,
		runners: {
			"claude-code": async () => {
				const idx = totalMachineCalls;
				totalMachineCalls += 1;
				activeMachineJobs += 1;
				peakMachineJobs = Math.max(peakMachineJobs, activeMachineJobs);
				try {
					await gates[idx]?.promise;
					return { reply: `Completed slot job ${idx + 1}` };
				} finally {
					activeMachineJobs -= 1;
				}
			},
		},
	});
	t.after(async () => {
		machineStop.abort();
		for (const g of gates) g.resolve();
		await machineLoop.catch(() => {});
	});

	await eventually(async () => {
		const res = await clientB.get(paths.machines);
		const body = (await res.json()) as {
			machines: Array<{
				id: string;
				online: boolean;
				programs: { "claude-code": { state: string } };
			}>;
		};
		const m = body.machines.find((x) => x.id === createdMachine.machine.id);
		return m?.online === true && m.programs["claude-code"].state === "ready";
	}, "machine online through proxy on gatewayA");

	for (const handle of ["m1", "m2", "m3"]) {
		await addAgent(clientB, delivery.id, handle, {
			kind: "machine",
			machineId: createdMachine.machine.id,
			acceptsRoomCommands: true,
		});
	}

	await say(clientB, delivery.id, "@m1 @m2 @m3 run three tasks on two slots");
	await eventually(
		() => activeMachineJobs === 2 && totalMachineCalls === 2,
		"machine pulls exactly maxJobs=2 tasks",
	);
	assert.equal(peakMachineJobs, 2);

	const runsWhileBusy = await directStore.durableRunsOfMachine(
		createdMachine.machine.id,
	);
	assert.equal(runsWhileBusy.filter((r) => r.status === "leased").length, 2);
	assert.equal(runsWhileBusy.filter((r) => r.status === "queued").length, 1);

	const leasedSample = runsWhileBusy.find((r) => r.status === "leased");
	assert.ok(leasedSample);
	assert.ok(leasedSample.leaseEpoch >= 1);

	const staleStepRes = await fetch(
		new URL(machinePaths.steps(leasedSample.id), serverB.url),
		{
			method: "POST",
			headers: {
				[contractHeader]: String(contractVersion.machine),
				authorization: `Bearer ${createdMachine.token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				epoch: leasedSample.leaseEpoch + 99,
				batch: 99,
				steps: [{ at: new Date().toISOString(), kind: "note", text: "zombie" }],
			}),
		},
	);
	await expectError(staleStepRes, 404, "not_found");

	const staleResultRes = await fetch(
		new URL(machinePaths.result(leasedSample.id), serverB.url),
		{
			method: "POST",
			headers: {
				[contractHeader]: String(contractVersion.machine),
				authorization: `Bearer ${createdMachine.token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				epoch: leasedSample.leaseEpoch + 99,
				kind: "replied",
				reply: "zombie result",
			}),
		},
	);
	await expectError(staleResultRes, 404, "not_found");

	gatewayAClosed = true;
	serverA.close();
	await gatewayA.close();
	proxy.switchTo(portB);

	gates[0]?.resolve();
	await eventually(
		() => totalMachineCalls === 3,
		"machine fails over to gatewayB and pulls the 3rd queued job once slot 1 frees",
	);
	gates[1]?.resolve();
	gates[2]?.resolve();

	const allEvents = await readEvents(clientB, delivery.id, finishedRuns(4));
	assert.equal(peakMachineJobs, 2);
	assert.equal(totalMachineCalls, 3);
	assert.equal(
		allEvents.some((e) => e.kind === "run.resumed" && e.reran === true),
		false,
	);
});

test("claim-check transfers images directly to S3 with staging lifecycle expiration and preserves local SQLite directory adapter", async (t) => {
	const s3 = await startFakeS3Server();
	const databaseUrl = await createTestDatabase();
	const sharedDir = tempDir();
	let workerSawBytes: Buffer | undefined;
	let machineSawBytes: Buffer | undefined;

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
			role: "control",
			s3: s3Config,
		},
	});
	const worker = await startPupa({
		databaseUrl,
		dataDir: sharedDir,
		runner: async (req) => {
			const first = req.images?.[0];
			if (first !== undefined) {
				workerSawBytes = readFileSync(first.path);
			}
			return { reply: "Worker inspected S3 image." };
		},
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
			s3: s3Config,
		},
	});
	const server = await listen(gateway.app);
	t.after(async () => {
		server.close();
		await Promise.all([gateway.close(), worker.close()]);
		await s3.close();
	});

	const lifecycle = s3.lifecycleXml() ?? "";
	assert.match(lifecycle, /<Prefix>staging\/<\/Prefix>/);
	assert.match(lifecycle, /<Status>Enabled<\/Status>/);

	const ana = await setUpAdmin(gateway.app);
	const client = clientAt(server.url, ana.client.cookie);
	const delivery = await createDelivery(client, { title: "Claim-check S3" });
	await addAgent(
		client,
		delivery.id,
		"claude",
		{
			kind: "server",
		},
		{ model: "claude-sonnet-5-5" },
	);

	const createdMachine = await createMachine(client, "S3 machine");
	const machineStop = new AbortController();
	const machineLoop = runMachine({
		serverUrl: server.url,
		token: createdMachine.token,
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		retryDelaysMs: [10, 20],
		probe: async () => readyReport(),
		log: quietLog,
		signal: machineStop.signal,
		runners: {
			"claude-code": async (req) => {
				const first = req.images?.[0];
				if (first !== undefined) {
					machineSawBytes = readFileSync(first.path);
				}
				return { reply: "Machine downloaded direct S3 image." };
			},
		},
	});
	t.after(async () => {
		machineStop.abort();
		await machineLoop.catch(() => {});
	});

	await eventually(async () => {
		const res = await client.get(paths.machines);
		const body = (await res.json()) as {
			machines: Array<{
				id: string;
				online: boolean;
				programs: { "claude-code": { state: string } };
			}>;
		};
		const m = body.machines.find((x) => x.id === createdMachine.machine.id);
		return m?.online === true && m.programs["claude-code"].state === "ready";
	}, "S3 machine online");

	await addAgent(
		client,
		delivery.id,
		"laptop",
		{
			kind: "machine",
			machineId: createdMachine.machine.id,
			acceptsRoomCommands: true,
		},
		{ model: "claude-sonnet-5-5" },
	);

	const createRes = await client.post(paths.createImageUpload(delivery.id), {
		name: "diagram.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	assert.equal(createRes.status, 201);
	const claim = CreatedImageUpload.parse(await json(createRes));
	assert.equal(claim.upload.url.startsWith(s3.endpoint), true);

	const putRes = await fetch(claim.upload.url, {
		method: claim.upload.method,
		headers: claim.upload.headers,
		body: tinyPng,
	});
	assert.equal(putRes.status, 200);

	const abandonedRes = await client.post(paths.createImageUpload(delivery.id), {
		name: "abandoned.png",
		mediaType: "image/png",
		bytes: tinyPng.byteLength,
	});
	const abandoned = CreatedImageUpload.parse(await json(abandonedRes));
	const abandonedPut = await fetch(abandoned.upload.url, {
		method: abandoned.upload.method,
		headers: abandoned.upload.headers,
		body: tinyPng,
	});
	assert.equal(abandonedPut.status, 200);

	const completeRes = await client.post(
		paths.completeImageUpload(delivery.id, claim.image.id),
	);
	assert.equal(completeRes.status, 200);
	UploadedImage.parse(await json(completeRes));

	const postRes = await client.post(paths.messages(delivery.id), {
		body: "@claude @laptop inspect this architecture diagram",
		images: [claim.image.id],
	});
	assert.equal(postRes.status, 201);
	PostMessageResponse.parse(await json(postRes));

	await readEvents(client, delivery.id, finishedRuns(2));
	assert.deepEqual(workerSawBytes, tinyPng);
	assert.deepEqual(machineSawBytes, tinyPng);

	const expiredStagingCount = s3.runLifecycleExpiration();
	assert.equal(expiredStagingCount, 1);
	assert.equal(
		s3.objectKeys().some((k) => k.startsWith("committed/")),
		true,
	);
	assert.equal(
		s3.objectKeys().some((k) => k.startsWith("staging/")),
		false,
	);

	await gateway.rooms.evictIdle(Date.now() + 100_000);
	assert.equal(gateway.rooms.activeCount(), 0);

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
	assert.equal(gateway.rooms.activeCount(), 0);
	const presignedGetUrl = redirectRes.headers.get("location");
	assert.ok(presignedGetUrl);
	assert.ok(presignedGetUrl.startsWith(s3.endpoint));
	const s3BytesRes = await fetch(presignedGetUrl);
	assert.equal(s3BytesRes.status, 200);
	assert.deepEqual(Buffer.from(await s3BytesRes.arrayBuffer()), tinyPng);

	const localDir = tempDir();
	const entryKey = newToken.entry();
	const localPupa = await startPupa({
		dataDir: localDir,
		mode: {
			kind: "local",
			entryKey,
			person: { displayName: "Local User" },
			computer: {
				bindingDir: localDir,
				workspacesRoot: localDir,
				machineName: "This Mac",
				connect: async () => "stopped",
			},
		},
	});
	const localServer = await listen(localPupa.app);
	t.after(async () => {
		localServer.close();
		await localPupa.close();
	});

	const entryRes = await fetch(
		new URL(`/enter?key=${entryKey}`, localServer.url),
		{ redirect: "manual" },
	);
	assert.equal(entryRes.status, 302);
	const localCookie = entryRes.headers.get("set-cookie")?.split(";")[0];
	assert.ok(localCookie);
	const localClient = clientAt(localServer.url, localCookie);
	const localDelivery = await createDelivery(localClient, {
		title: "SQLite local",
	});
	const localClaimRes = await localClient.post(
		paths.createImageUpload(localDelivery.id),
		{
			name: "local.png",
			mediaType: "image/png",
			bytes: tinyPng.byteLength,
		},
	);
	assert.equal(localClaimRes.status, 201);
	const localClaim = CreatedImageUpload.parse(await json(localClaimRes));
	assert.equal(localClaim.upload.url.startsWith("/object-transfer/"), true);

	const localPut = await fetch(
		new URL(localClaim.upload.url, localServer.url),
		{
			method: localClaim.upload.method,
			headers: localClaim.upload.headers,
			body: tinyPng,
		},
	);
	assert.equal(localPut.status, 200);

	const localComplete = await localClient.post(
		paths.completeImageUpload(localDelivery.id, localClaim.image.id),
	);
	assert.equal(localComplete.status, 200);

	const localPost = await localClient.post(paths.messages(localDelivery.id), {
		body: "Attached in local SQLite mode",
		images: [localClaim.image.id],
	});
	assert.equal(localPost.status, 201);

	const localImg = await localClient.get(
		paths.image(localDelivery.id, localClaim.image.id),
	);
	assert.equal(localImg.status, 200);
	assert.deepEqual(Buffer.from(await localImg.arrayBuffer()), tinyPng);
});
