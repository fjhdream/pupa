import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import {
	contractQuery,
	contractVersion,
	requestIdHeader,
	traceIdHeader,
} from "@pupa/contract/version.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
} from "@pupa/contract/workspaces.ts";
import { api, errorText, faultFromClientError } from "./api.ts";
import { webDiagnostics } from "./diagnostics/hub.ts";

const tinyPng = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

test("api.uploadImage executes the three-step claim-check flow against direct object storage", async (t) => {
	const deliveryId = newId.delivery();
	const imageId = newId.image();
	const steps: string[] = [];
	let receivedPutBytes: Buffer | undefined;

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(chunk as Buffer);
		}
		const body = Buffer.concat(chunks);
		const path = req.url ?? "";

		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/images/uploads`
		) {
			steps.push("create");
			const addr = server.address() as AddressInfo;
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					image: {
						id: imageId,
						name: "diagram.png",
						mediaType: "image/png",
						bytes: tinyPng.byteLength,
					},
					upload: {
						method: "PUT",
						url: `http://127.0.0.1:${addr.port}/direct-s3/staging/${imageId}`,
						headers: { "content-type": "image/png" },
					},
				}),
			);
			return;
		}
		if (req.method === "PUT" && path === `/direct-s3/staging/${imageId}`) {
			steps.push("put");
			receivedPutBytes = body;
			res.writeHead(200);
			res.end();
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/images/${imageId}/complete`
		) {
			steps.push("complete");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					image: {
						id: imageId,
						name: "diagram.png",
						mediaType: "image/png",
						bytes: tinyPng.byteLength,
					},
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const target =
			typeof input === "string" && input.startsWith("/")
				? `${baseUrl}${input}`
				: input;
		return realFetch(target, init);
	};
	t.after(async () => {
		globalThis.fetch = realFetch;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const file = new File([tinyPng], "diagram.png", { type: "image/png" });
	const result = await api.uploadImage(deliveryId, file);
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.equal(result.value.image.id, imageId);
	}
	assert.deepEqual(steps, ["create", "put", "complete"]);
	assert.deepEqual(receivedPutBytes, tinyPng);
});

test("api.uploadImage falls back to same-origin upload when cross-origin direct PUT fails", async (t) => {
	const deliveryId = newId.delivery();
	const claimImageId = newId.image();
	const fallbackImageId = newId.image();
	const steps: string[] = [];

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(chunk as Buffer);
		}
		const body = Buffer.concat(chunks);
		const path = req.url ?? "";

		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/images/uploads`
		) {
			steps.push("create");
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					image: {
						id: claimImageId,
						name: "cors.png",
						mediaType: "image/png",
						bytes: tinyPng.byteLength,
					},
					upload: {
						method: "PUT",
						url: "https://objects.invalid/staging/cors",
						headers: { "content-type": "image/png" },
					},
				}),
			);
			return;
		}
		if (
			req.method === "DELETE" &&
			path === `/api/deliveries/${deliveryId}/images/${claimImageId}`
		) {
			steps.push("cleanup");
			res.writeHead(204);
			res.end();
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/images`
		) {
			steps.push("fallback");
			assert.deepEqual(body, tinyPng);
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					image: {
						id: fallbackImageId,
						name: "cors.png",
						mediaType: "image/png",
						bytes: tinyPng.byteLength,
					},
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		if (
			typeof input === "string" &&
			input.startsWith("https://objects.invalid")
		) {
			return Promise.reject(new TypeError("Failed to fetch"));
		}
		const target =
			typeof input === "string" && input.startsWith("/")
				? `${baseUrl}${input}`
				: input;
		return realFetch(target, init);
	};
	t.after(async () => {
		globalThis.fetch = realFetch;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const file = new File([tinyPng], "cors.png", { type: "image/png" });
	const result = await api.uploadImage(deliveryId, file);
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.equal(result.value.image.id, fallbackImageId);
	}
	assert.equal(steps.includes("create"), true);
	assert.equal(steps.includes("fallback"), true);
});

test("artifact and workspace client methods match the v2 web contract", async (t) => {
	const deliveryId = newId.delivery();
	const artifactId = newId.artifact();
	const workspaceId = newId.workspace();
	const syncId = newId.workspaceSync();
	const memberId = newId.member();
	const payloadBytes = Buffer.from("slide-deck-binary");
	const observed: Record<string, unknown> = {};

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(chunk as Buffer);
		}
		const body = Buffer.concat(chunks);
		const path = req.url ?? "";

		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/artifacts`
		) {
			observed.uploadContentType = req.headers["content-type"];
			observed.uploadName = req.headers[artifactNameHeader];
			observed.uploadSummary = req.headers[artifactSummaryHeader];
			observed.uploadBytes = body;
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					artifact: {
						id: artifactId,
						lineageKey: "方案.pptx",
						name: "方案.pptx",
						version: 1,
						parentArtifactId: null,
						source: {
							kind: "file",
							mediaType: "application/octet-stream",
							bytes: payloadBytes.byteLength,
							sha256: "b".repeat(64),
						},
						createdBy: memberId,
						runId: null,
						workspaceId: null,
						summary: "首版",
					},
				}),
			);
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/artifacts/${artifactId}/accept`
		) {
			observed.acceptBody = JSON.parse(body.toString("utf8"));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					artifactId,
					lineageKey: "方案.pptx",
					strategy: "manual",
				}),
			);
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/workspaces/${workspaceId}/policy`
		) {
			observed.policyBody = JSON.parse(body.toString("utf8"));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ workspaceId, syncMode: "manual" }));
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/workspaces/${workspaceId}/sync`
		) {
			observed.syncBody = JSON.parse(body.toString("utf8"));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({ syncId, status: "completed", remoteRevision: 3 }),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const target =
			typeof input === "string" && input.startsWith("/")
				? `${baseUrl}${input}`
				: input;
		return realFetch(target, init);
	};
	t.after(async () => {
		globalThis.fetch = realFetch;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const file = new File([payloadBytes], "方案.pptx", { type: "" });
	const uploaded = await api.uploadArtifact(deliveryId, file, "首版");
	assert.equal(uploaded.ok, true);
	if (uploaded.ok) assert.equal(uploaded.value.artifact.id, artifactId);
	assert.equal(observed.uploadContentType, "application/octet-stream");
	assert.equal(observed.uploadName, encodeURIComponent("方案.pptx"));
	assert.equal(observed.uploadSummary, encodeURIComponent("首版"));
	assert.deepEqual(observed.uploadBytes, payloadBytes);

	assert.equal(
		api.artifactUrl(deliveryId, artifactId),
		`/api/deliveries/${deliveryId}/artifacts/${artifactId}?${contractQuery}=${contractVersion.web}`,
	);

	const accepted = await api.acceptArtifact(deliveryId, artifactId, {
		expectedAcceptedArtifactId: null,
		note: "确认终稿",
	});
	assert.equal(accepted.ok, true);
	assert.deepEqual(observed.acceptBody, {
		expectedAcceptedArtifactId: null,
		note: "确认终稿",
	});
	assert.equal(
		errorText({ kind: "api", code: "stale_acceptance", message: "raw" }),
		"这份文件的终稿已变更，请核对当前终稿后重新确认。",
	);

	const policy = await api.updateWorkspacePolicy(deliveryId, workspaceId, {
		syncMode: "manual",
	});
	assert.equal(policy.ok, true);
	assert.deepEqual(observed.policyBody, { syncMode: "manual" });

	const synced = await api.syncWorkspace(deliveryId, workspaceId, {
		direction: "pull",
	});
	assert.equal(synced.ok, true);
	if (synced.ok) assert.equal(synced.value.remoteRevision, 3);
	assert.deepEqual(observed.syncBody, { direction: "pull" });

	assert.equal(
		errorText({ kind: "api", code: "mount_unavailable", message: "raw" }),
		"所选本机挂载目录当前不可用，请检查该机器的 --mount 配置。",
	);
});

test("api captures trace headers, preserves unrecognized error code, and classifies D1 faults", async (t) => {
	webDiagnostics.clearEvents();
	const deliveryId = newId.delivery();
	const workspaceId = newId.workspace();
	const serverTrace = newId.trace();
	const serverReq = newId.request();
	const seenTraceHeaders: string[] = [];

	const server = createServer((req, res) => {
		const path = req.url ?? "";
		const incomingTrace = req.headers[traceIdHeader];
		if (typeof incomingTrace === "string") seenTraceHeaders.push(incomingTrace);

		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/workspaces/${workspaceId}/sync`
		) {
			res.writeHead(409, {
				"content-type": "application/json",
				[traceIdHeader]: serverTrace,
				[requestIdHeader]: serverReq,
				"server-timing": "sync;dur=12.4",
			});
			res.end(
				JSON.stringify({
					error: {
						code: "invalid_request",
						message: "manifest revision conflict: expected 4, got 2",
					},
				}),
			);
			return;
		}
		if (req.method === "GET" && path === "/api/session") {
			res.writeHead(503, {
				"content-type": "application/json",
				[traceIdHeader]: serverTrace,
			});
			res.end(
				JSON.stringify({
					error: {
						code: "future_quota_exceeded",
						message: "Quota paused by newer server",
					},
				}),
			);
			return;
		}
		if (req.method === "POST" && path === "/api/login") {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "invalid_credentials",
						message: "Bad credentials",
					},
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const target =
			typeof input === "string" && input.startsWith("/")
				? `${baseUrl}${input}`
				: input;
		return realFetch(target, init);
	};
	t.after(async () => {
		globalThis.fetch = realFetch;
		webDiagnostics.clearEvents();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const wsResult = await api.syncWorkspace(deliveryId, workspaceId, {
		direction: "pull",
	});
	assert.equal(wsResult.ok, false);
	if (!wsResult.ok) {
		assert.equal(wsResult.error.kind, "api");
		assert.equal(wsResult.error.traceId, serverTrace);
		assert.equal(wsResult.error.requestId, serverReq);
		assert.equal(wsResult.error.httpStatus, 409);
		assert.equal(wsResult.error.serverTiming, "sync;dur=12.4");
		assert.equal(errorText(wsResult.error), "提交的内容无效，请检查后重试。");
		const fault = faultFromClientError(wsResult.error);
		assert.equal(fault.kind, "http");
		assert.equal(fault.faultClass, "system");
		assert.equal(fault.primarySlice, "workspaces");
		assert.equal(
			fault.surfaceMessage,
			"manifest revision conflict: expected 4, got 2",
		);
	}

	const unknownResult = await api.session();
	assert.equal(unknownResult.ok, false);
	if (!unknownResult.ok) {
		assert.equal(unknownResult.error.kind, "unrecognized");
		assert.equal(unknownResult.error.rawCode, "future_quota_exceeded");
		assert.equal(unknownResult.error.traceId, serverTrace);
		const fault = faultFromClientError(unknownResult.error);
		assert.equal(fault.faultClass, "system");
		assert.equal(fault.code, "future_quota_exceeded");
	}

	const loginResult = await api.login({
		email: "ana@example.com",
		password: "wrong-password-123",
	});
	assert.equal(loginResult.ok, false);
	if (!loginResult.ok) {
		const fault = faultFromClientError(loginResult.error);
		assert.equal(fault.faultClass, "expected-validation");
	}

	assert.ok(seenTraceHeaders.length >= 3);
	for (const sentTrace of seenTraceHeaders) {
		assert.match(sentTrace, /^trc_[0-9A-Za-z_-]{12,32}$/);
	}

	const captured = webDiagnostics.captureSync({
		fault: {
			kind: "domain",
			domain: "test",
			visibility: "manual-capture",
			faultClass: "system",
			code: "inspect",
			surfaceMessage: "inspect",
			primarySlice: "http",
		},
	});
	const wsEvent = captured.raw.events.find(
		(ev) => ev.domain === "workspaces" && ev.event === "http.api_error",
	);
	assert.ok(wsEvent !== undefined);
	assert.equal(wsEvent.level, "error");
	assert.equal(wsEvent.traceId, serverTrace);
	assert.equal(wsEvent.fields.serverTiming, "sync;dur=12.4");

	const loginEvent = captured.raw.events.find(
		(ev) =>
			ev.event === "http.api_error" && ev.fields.code === "invalid_credentials",
	);
	assert.ok(loginEvent !== undefined);
	assert.equal(loginEvent.level, "info");
});

