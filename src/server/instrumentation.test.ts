import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RequestId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	contractHeader,
	contractVersion,
	railwayRequestIdHeader,
	requestIdHeader,
	traceIdHeader,
} from "../../packages/contract/src/version.ts";
import {
	CreatedOrgInvite,
	paths,
} from "../../packages/contract/src/web-api.ts";
import { isTelemetryEnabled } from "./instrumentation.ts";
import {
	sanitizedIncomingHttpSpanAttributes,
	sanitizedOutgoingHttpSpanAttributes,
	sanitizedUndiciSpanAttributes,
	sanitizeSpanPath,
	sanitizeSpanQuery,
	sanitizeSpanUrl,
} from "./telemetry.ts";
import {
	createDelivery,
	invite,
	json,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

test("isTelemetryEnabled activates only when OTel endpoint or exporter is configured", () => {
	assert.equal(isTelemetryEnabled({}), false);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
		}),
		true,
	);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces",
		}),
		true,
	);
	assert.equal(isTelemetryEnabled({ OTEL_TRACES_EXPORTER: "console" }), true);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
			OTEL_TRACES_EXPORTER: "none",
		}),
		false,
	);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
			OTEL_SDK_DISABLED: "true",
		}),
		false,
	);
});

test("span URL sanitizers redact invitation tokens, object-transfer tickets, entry tokens, and secret query parameters", () => {
	const liveInvite = `inv_${"a".repeat(43)}`;
	const liveEntry = `pek_${"b".repeat(43)}`;
	const liveTransferTicket =
		"eyJhY3Rpb24iOiJnZXQiLCJvYmplY3RLZXkiOiJzdGFnaW5nL2Rsdl8xL2ltZ18xIn0.0123456789abcdef0123456789abcdef";

	assert.equal(
		sanitizeSpanPath(`/api/invites/${liveInvite}/accept`),
		"/api/invites/[REDACTED]/accept",
	);
	assert.equal(
		sanitizeSpanPath(`/api/org-invites/${liveInvite}`),
		"/api/org-invites/[REDACTED]",
	);
	assert.equal(sanitizeSpanPath(`/invite/${liveInvite}`), "/invite/[REDACTED]");
	assert.equal(sanitizeSpanPath(`/join/${liveInvite}`), "/join/[REDACTED]");
	assert.equal(sanitizeSpanPath(`/entry/${liveEntry}`), "/entry/[REDACTED]");
	assert.equal(
		sanitizeSpanPath(`/object-transfer/${liveTransferTicket}`),
		"/object-transfer/[REDACTED]",
	);
	assert.equal(
		sanitizeSpanPath("/api/deliveries/dlv_0123456789abcdef"),
		"/api/deliveries/dlv_0123456789abcdef",
	);
	assert.equal(
		sanitizeSpanQuery("trace=trc_0123456789abcdef&token=secret123"),
		"trace=trc_0123456789abcdef&token=[REDACTED]",
	);

	const presigned =
		"https://r2.example/bucket/obj?X-Amz-Signature=deadbeef123456&X-Amz-Credential=key123";
	const safePresigned = sanitizeSpanUrl(presigned);
	assert.ok(!safePresigned.includes("deadbeef123456"));
	assert.ok(!safePresigned.includes("key123"));

	assert.deepEqual(
		sanitizedIncomingHttpSpanAttributes({
			url: `/api/invites/${liveInvite}?token=secret999`,
		}),
		{
			"url.path": "/api/invites/[REDACTED]",
			"url.query": "token=[REDACTED]",
		},
	);
	assert.deepEqual(
		sanitizedIncomingHttpSpanAttributes({
			url: `/object-transfer/${liveTransferTicket}`,
		}),
		{
			"url.path": "/object-transfer/[REDACTED]",
		},
	);
	assert.deepEqual(
		sanitizedOutgoingHttpSpanAttributes({
			protocol: "https:",
			hostname: "app.pupa-ai.com",
			path: `/api/org-invites/${liveInvite}?api_key=mysecret`,
		}),
		{
			"url.full":
				"https://app.pupa-ai.com/api/org-invites/[REDACTED]?api_key=[REDACTED]",
		},
	);
	assert.deepEqual(
		sanitizedUndiciSpanAttributes({
			origin: "https://app.pupa-ai.com",
			path: `/object-transfer/${liveTransferTicket}`,
		}),
		{
			"url.full": "https://app.pupa-ai.com/object-transfer/[REDACTED]",
			"url.path": "/object-transfer/[REDACTED]",
		},
	);
});

