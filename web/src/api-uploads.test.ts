import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { api } from "./api.ts";

test("api.uploadArtifact executes the three-step direct upload flow and falls back when PUT fails", async (t) => {
	const deliveryId = newId.delivery();
	const artifactId = newId.artifact();
	const memberId = newId.member();
	const payload = Buffer.from("quarterly report content", "utf8");
	const sha256 = "a".repeat(64);
	const steps: string[] = [];
	let directBytes: Buffer | undefined;
	let fallbackBytes: Buffer | undefined;
	let failNextCreateWithUnreachablePut = false;

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(chunk as Buffer);
		}
		const body = Buffer.concat(chunks);
		const path = req.url ?? "";

		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/artifacts/uploads`
		) {
			steps.push("create");
			const addr = server.address() as AddressInfo;
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					artifactId,
					upload: {
						method: "PUT",
						url: failNextCreateWithUnreachablePut
							? "http://127.0.0.1:1/unreachable-r2"
							: `http://127.0.0.1:${addr.port}/direct-r2/artifacts/${artifactId}`,
						headers: { "content-type": "text/plain" },
					},
				}),
			);
			return;
		}
		if (req.method === "PUT" && path === `/direct-r2/artifacts/${artifactId}`) {
			steps.push("put");
			directBytes = body;
			res.writeHead(200);
			res.end();
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/artifacts/${artifactId}/complete`
		) {
			steps.push("complete");
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					artifact: {
						id: artifactId,
						lineageKey: "report.txt",
						name: "report.txt",
						version: 1,
						parentArtifactId: null,
						source: {
							kind: "file",
							mediaType: "text/plain",
							bytes: payload.byteLength,
							sha256,
						},
						createdBy: memberId,
						runId: null,
						workspaceId: null,
						summary: "Q4",
					},
				}),
			);
			return;
		}
		if (
			req.method === "POST" &&
			path === `/api/deliveries/${deliveryId}/artifacts`
		) {
			steps.push("legacy");
			fallbackBytes = body;
			res.writeHead(201, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					artifact: {
						id: artifactId,
						lineageKey: "report.txt",
						name: "report.txt",
						version: 2,
						parentArtifactId: artifactId,
						source: {
							kind: "file",
							mediaType: "text/plain",
							bytes: payload.byteLength,
							sha256,
						},
						createdBy: memberId,
						runId: null,
						workspaceId: null,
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

	const file = new File([payload], "report.txt", { type: "text/plain" });
	const direct = await api.uploadArtifact(deliveryId, file, "Q4");
	assert.equal(direct.ok, true);
	assert.deepEqual(steps, ["create", "put", "complete"]);
	assert.deepEqual(directBytes, payload);

	steps.length = 0;
	failNextCreateWithUnreachablePut = true;
	const fallback = await api.uploadArtifact(deliveryId, file);
	assert.equal(fallback.ok, true);
	assert.deepEqual(steps, ["create", "legacy"]);
	assert.deepEqual(fallbackBytes, payload);
});

test("a 404 on the claim falls back only when the server has no claim route", async (t) => {
	const deliveryId = newId.delivery();
	const realFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	async function requestsFor(
		message: string,
		upload: () => Promise<{ ok: boolean }>,
	) {
		const seen: string[] = [];
		globalThis.fetch = async (input) => {
			seen.push(String(input));
			return seen.length === 1
				? Response.json(
						{ error: { code: "not_found", message } },
						{ status: 404 },
					)
				: new Response(null, { status: 500 });
		};
		assert.equal((await upload()).ok, false);
		return seen;
	}
	const image = new File(["png"], "a.png", { type: "image/png" });
	const report = new File(["text"], "a.txt", { type: "text/plain" });
	const room = `/api/deliveries/${deliveryId}`;

	assert.deepEqual(
		await requestsFor("No route for POST", () =>
			api.uploadImage(deliveryId, image),
		),
		[`${room}/images/uploads`, `${room}/images`],
	);
	assert.deepEqual(
		await requestsFor("No such delivery", () =>
			api.uploadImage(deliveryId, image),
		),
		[`${room}/images/uploads`],
	);
	assert.deepEqual(
		await requestsFor("No such delivery", () =>
			api.uploadArtifact(deliveryId, report),
		),
		[`${room}/artifacts/uploads`, `${room}/artifacts`],
	);
});