test("api.uploadImage records direct_put stage and x-amz-request-id on S3 503 failure", async (t) => {
	webDiagnostics.clearEvents();
	const deliveryId = newId.delivery();
	const imageId = newId.image();

	const server = createServer((req, res) => {
		const path = req.url ?? "";
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/images/uploads`
		) {
			const addr = server.address() as AddressInfo;
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					image: {
						id: imageId,
						name: "shot.png",
						mediaType: "image/png",
						bytes: tinyPng.byteLength,
					},
					upload: {
						method: "PUT",
						url: `http://127.0.0.1:${addr.port}/s3-fail/${imageId}`,
						headers: { "content-type": "image/png" },
					},
				}),
			);
			return;
		}
		if (req.method === "PUT" && path === `/s3-fail/${imageId}`) {
			res.writeHead(503, { "x-amz-request-id": "AMZREQ998877" });
			res.end("SlowDown");
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const target =
			typeof input === "string" && input.startsWith("/")
				? `${baseUrl}${input}`
				: input;
		return realFetch(target, init);
	};
	t.after(async () => {
		globalThis.fetch = realFetch;
		webDiagnostics.clearEvents();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const file = new File([tinyPng], "shot.png", { type: "image/png" });
	const result = await api.uploadImage(deliveryId, file);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.error.kind, "unexpected");
		if (result.error.kind === "unexpected") {
			assert.equal(result.error.status, 503);
		}
		assert.equal(result.error.stage, "direct_put");
		const fault = faultFromClientError(result.error);
		assert.equal(fault.primarySlice, "images");
		assert.equal(fault.code, "unexpected_direct_put");
	}
	const snap = webDiagnostics.captureSync({
		fault: {
			kind: "domain",
			domain: "test",
			visibility: "manual-capture",
			faultClass: "system",
			code: "inspect",
			surfaceMessage: "inspect",
			primarySlice: "images",
		},
	});
	const putEvent = snap.raw.events.find(
		(ev) => ev.domain === "images" && ev.fields.stage === "direct_put",
	);
	assert.ok(putEvent !== undefined);
	assert.equal(putEvent.fields.amzRequestId, "AMZREQ998877");
});