test("API requests emit structured http.request logs with requestId, traceId, Railway edgeRequestId, and traceparent otelTraceId", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);

	const sentTrace = TraceId.parse("trc_obs_req_log_001");
	const otelTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const edgeRequestId = "cYMBh5RDRvq6azb6JH0Vcg";

	const res = await ana.client.get(paths.deliveries, {
		[traceIdHeader]: sentTrace,
		[railwayRequestIdHeader]: edgeRequestId,
		traceparent: `00-${otelTraceId}-00f067aa0ba902b7-01`,
	});
	assert.equal(res.status, 200);
	const requestId = res.headers.get(requestIdHeader);
	assert.equal(RequestId.safeParse(requestId).success, true);

	const reqLog = pupa.logged.find(
		(entry) => entry.event === "http.request" && entry.requestId === requestId,
	);
	assert.ok(reqLog !== undefined, "expected http.request log entry");
	assert.equal(reqLog.level, "info");
	assert.equal(reqLog.traceId, sentTrace);
	assert.equal(reqLog.requestId, requestId);
	assert.equal(reqLog.edgeRequestId, edgeRequestId);
	assert.equal(reqLog.otelTraceId, otelTraceId);
	assert.equal(reqLog.method, "GET");
	assert.equal(reqLog.path, "/api/deliveries");
	assert.equal(reqLog.status, 200);
	assert.equal(typeof reqLog.durationMs, "number");
	assert.equal(typeof reqLog.message, "string");
	assert.ok(String(reqLog.message).includes(`[${requestId}]`));

	const missRes = await ana.client.get("/api/does-not-exist", {
		[traceIdHeader]: sentTrace,
	});
	assert.equal(missRes.status, 404);
	const missReqId = missRes.headers.get(requestIdHeader);
	const missLog = pupa.logged.find(
		(entry) => entry.event === "http.request" && entry.requestId === missReqId,
	);
	assert.ok(missLog !== undefined);
	assert.equal(missLog.level, "warn");
	assert.equal(missLog.status, 404);
});

