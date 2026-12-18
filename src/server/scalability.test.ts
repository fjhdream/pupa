import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	CreatedArtifactUpload,
	Email,
	paths,
	UploadedArtifact,
} from "../../packages/contract/src/web-api.ts";
import {
	fetchLatestArtifacts,
	publishOutboxArtifacts,
	pullRemoteDesk,
	pushRemoteDesk,
	stageRoomArtifacts,
} from "../machine/workspace-sync.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	ensureExecutionWorkspace,
	executionWorkspace,
} from "../runtime/workspace.ts";
import { createLeaderGate, resolveReconcileIntervalMs } from "./maintenance.ts";
import { startServer } from "./start.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { startFakeS3Server } from "./test-s3.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	expectError,
	json,
	listen,
	openReadyMachine,
	password,
	quietLog,
	setUpAdmin,
	startPupa,
	tempDir,
} from "./testing.ts";

test("GET /healthz bypasses Host guard, rejects Funnel, and reports 503 while draining", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());

	const okRes = await pupa.app.request(
		"http://healthcheck.railway.app/healthz",
	);
	assert.equal(okRes.status, 200);
	assert.deepEqual(await okRes.json(), { ok: true, status: "ok" });

	const funnelRes = await pupa.app.request(
		"http://healthcheck.railway.app/healthz",
		{ headers: { "tailscale-funnel-request": "?1" } },
	);
	assert.equal(funnelRes.status, 403);

	pupa.beginDrain();
	const drainingRes = await pupa.app.request(
		"http://healthcheck.railway.app/healthz",
	);
	assert.equal(drainingRes.status, 503);
	assert.deepEqual(await drainingRes.json(), { ok: false, status: "draining" });
});

test("startServer drains an in-flight HTTP request before closing", async () => {
	const databaseUrl = await createTestDatabase();

	let enterSlow!: () => void;
	const slowEntered = new Promise<void>((resolve) => {
		enterSlow = resolve;
	});
	let releaseSlow!: () => void;
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});

	const server = await startServer({
		port: 0,
		dataDir: tempDir(),
		runners: { "claude-code": createScriptedRunner() },
		log: quietLog,
		mode: {
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
			shutdownDrainMs: 2_000,
		},
		wrapFetch: (inner) => async (request, env) => {
			if (new URL(request.url).pathname === "/__slow_test") {
				enterSlow();
				await slowGate;
				return new Response("drained-ok", { status: 200 });
			}
			return inner(request, env);
		},
	});

	const slowPromise = fetch(`${server.url}/__slow_test`);
	await slowEntered;

	const closePromise = server.close();
	await sleep(30);
	const healthDuringDrain = await fetch(`${server.url}/healthz`).catch(
		() => undefined,
	);
	if (healthDuringDrain !== undefined) {
		assert.equal(healthDuringDrain.status, 503);
	}

	releaseSlow();
	const slowResponse = await slowPromise;
	assert.equal(slowResponse.status, 200);
	assert.equal(await slowResponse.text(), "drained-ok");
	await closePromise;
});

test("leader gate coordinates exclusive ticks across replicas and fails over on release or expiry", async (t) => {
	const databaseUrl = await createTestDatabase();
	const store = await openPostgresStore(databaseUrl);
	t.after(() => store.close());

	assert.equal(resolveReconcileIntervalMs(45_000), 2_000);
	assert.equal(resolveReconcileIntervalMs(45_000, 1_500), 1_500);
	assert.equal(resolveReconcileIntervalMs(600), 100);

	const gateA = createLeaderGate({
		store,
		holderId: "replica-a",
		sweepMs: 2_000,
		graceMs: 45_000,
	});
	const gateB = createLeaderGate({
		store,
		holderId: "replica-b",
		sweepMs: 2_000,
		graceMs: 45_000,
	});

	const t0 = Date.parse("2026-06-01T00:00:00.000Z");
	assert.equal(await gateA.shouldRunTick(t0), true);
	assert.equal(await gateB.shouldRunTick(t0), false);
	// Replica B backs off before hitting Postgres again.
	assert.equal(await gateB.shouldRunTick(t0 + 1_000), false);
	// Replica A can renew while active.
	assert.equal(await gateA.shouldRunTick(t0 + 2_000), true);
	// After A releases its lease, B takes over once its backoff elapses.
	await gateA.release();
	assert.equal(await gateB.shouldRunTick(t0 + 5_000), true);
	// After B's lease expires without renewal, A can take over.
	assert.equal(await gateA.shouldRunTick(t0 + 20_000), true);
});

