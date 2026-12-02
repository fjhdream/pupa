import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { api } from "./api.ts";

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
		for await (const chunk of req) chunks.push(chunk as Buffer);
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
		for await (const chunk of req) chunks.push(chunk as Buffer);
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