test("deliverable, review-request, edition, and reopen endpoints match v3.1 web contract", async (t) => {
	const deliveryId = newId.delivery();
	const artifactId = newId.artifact();
	const editionId = newId.edition();
	const memberId = newId.member();
	const observed: Record<string, unknown> = {};

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(chunk as Buffer);
		}
		const body = Buffer.concat(chunks);
		const path = req.url ?? "";

		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/deliverables`
		) {
			observed.deliverableBody = JSON.parse(body.toString("utf8"));
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					artifact: {
						id: artifactId,
						lineageKey: "code/pr-418",
						name: "PR #418",
						version: 1,
						parentArtifactId: null,
						source: {
							kind: "code-ref",
							provider: "github",
							repo: "org/pupa",
							ref: "fix/lease",
							prNumber: 418,
							url: "https://github.com/org/pupa/pull/418",
						},
						createdBy: memberId,
						runId: null,
						workspaceId: null,
					},
				}),
			);
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/review-request`
		) {
			observed.reviewRequestBody = JSON.parse(body.toString("utf8"));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ status: "review" }));
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/editions`
		) {
			observed.finalizeBody = JSON.parse(body.toString("utf8"));
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					edition: {
						id: editionId,
						number: 1,
						summary: "完成首版交付",
						artifactIds: [artifactId],
						basedOnEditionId: null,
						finalizedBy: memberId,
						finalizedAt: "2026-01-01T00:00:10.000Z",
						seq: 10,
					},
				}),
			);
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/reopen`
		) {
			observed.reopenBody = JSON.parse(body.toString("utf8"));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ status: "review" }));
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const target =
			typeof input === "string" && input.startsWith("/")
				? `${baseUrl}${input}`
				: input;
		return realFetch(target, init);
	};
	t.after(async () => {
		globalThis.fetch = realFetch;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const created = await api.createDeliverable(deliveryId, {
		lineageKey: "code/pr-418",
		name: "PR #418",
		source: {
			kind: "code-ref",
			provider: "github",
			repo: "org/pupa",
			ref: "fix/lease",
			prNumber: 418,
			url: "https://github.com/org/pupa/pull/418",
		},
	});
	assert.equal(created.ok, true);
	if (created.ok) {
		assert.equal(created.value.artifact.id, artifactId);
	}

	const reviewReq = await api.requestReview(deliveryId, {
		summary: "请核对 PR #418",
	});
	assert.equal(reviewReq.ok, true);
	assert.deepEqual(observed.reviewRequestBody, { summary: "请核对 PR #418" });

	const finalized = await api.finalizeEdition(deliveryId, {
		summary: "完成首版交付",
		artifactIds: [artifactId],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [artifactId],
	});
	assert.equal(finalized.ok, true);
	if (finalized.ok) {
		assert.equal(finalized.value.edition.id, editionId);
		assert.equal(finalized.value.edition.number, 1);
	}
	assert.deepEqual(observed.finalizeBody, {
		summary: "完成首版交付",
		artifactIds: [artifactId],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [artifactId],
	});

	const reopened = await api.reopenDelivery(deliveryId, {
		fromEditionId: editionId,
		reason: "补充性能验证",
	});
	assert.equal(reopened.ok, true);
	assert.deepEqual(observed.reopenBody, {
		fromEditionId: editionId,
		reason: "补充性能验证",
	});

	assert.equal(
		errorText({ kind: "api", code: "stale_edition", message: "raw" }),
		"交付物或定稿版次已变更，请核对最新印本后重新确认。",
	);
});

test("a stalled form request unlocks without silently repeating the write", async (t) => {
	const timeout = t.mock.method(AbortSignal, "timeout", () =>
		AbortSignal.abort(new DOMException("timeout", "TimeoutError")),
	);
	const send = t.mock.method(
		globalThis,
		"fetch",
		async (_path: string, options: RequestInit) => {
			options.signal?.throwIfAborted();
			throw new Error("missing deadline");
		},
	);
	const result = await api.createOrg({ name: "超时测试" });
	assert.equal(send.mock.callCount(), 1);
	assert.equal(timeout.mock.calls[0]?.arguments[0], 30000);
	assert.ok(!result.ok);
	assert.match(errorText(result.error), /结果尚未确认/);
});