test("maintenance pruning deletes expired sessions and expired rate limits while keeping active rows", async (t) => {
	const databaseUrl = await createTestDatabase();
	const store = await openPostgresStore(databaseUrl);
	t.after(() => store.close());

	const userId = newId.user();
	await store.insertUser(
		{
			user: {
				id: userId,
				email: Email.parse("prune@example.com"),
				displayName: "Prune",
			},
			passwordHash: "hash",
		},
		"2026-01-01T00:00:00.000Z",
	);
	await store.insertSession({
		tokenHash: "expired_session_hash",
		userId,
		createdAt: "2026-01-01T00:00:00.000Z",
		expiresAt: "2026-01-02T00:00:00.000Z",
	});
	await store.insertSession({
		tokenHash: "active_session_hash",
		userId,
		createdAt: "2026-06-01T00:00:00.000Z",
		expiresAt: "2026-12-01T00:00:00.000Z",
	});

	await store.consumeRateLimit({
		key: "signup:ip:203.0.113.10",
		windowStartIso: "2026-01-01T00:00:00.000Z",
		max: 5,
	});
	await store.consumeRateLimit({
		key: "signup:ip:203.0.113.11",
		windowStartIso: "2026-06-01T00:00:00.000Z",
		max: 5,
	});

	const prunedSessions = await store.pruneExpiredSessions(
		"2026-06-01T00:00:00.000Z",
		100,
	);
	assert.equal(prunedSessions, 1);
	assert.equal(
		await store.userBySession(
			"expired_session_hash",
			"2026-01-01T12:00:00.000Z",
		),
		undefined,
	);
	assert.notEqual(
		await store.userBySession(
			"active_session_hash",
			"2026-06-01T12:00:00.000Z",
		),
		undefined,
	);

	const prunedRateLimits = await store.pruneExpiredRateLimits(
		"2026-05-01T00:00:00.000Z",
		100,
	);
	assert.equal(prunedRateLimits, 1);
	const afterPrune = await store.consumeRateLimit({
		key: "signup:ip:203.0.113.10",
		windowStartIso: "2026-06-01T00:00:00.000Z",
		max: 5,
	});
	assert.equal(afterPrune.allowed, true);
	assert.equal(afterPrune.count, 1);
});

