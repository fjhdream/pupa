import assert from "node:assert/strict";
import { createServer as createHttp, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createServer } from "vite";
import { devApiProxy } from "../vite.proxy.ts";

const portOf = (address: string | AddressInfo | null | undefined) => {
	if (address == null || typeof address === "string") {
		throw new Error("The server is not listening on a TCP port.");
	}
	return address.port;
};

const listen = (server: ReturnType<typeof createHttp>) =>
	new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});

const proxyFor = async (upstreamPort: number) => {
	const vite = await createServer({
		configFile: false,
		logLevel: "silent",
		root: import.meta.dirname,
		server: {
			host: "127.0.0.1",
			port: 0,
			strictPort: true,
			hmr: false,
			proxy: {
				"/api/": devApiProxy(`http://127.0.0.1:${upstreamPort}`),
			},
		},
	});
	await vite.listen();
	return vite;
};

test("the dev proxy delivers event-stream headers before the first byte", async () => {
	const upstream = createHttp((_req, res: ServerResponse) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.flushHeaders();
		setTimeout(() => {
			res.write(": open\n\n");
		}, 500);
	});
	await listen(upstream);
	const vite = await proxyFor(portOf(upstream.address()));
	try {
		const started = Date.now();
		const response = await fetch(
			`http://127.0.0.1:${portOf(vite.httpServer?.address() ?? null)}/api/events`,
		);
		assert.equal(response.status, 200);
		assert.ok(Date.now() - started < 400);
		await response.body?.cancel();
	} finally {
		await vite.close();
		upstream.closeAllConnections();
		await new Promise<void>((resolve, reject) => {
			upstream.close((error) => (error ? reject(error) : resolve()));
		});
	}
});

test("the dev proxy ends an event stream when the API server drops it", async () => {
	const upstream = createHttp((_req, res: ServerResponse) => {
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-store",
		});
		res.write(": open\n\n");
	});
	await listen(upstream);
	const vite = await proxyFor(portOf(upstream.address()));
	const vitePort = portOf(vite.httpServer?.address() ?? null);
	try {
		const response = await fetch(`http://127.0.0.1:${vitePort}/api/events`, {
			headers: { accept: "text/event-stream" },
		});
		assert.equal(response.status, 200);
		assert.ok(response.body);
		const reader = response.body.getReader();
		const first = await reader.read();
		assert.equal(first.done, false);
		upstream.closeAllConnections();
		const next = await Promise.race([
			reader.read().then((chunk) => (chunk.done ? "ended" : "data")),
			new Promise<"stuck">((resolve) => {
				setTimeout(() => resolve("stuck"), 1_000);
			}),
		]);
		assert.equal(next, "ended");
	} finally {
		await vite.close();
		await new Promise<void>((resolve, reject) => {
			upstream.close((error) => (error ? reject(error) : resolve()));
		});
	}
});