test("exported HTTP spans redact live invitation tokens and directory object-transfer tickets before export", async (t) => {
	const pupa = await startPupa();
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const deliveryInvite = await invite(
		ana.client,
		delivery.id,
		"bo@example.com",
	);
	const orgInviteRes = await ana.client.post(paths.orgInvites(ana.orgId), {
		email: "cy@example.com",
		role: "member",
	});
	assert.equal(orgInviteRes.status, 201);
	const orgInvite = CreatedOrgInvite.parse(await json(orgInviteRes));
	const databaseUrl = pupa.databaseUrl;
	const sessionCookie = ana.client.cookie;
	assert.ok(sessionCookie !== undefined, "expected admin session cookie");
	await pupa.close();

	const tempDir = mkdtempSync(join(tmpdir(), "pupa-otel-redact-"));
	t.after(() => rmSync(tempDir, { recursive: true, force: true }));
	const tokensFile = join(tempDir, "tokens.json");
	const transferOutFile = join(tempDir, "transfer-tickets.json");
	const querySecret = "supersecretquerytoken123";
	writeFileSync(
		tokensFile,
		JSON.stringify({
			deliveryId: delivery.id,
			deliveryToken: deliveryInvite.token,
			orgToken: orgInvite.token,
			sessionCookie,
			querySecret,
			contract: contractVersion.web,
			contractHeader,
		}),
	);

	const harness = [
		'import { readFileSync, writeFileSync } from "node:fs";',
		'import { startServer } from "./src/server/start.ts";',
		'import { shutdownTelemetry } from "./src/server/instrumentation.ts";',
		"const cfg = JSON.parse(readFileSync(process.env.PUPA_SPAN_TEST_TOKENS_FILE, 'utf8'));",
		"const server = await startServer({ port: 0, dataDir: process.env.PUPA_SPAN_TEST_DATA_DIR, mode: { host: '127.0.0.1', databaseUrl: process.env.PUPA_SPAN_TEST_DB_URL }, runners: {} });",
		"try {",
		"  const h = { [cfg.contractHeader]: cfg.contract };",
		"  const authed = { ...h, cookie: cfg.sessionCookie, origin: server.url, 'content-type': 'application/json' };",
		"  const r1 = await fetch(server.url + '/api/invites/' + cfg.deliveryToken, { headers: h });",
		"  await r1.text();",
		"  if (r1.status !== 200) throw new Error('delivery invite status ' + r1.status);",
		"  const r2 = await fetch(server.url + '/api/org-invites/' + cfg.orgToken, { headers: h });",
		"  await r2.text();",
		"  if (r2.status !== 200) throw new Error('org invite status ' + r2.status);",
		"  const r3 = await fetch(server.url + '/invite/' + cfg.deliveryToken + '?token=' + cfg.querySecret);",
		"  await r3.text();",
		"  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');",
		"  const claimRes = await fetch(server.url + '/api/deliveries/' + cfg.deliveryId + '/images/uploads', { method: 'POST', headers: authed, body: JSON.stringify({ name: 'dot.png', mediaType: 'image/png', bytes: png.byteLength }) });",
		"  if (claimRes.status !== 201) throw new Error('claim status ' + claimRes.status);",
		"  const claim = await claimRes.json();",
		"  const putUrl = new URL(claim.upload.url, server.url);",
		"  const putTicket = putUrl.pathname.replace(/^\\/object-transfer\\//, '');",
		"  const putRes = await fetch(putUrl, { method: 'PUT', headers: { ...claim.upload.headers, origin: server.url }, body: png });",
		"  await putRes.text();",
		"  if (putRes.status !== 200) throw new Error('put status ' + putRes.status);",
		"  const compRes = await fetch(server.url + '/api/deliveries/' + cfg.deliveryId + '/images/' + claim.image.id + '/complete', { method: 'POST', headers: authed, body: '{}' });",
		"  await compRes.text();",
		"  if (compRes.status !== 201 && compRes.status !== 200) throw new Error('complete status ' + compRes.status);",
		"  const getRes = await fetch(putUrl);",
		"  await getRes.text();",
		"  writeFileSync(process.env.PUPA_SPAN_TEST_TRANSFER_OUT, JSON.stringify({ putTicket }));",
		"} finally {",
		"  await server.close();",
		"  await shutdownTelemetry();",
		"}",
	].join("\n");

	const child = spawn(
		process.execPath,
		[
			"--import",
			"./src/server/instrumentation.ts",
			"--input-type=module",
			"--no-warnings",
		],
		{
			cwd: repoRoot,
			env: {
				...process.env,
				OTEL_TRACES_EXPORTER: "console",
				OTEL_METRICS_EXPORTER: "none",
				OTEL_LOGS_EXPORTER: "none",
				PUPA_SPAN_TEST_DB_URL: databaseUrl,
				PUPA_SPAN_TEST_DATA_DIR: tempDir,
				PUPA_SPAN_TEST_TOKENS_FILE: tokensFile,
				PUPA_SPAN_TEST_TRANSFER_OUT: transferOutFile,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);

	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	child.stdin.end(harness);

	const exitCode = await new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => resolve(code ?? 1));
	});

	assert.equal(exitCode, 0, `child failed:\n${stderr}\n${stdout}`);
	const { putTicket } = JSON.parse(readFileSync(transferOutFile, "utf8")) as {
		putTicket: string;
	};
	assert.ok(putTicket.length > 20, "expected real signed transfer ticket");

	assert.ok(
		stdout.includes("@opentelemetry/instrumentation-http"),
		"expected exported HTTP spans",
	);
	assert.ok(
		stdout.includes("@opentelemetry/instrumentation-pg"),
		"expected exported PostgreSQL spans",
	);
	assert.ok(stdout.includes("'http.route': '/api/invites/:token'"));
	assert.ok(stdout.includes("'http.route': '/api/org-invites/:token'"));
	assert.ok(stdout.includes("'url.path': '/api/invites/[REDACTED]'"));
	assert.ok(stdout.includes("'url.path': '/api/org-invites/[REDACTED]'"));
	assert.ok(stdout.includes("'url.path': '/invite/[REDACTED]'"));
	assert.ok(stdout.includes("'url.path': '/object-transfer/[REDACTED]'"));
	assert.ok(stdout.includes("'url.query': 'token=[REDACTED]'"));

	for (const [label, secret] of [
		["delivery invite token", deliveryInvite.token],
		["org invite token", orgInvite.token],
		["secret query parameter", querySecret],
		["object-transfer ticket", putTicket],
	] as const) {
		assert.ok(!stdout.includes(secret), `${label} leaked into exported spans`);
		assert.ok(!stderr.includes(secret), `${label} leaked into server logs`);
	}
});