test("signup and team creation rate limits coordinate across replicas and resist X-Forwarded-For spoofing", async (t) => {
	const databaseUrl = await createTestDatabase();

	const sharedMode = {
		host: "0.0.0.0",
		publicUrl: new URL("https://app.pupa.example"),
		signupRateLimitPerHour: 2,
		trustProxy: true,
	};
	const replicaA = await startPupa({ databaseUrl, mode: sharedMode });
	const replicaB = await startPupa({ databaseUrl, mode: sharedMode });
	t.after(async () => {
		await replicaA.close();
		await replicaB.close();
	});

	async function postSignup(
		app: typeof replicaA.app,
		email: string,
		forwardedFor: string,
	) {
		return app.request(`https://app.pupa.example${paths.signup}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://app.pupa.example",
				[contractHeader]: contractVersion.web,
				"x-forwarded-for": forwardedFor,
			},
			body: JSON.stringify({
				email,
				displayName: email.split("@")[0] ?? "User",
				password,
				orgName: `${email} org`,
			}),
		});
	}

	const first = await postSignup(
		replicaA.app,
		"one@example.com",
		"1.1.1.1, 198.51.100.42",
	);
	assert.equal(first.status, 201);
	const cookie = first.headers.get("set-cookie")?.split(";")[0];
	assert.ok(cookie);

	// Even with a different spoofed leftmost IP, the proxy-appended rightmost IP matches across replica B.
	const second = await postSignup(
		replicaB.app,
		"two@example.com",
		"2.2.2.2, 198.51.100.42",
	);
	assert.equal(second.status, 201);

	const third = await postSignup(
		replicaA.app,
		"three@example.com",
		"3.3.3.3, 198.51.100.42",
	);
	assert.equal(third.status, 429);
	assert.ok(Number(third.headers.get("retry-after")) >= 1);
	await expectError(third, 429, "too_many_attempts");

	// Team creation is also rate-limited per user across replicas.
	async function createOrg(app: typeof replicaA.app, name: string) {
		return app.request(`https://app.pupa.example${paths.orgs}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://app.pupa.example",
				cookie,
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({ name }),
		});
	}
	assert.equal((await createOrg(replicaA.app, "Org 2")).status, 201);
	assert.equal((await createOrg(replicaB.app, "Org 3")).status, 201);
	const blockedOrg = await createOrg(replicaA.app, "Org 4");
	await expectError(blockedOrg, 429, "too_many_attempts");
});

test("direct S3 transfer works end-to-end for web artifacts and machine workspace sync", async (t) => {
	const s3 = await startFakeS3Server();
	t.after(() => s3.close());

	const pupa = await startPupa({
		mode: {
			host: "127.0.0.1",
			publicUrl: undefined,
			s3: {
				endpoint: s3.endpoint,
				bucket: s3.bucket,
				region: s3.region,
				accessKeyId: s3.accessKeyId,
				secretAccessKey: s3.secretAccessKey,
			},
		},
	});
	t.after(() => pupa.close());
	const http = await listen(pupa.app);
	t.after(() => http.close());
	const store = await openPostgresStore(pupa.databaseUrl);
	t.after(() => store.close());

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const bytes = Buffer.from("direct-r2-artifact-payload", "utf8");
	const expectedSha = createHash("sha256").update(bytes).digest("hex");

	// 1. Web 3-step direct artifact upload
	const createRes = await ana.client.post(
		paths.createArtifactUpload(delivery.id),
		{
			name: "brief.txt",
			mediaType: "text/plain",
			bytes: bytes.byteLength,
			summary: "Direct upload",
		},
	);
	assert.equal(createRes.status, 201);
	const created = CreatedArtifactUpload.parse(await json(createRes));
	assert.notEqual(created.upload, null);
	if (created.upload === null) {
		return;
	}

	const putRes = await fetch(created.upload.url, {
		method: created.upload.method,
		headers: created.upload.headers,
		body: bytes,
	});
	assert.equal(putRes.status, 200);

	const completeRes = await ana.client.post(
		paths.completeArtifactUpload(delivery.id, created.artifactId),
		{
			name: "brief.txt",
			mediaType: "text/plain",
			bytes: bytes.byteLength,
			summary: "Direct upload",
		},
	);
	assert.equal(completeRes.status, 201);
	const uploaded = UploadedArtifact.parse(await json(completeRes));
	assert.equal(uploaded.artifact.id, created.artifactId);
	assert.equal(uploaded.artifact.source.kind, "file");
	if (uploaded.artifact.source.kind === "file") {
		assert.equal(uploaded.artifact.source.sha256, expectedSha);
	}

	// 2. Contract 4.2.0 download redirects 307 to presigned S3 URL; contract 4.1.0 streams bytes.
	const dlV41 = await ana.client.get(
		paths.downloadArtifact(delivery.id, uploaded.artifact.id),
	);
	assert.equal(dlV41.status, 307);
	const redirectUrl = dlV41.headers.get("location");
	assert.ok(redirectUrl);
	assert.ok(redirectUrl.startsWith(s3.endpoint));
	const directGet = await fetch(redirectUrl);
	assert.equal(directGet.status, 200);
	assert.deepEqual(Buffer.from(await directGet.arrayBuffer()), bytes);

	const dlV40 = await pupa.app.request(
		`http://127.0.0.1${paths.downloadArtifact(delivery.id, uploaded.artifact.id)}`,
		{
			headers: {
				cookie: ana.client.cookie ?? "",
				[contractHeader]: "4.1.0",
			},
		},
	);
	assert.equal(dlV40.status, 200);
	assert.deepEqual(Buffer.from(await dlV40.arrayBuffer()), bytes);

	// 3. Machine direct workspace blob push, pull, outbox publish, and room artifact staging.
	const { machine, token } = await createMachine(ana.client);
	const closeMachine = await openReadyMachine(pupa.app, token);
	t.after(() => closeMachine());
	const memberId = await addAgent(ana.client, delivery.id, "worker", {
		kind: "machine",
		machineId: machine.id,
		acceptsRoomCommands: true,
	});
	const workspace = await store.workspaceByMember(delivery.id, memberId);
	assert.ok(workspace);

	const pushWs = executionWorkspace({ rootPath: join(tempDir(), "push-ws") });
	ensureExecutionWorkspace(pushWs);
	writeFileSync(join(pushWs.rootPath, "draft.md"), "# Direct blob sync\n");
	const pushed = await pushRemoteDesk({
		serverUrl: http.url,
		token,
		workspaceId: workspace.id,
		executionWs: pushWs,
	});
	assert.equal(pushed.uploaded, 1);
	assert.equal(pushed.revision, 1);

	const pullWs = executionWorkspace({ rootPath: join(tempDir(), "pull-ws") });
	ensureExecutionWorkspace(pullWs);
	const pulled = await pullRemoteDesk({
		serverUrl: http.url,
		token,
		workspaceId: workspace.id,
		executionWs: pullWs,
	});
	assert.equal(pulled.downloaded, 1);
	assert.equal(
		readFileSync(join(pullWs.rootPath, "draft.md"), "utf8"),
		"# Direct blob sync\n",
	);

	// Publish outbox file through presigned S3 upload.
	mkdirSync(pullWs.outboxPath, { recursive: true });
	writeFileSync(join(pullWs.outboxPath, "result.txt"), "outbox-direct-bytes");
	const outboxPublished = await publishOutboxArtifacts({
		serverUrl: http.url,
		token,
		workspaceId: workspace.id,
		executionWs: pullWs,
	});
	assert.equal(outboxPublished.length, 1);
	assert.equal(outboxPublished[0]?.name, "result.txt");

	// Fetch latest artifacts includes presigned downloadUrl and stages cleanly.
	const latest = await fetchLatestArtifacts({
		serverUrl: http.url,
		token,
		workspaceId: workspace.id,
	});
	assert.ok(latest.length >= 2);
	for (const item of latest) {
		assert.ok(item.downloadUrl?.startsWith(s3.endpoint));
	}
	const stageWs = executionWorkspace({ rootPath: join(tempDir(), "stage-ws") });
	ensureExecutionWorkspace(stageWs);
	await stageRoomArtifacts({
		serverUrl: http.url,
		token,
		workspaceId: workspace.id,
		artifacts: latest,
		executionWs: stageWs,
	});
	assert.equal(
		readFileSync(join(stageWs.inboxPath, "brief.txt"), "utf8"),
		"direct-r2-artifact-payload",
	);
	assert.equal(
		readFileSync(join(stageWs.inboxPath, "result.txt"), "utf8"),
		"outbox-direct-bytes",
	);

	// 4. Overlapping or duplicate completion attempts must never delete committed artifact bytes.
	const dupBytes = Buffer.from("concurrent-complete-payload", "utf8");
	const dupCreateRes = await ana.client.post(
		paths.createArtifactUpload(delivery.id),
		{
			name: "concurrent.txt",
			mediaType: "text/plain",
			bytes: dupBytes.byteLength,
		},
	);
	assert.equal(dupCreateRes.status, 201);
	const dupCreated = CreatedArtifactUpload.parse(await json(dupCreateRes));
	assert.notEqual(dupCreated.upload, null);
	if (dupCreated.upload === null) {
		return;
	}
	const dupPutRes = await fetch(dupCreated.upload.url, {
		method: dupCreated.upload.method,
		headers: dupCreated.upload.headers,
		body: dupBytes,
	});
	assert.equal(dupPutRes.status, 200);
	const [compA, compB] = await Promise.all([
		ana.client.post(
			paths.completeArtifactUpload(delivery.id, dupCreated.artifactId),
			{
				name: "concurrent.txt",
				mediaType: "text/plain",
				bytes: dupBytes.byteLength,
			},
		),
		ana.client.post(
			paths.completeArtifactUpload(delivery.id, dupCreated.artifactId),
			{
				name: "concurrent.txt",
				mediaType: "text/plain",
				bytes: dupBytes.byteLength,
			},
		),
	]);
	assert.ok(compA.status === 201 || compB.status === 201);
	const dlConcurrent = await ana.client.get(
		paths.downloadArtifact(delivery.id, dupCreated.artifactId),
	);
	assert.equal(dlConcurrent.status, 307);
	const concurrentUrl = dlConcurrent.headers.get("location");
	assert.ok(concurrentUrl);
	const concurrentBody = await fetch(concurrentUrl);
	assert.equal(concurrentBody.status, 200);
	assert.deepEqual(Buffer.from(await concurrentBody.arrayBuffer()), dupBytes);

	// A follow-up completion claiming different content on the same artifactId returns 409
	// and preserves the original committed bytes.
	const evilBytes = Buffer.from("mutated-after-commit-bytes!", "utf8");
	await fetch(dupCreated.upload.url, {
		method: dupCreated.upload.method,
		headers: dupCreated.upload.headers,
		body: evilBytes,
	});
	const conflictRes = await ana.client.post(
		paths.completeArtifactUpload(delivery.id, dupCreated.artifactId),
		{
			name: "concurrent.txt",
			mediaType: "text/plain",
			bytes: evilBytes.byteLength,
		},
	);
	assert.equal(conflictRes.status, 409);
	const verifyStillIntact = await fetch(concurrentUrl);
	assert.equal(verifyStillIntact.status, 200);
	assert.deepEqual(
		Buffer.from(await verifyStillIntact.arrayBuffer()),
		dupBytes,
	);
});

test("direct deployments without PUPA_TRUST_PROXY ignore forged X-Forwarded-For headers", async (t) => {
	const databaseUrl = await createTestDatabase();
	const server = await startServer({
		port: 0,
		dataDir: tempDir(),
		runners: { "claude-code": createScriptedRunner() },
		log: quietLog,
		mode: {
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: new URL("http://127.0.0.1:8787"),
			signupRateLimitPerHour: 1,
		},
	});
	t.after(() => server.close());

	async function postWithSpoofedXff(email: string, spoofedIp: string) {
		return fetch(`${server.url}${paths.signup}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: server.url,
				[contractHeader]: contractVersion.web,
				"x-forwarded-for": spoofedIp,
			},
			body: JSON.stringify({
				email,
				displayName: email.split("@")[0] ?? "User",
				password,
				orgName: `${email} org`,
			}),
		});
	}

	const first = await postWithSpoofedXff("lan1@example.com", "203.0.113.1");
	assert.equal(first.status, 201);
	// Different X-Forwarded-For must NOT bypass the limit because trustProxy is false
	// and both requests share the same TCP peer address (127.0.0.1).
	const second = await postWithSpoofedXff("lan2@example.com", "203.0.113.2");
	await expectError(second, 429, "too_many_attempts");
});
