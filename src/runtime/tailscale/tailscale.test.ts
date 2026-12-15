import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
	createKernelTailnetPeerResolver,
	createLocalApiClient,
	createTailscaleDirectExposure,
	createTailscaleForegroundServeExposure,
	createTailscalePathProbe,
	createUntrustedLoopbackPeerResolver,
	detectFunnelExposures,
	discoverLocalApiEndpoint,
	type LocalApiClient,
	type LocalApiDerpMap,
	type LocalApiPingResponse,
	type LocalApiRequest,
	type LocalApiResponse,
	type LocalApiStatus,
	type LocalApiStreamResponse,
	type LocalApiTransport,
	TailscaleExposureError,
	TailscaleFunnelForbiddenError,
	TailscaleLocalApiError,
	type TailscalePathState,
	type TailscaleServeConfig,
} from "./index.ts";

const TEST_CERT =
	"-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----\n";
const TEST_KEY =
	"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n";

type StreamController = {
	push: (chunk: string) => void;
	end: () => void;
	fail: (err: Error) => void;
	isClosed: () => boolean;
};

const createMockStream = (signal?: AbortSignal) => {
	const queue: string[] = [];
	let ended = false;
	let closed = false;
	let error: Error | undefined;
	let wake: (() => void) | undefined;

	const notify = () => {
		const fn = wake;
		wake = undefined;
		fn?.();
	};

	const close = () => {
		closed = true;
		ended = true;
		notify();
	};

	signal?.addEventListener("abort", close, { once: true });

	const response: LocalApiStreamResponse = {
		status: 200,
		headers: { "content-type": "application/json" },
		close,
		stream: {
			async *[Symbol.asyncIterator]() {
				for (;;) {
					while (queue.length > 0) {
						const item = queue.shift();
						if (item !== undefined) yield item;
					}
					if (error !== undefined) throw error;
					if (ended) return;
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			},
		},
	};

	const controller: StreamController = {
		push(chunk) {
			if (ended) return;
			queue.push(chunk);
			notify();
		},
		end() {
			ended = true;
			notify();
		},
		fail(err) {
			error = err;
			ended = true;
			notify();
		},
		isClosed: () => closed,
	};

	return { response, controller };
};

test("discoverLocalApiEndpoint handles TAILSCALE_SOCKET, macOS standalone/App Store, and Linux sockets", () => {
	assert.deepEqual(
		discoverLocalApiEndpoint({
			env: { TAILSCALE_SOCKET: "/custom/ts.sock" },
			platform: "darwin",
			existsSync: () => false,
			readFileSync: () => "",
			readdirSync: () => [],
		}),
		{ kind: "unix", socketPath: "/custom/ts.sock" },
	);

	const macStandaloneFiles: Record<string, string> = {
		"/Library/Tailscale/ipnport": "41112\n",
		"/Library/Tailscale/sameuserproof-41112": "secret-proof-token\n",
	};
	const macStandalone = discoverLocalApiEndpoint({
		env: {},
		platform: "darwin",
		homeDir: "/Users/alice",
		existsSync: (p) => p in macStandaloneFiles || p === "/Library/Tailscale",
		readFileSync: (p) => macStandaloneFiles[p] ?? "",
		readdirSync: () => [],
	});
	assert.deepEqual(macStandalone, {
		kind: "http",
		host: "127.0.0.1",
		port: 41112,
		authHeader: `Basic ${Buffer.from(":secret-proof-token").toString("base64")}`,
	});

	const groupBase = "/Users/alice/Library/Group Containers";
	const appStoreDir = `${groupBase}/W5364U7YZB.io.tailscale.ipn.macos`;
	const appStoreProof = `${appStoreDir}/sameuserproof-52221`;
	const macAppStore = discoverLocalApiEndpoint({
		env: {},
		platform: "darwin",
		homeDir: "/Users/alice",
		existsSync: (p) =>
			p === groupBase || p === appStoreDir || p === appStoreProof,
		readFileSync: (p) => (p === appStoreProof ? "appstore-proof" : ""),
		readdirSync: (p) => {
			if (p === groupBase) return ["W5364U7YZB.io.tailscale.ipn.macos"];
			if (p === appStoreDir) return ["sameuserproof-52221"];
			return [];
		},
	});
	assert.deepEqual(macAppStore, {
		kind: "http",
		host: "127.0.0.1",
		port: 52221,
		authHeader: `Basic ${Buffer.from(":appstore-proof").toString("base64")}`,
	});

	assert.deepEqual(
		discoverLocalApiEndpoint({
			env: {},
			platform: "linux",
			existsSync: (p) => p === "/run/tailscale/tailscaled.sock",
			readFileSync: () => "",
			readdirSync: () => [],
		}),
		{ kind: "unix", socketPath: "/run/tailscale/tailscaled.sock" },
	);

	assert.equal(
		discoverLocalApiEndpoint({
			env: {},
			platform: "linux",
			existsSync: () => false,
			readFileSync: () => "",
			readdirSync: () => [],
		}),
		undefined,
	);
});

test("LocalApiClient pre-filters non-Tailnet IPs on whois, separates tagged vs user identities, and checks ping json.Err", async () => {
	const seenRequests: LocalApiRequest[] = [];
	const transport: LocalApiTransport = {
		async request(req): Promise<LocalApiResponse> {
			seenRequests.push(req);
			if (req.path.startsWith("/localapi/v0/whois?")) {
				if (req.path.includes("100.64.0.10")) {
					return {
						status: 200,
						headers: {},
						body: JSON.stringify({
							Node: {
								StableID: "nStableUser01",
								Key: `nodekey:${"a".repeat(64)}`,
								Name: "laptop.tail123.ts.net.",
								StableTailnetID: "T123456",
								Addresses: ["100.64.0.10/32", "fd7a:115c:a1e0::10/128"],
								Tags: [],
							},
							UserProfile: { LoginName: "alice@example.com" },
						}),
					};
				}
				if (req.path.includes("100.64.0.20")) {
					return {
						status: 200,
						headers: {},
						body: JSON.stringify({
							Node: {
								StableID: "nStableTagged02",
								Key: `nodekey:${"b".repeat(64)}`,
								Name: "runner.tail123.ts.net.",
								Addresses: ["100.64.0.20/32"],
								Tags: ["tag:pupa-runner"],
							},
							UserProfile: { LoginName: "tagged-devices" },
						}),
					};
				}
				return { status: 404, headers: {}, body: "not found" };
			}
			if (req.path.startsWith("/localapi/v0/ping?")) {
				if (req.path.includes("100.64.0.99")) {
					return {
						status: 200,
						headers: {},
						body: JSON.stringify({
							IP: "100.64.0.99",
							Err: "timeout waiting for pong",
						}),
					};
				}
				return {
					status: 200,
					headers: {},
					body: JSON.stringify({
						IP: "100.64.0.10",
						Endpoint: "198.51.100.12:41641",
						LatencySeconds: 0.0145,
					}),
				};
			}
			if (req.path === "/localapi/v0/serve-config") {
				return { status: 200, headers: {}, body: "null" };
			}
			return { status: 404, headers: {}, body: "" };
		},
		async stream() {
			throw new Error("unexpected stream");
		},
	};

	const client = createLocalApiClient(transport);

	// Non-Tailnet addresses must short-circuit with ZERO transport calls.
	for (const nonTailnet of [
		"127.0.0.1:51234",
		"[::1]:51234",
		"100.100.100.100:53",
		"[::ffff:100.100.100.100]:53",
		"192.168.1.50:443",
		"not-an-ip",
	]) {
		assert.equal(await client.whois(nonTailnet), undefined);
	}
	assert.equal(seenRequests.length, 0);

	// IPv4-mapped Tailnet IP unwraps cleanly to dotted IPv4 query.
	const userIdentity = await client.whois("[::ffff:100.64.0.10]:54321");
	assert.deepEqual(userIdentity, {
		stableId: "nStableUser01",
		nodeKey: `nodekey:${"a".repeat(64)}`,
		tags: [],
		isTagged: false,
		dnsName: "laptop.tail123.ts.net",
		tailnetId: "T123456",
		userLogin: "alice@example.com",
		tailscaleIps: ["100.64.0.10", "fd7a:115c:a1e0::10"],
	});
	assert.equal(
		seenRequests[0]?.path,
		`/localapi/v0/whois?addr=${encodeURIComponent("100.64.0.10:54321")}`,
	);

	// Tagged node strips UserProfile.LoginName.
	const taggedIdentity = await client.whois("100.64.0.20");
	assert.deepEqual(taggedIdentity, {
		stableId: "nStableTagged02",
		nodeKey: `nodekey:${"b".repeat(64)}`,
		tags: ["tag:pupa-runner"],
		isTagged: true,
		dnsName: "runner.tail123.ts.net",
		tailscaleIps: ["100.64.0.20"],
	});

	// 404 returns undefined.
	assert.equal(await client.whois("100.64.0.44"), undefined);

	// Ping HTTP 200 with json.Err rejects with TailscaleLocalApiError("daemon_error").
	await assert.rejects(
		() => client.ping("100.64.0.99", "disco"),
		(err: unknown) =>
			err instanceof TailscaleLocalApiError &&
			err.code === "daemon_error" &&
			err.detail === "timeout waiting for pong",
	);

	const okPing = await client.ping("100.64.0.10", "disco");
	assert.equal(okPing.Endpoint, "198.51.100.12:41641");

	// Empty / null serve-config returns {}.
	assert.deepEqual(await client.getServeConfig(), {});
});

test("LocalApiClient watchIpnBus parses split NDJSON chunks and works over real loopback HTTP transport", async () => {
	const receivedHeaders: Array<{ host?: string; auth?: string }> = [];
	const server = http.createServer((req, res) => {
		receivedHeaders.push({
			host: req.headers.host,
			auth: req.headers.authorization,
		});
		if (req.url === "/localapi/v0/status?peers=false") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					BackendState: "Running",
					Self: { DNSName: "pupa-host.tail123.ts.net." },
				}),
			);
			return;
		}
		if (req.url === "/localapi/v0/watch-ipn-bus?mask=2") {
			res.writeHead(200, { "content-type": "application/json" });
			res.write('{"Version":"1.80.0","Sess');
			setTimeout(() => {
				res.write('ionID":"sess-real-01"}\n{"State":6}\n');
			}, 15);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;

	try {
		const client = createLocalApiClient({
			kind: "http",
			host: "127.0.0.1",
			port: address.port,
			authHeader: "Basic OnRlc3Q=",
		});

		const status = await client.status({ peers: false });
		assert.equal(status.BackendState, "Running");
		assert.equal(receivedHeaders[0]?.host, "local-tailscaled.sock");
		assert.equal(receivedHeaders[0]?.auth, "Basic OnRlc3Q=");

		const events: Record<string, unknown>[] = [];
		const controller = new AbortController();
		const bus = await client.watchIpnBus({
			mask: 2,
			signal: controller.signal,
			onEvent: (msg) => events.push(msg),
		});

		assert.equal(bus.sessionId, "sess-real-01");
		assert.ok(events.length >= 1);

		controller.abort();
		await bus.closed;
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("detectFunnelExposures catches both persistent AllowFunnel and Foreground[*].AllowFunnel", () => {
	const cfg: TailscaleServeConfig = {
		AllowFunnel: {
			"pupa.tail123.ts.net:443": true,
			"other.tail123.ts.net:8443": false,
		},
		Foreground: {
			"sess-a": {
				AllowFunnel: {
					"pupa.tail123.ts.net:8443": true,
				},
			},
			"sess-b": {
				AllowFunnel: {
					"pupa.tail123.ts.net.:443": true,
				},
			},
		},
	};

	assert.deepEqual(detectFunnelExposures(cfg), [
		{ scope: "persistent", hostPort: "pupa.tail123.ts.net:443" },
		{ scope: "foreground:sess-a", hostPort: "pupa.tail123.ts.net:8443" },
		{ scope: "foreground:sess-b", hostPort: "pupa.tail123.ts.net.:443" },
	]);
	assert.deepEqual(detectFunnelExposures(cfg, "pupa.tail123.ts.net:443"), [
		{ scope: "persistent", hostPort: "pupa.tail123.ts.net:443" },
		{ scope: "foreground:sess-b", hostPort: "pupa.tail123.ts.net.:443" },
	]);
	assert.deepEqual(detectFunnelExposures(null), []);
});

test("createTailscaleForegroundServeExposure merges non-destructively, fails closed on Funnel, and closes idempotently", async () => {
	let currentServeConfig: TailscaleServeConfig = {
		TCP: { "8443": { HTTPS: true } },
		Web: {
			"pupa-host.tail123.ts.net:8443": {
				Handlers: { "/other": { Proxy: "http://127.0.0.1:9000" } },
			},
		},
		Foreground: {
			"unrelated-session": {
				TCP: { "9443": { HTTPS: true } },
			},
		},
	};
	let activeStream: StreamController | undefined;
	let setConfigCalls = 0;

	const localApi: LocalApiClient = {
		async status(): Promise<LocalApiStatus> {
			return {
				BackendState: "Running",
				Self: {
					DNSName: "pupa-host.tail123.ts.net.",
					TailscaleIPs: ["100.64.1.2", "fd7a:115c:a1e0::2"],
				},
			};
		},
		async whois() {
			throw new Error("whois should never be called for loopback-proxy");
		},
		async derpMap() {
			return {};
		},
		async ping() {
			return {};
		},
		async getServeConfig() {
			return structuredClone(currentServeConfig);
		},
		async setServeConfig(cfg) {
			setConfigCalls += 1;
			currentServeConfig = structuredClone(cfg);
		},
		async getCertPair() {
			return { cert: TEST_CERT, key: TEST_KEY };
		},
		async watchIpnBus({ signal }) {
			const { response, controller } = createMockStream(signal);
			activeStream = controller;
			controller.push('{"SessionID":"pupa-fg-sess-1"}\n');
			const closed = (async () => {
				for await (const _chunk of response.stream) {
					// drain until abort or end
				}
			})();
			return { sessionId: "pupa-fg-sess-1", closed };
		},
	};

	const fatalErrors: Error[] = [];
	const exposure = await createTailscaleForegroundServeExposure({
		localApi,
		httpsPort: 443,
		onFatalHealthError: (err) => fatalErrors.push(err),
	});

	assert.equal(exposure.kind, "tailscale-serve");
	assert.equal(exposure.bindHost, "127.0.0.1");
	assert.equal(exposure.publicUrl?.href, "https://pupa-host.tail123.ts.net/");
	assert.deepEqual(exposure.allowedHosts, [
		"pupa-host.tail123.ts.net",
		"100.64.1.2",
		"fd7a:115c:a1e0::2",
		"pupa-host",
	]);
	assert.equal(exposure.peerIdentityResolver.channel, "loopback-proxy");
	assert.equal(exposure.peerIdentityResolver.trustable, false);
	assert.equal(
		await exposure.peerIdentityResolver.resolve("100.64.1.99", 5000),
		undefined,
	);

	await exposure.activate?.({ host: "127.0.0.1", port: 8787 });
	assert.equal(setConfigCalls, 1);

	// Preserves unrelated persistent and foreground routes while merging our foreground entry.
	assert.deepEqual(currentServeConfig.TCP, { "8443": { HTTPS: true } });
	assert.deepEqual(currentServeConfig.Foreground?.["unrelated-session"], {
		TCP: { "9443": { HTTPS: true } },
	});
	assert.deepEqual(currentServeConfig.Foreground?.["pupa-fg-sess-1"], {
		TCP: { "443": { HTTPS: true } },
		Web: {
			"pupa-host.tail123.ts.net:443": {
				Handlers: {
					"/": { Proxy: "http://127.0.0.1:8787" },
				},
			},
		},
	});

	assert.deepEqual(await exposure.checkHealth?.(), { ok: true });

	// Externally enabled Funnel on target hostPort fails health closed.
	currentServeConfig.Foreground = {
		...currentServeConfig.Foreground,
		"sneaky-funnel": {
			AllowFunnel: { "pupa-host.tail123.ts.net:443": true },
		},
	};
	assert.deepEqual(await exposure.checkHealth?.(), {
		ok: false,
		reason: "funnel_forbidden",
	});
	assert.equal(fatalErrors.length, 1);
	assert.ok(fatalErrors[0] instanceof TailscaleFunnelForbiddenError);

	// Close removes only our session and is idempotent.
	await exposure.close();
	await exposure.close();
	assert.equal(activeStream?.isClosed(), true);
	assert.equal(currentServeConfig.Foreground?.["pupa-fg-sess-1"], undefined);
	assert.deepEqual(currentServeConfig.Foreground?.["unrelated-session"], {
		TCP: { "9443": { HTTPS: true } },
	});
	assert.deepEqual(currentServeConfig.TCP, { "8443": { HTTPS: true } });

	// Creation fails closed when Funnel is already active.
	await assert.rejects(
		() => createTailscaleForegroundServeExposure({ localApi, httpsPort: 443 }),
		(err: unknown) => err instanceof TailscaleFunnelForbiddenError,
	);

	// forbidAnyFunnel rejects Funnel even on an unrelated port.
	await assert.rejects(
		() =>
			createTailscaleForegroundServeExposure({
				localApi,
				httpsPort: 8443,
				forbidAnyFunnel: true,
			}),
		(err: unknown) => err instanceof TailscaleFunnelForbiddenError,
	);
});

test("createTailscaleForegroundServeExposure triggers fatal health callback and recovers via activate() after watch-ipn-bus disconnect", async () => {
	let streamCtrl: StreamController | undefined;
	let sessionSeq = 0;
	let currentServeConfig: TailscaleServeConfig = {};
	const localApi: LocalApiClient = {
		async status() {
			return {
				BackendState: "Running",
				Self: {
					DNSName: "pupa-host.tail123.ts.net.",
					TailscaleIPs: ["100.64.1.2"],
				},
			};
		},
		async whois() {
			return undefined;
		},
		async derpMap() {
			return {};
		},
		async ping() {
			return {};
		},
		async getServeConfig() {
			return structuredClone(currentServeConfig);
		},
		async setServeConfig(cfg) {
			currentServeConfig = structuredClone(cfg);
		},
		async getCertPair() {
			return { cert: TEST_CERT, key: TEST_KEY };
		},
		async watchIpnBus({ signal }) {
			sessionSeq += 1;
			const sessionId = `sess-drop-${sessionSeq}`;
			const { response, controller } = createMockStream(signal);
			streamCtrl = controller;
			controller.push(`${JSON.stringify({ SessionID: sessionId })}\n`);
			const closed = (async () => {
				for await (const _chunk of response.stream) {
					// drain
				}
				if (currentServeConfig.Foreground?.[sessionId] !== undefined) {
					delete currentServeConfig.Foreground[sessionId];
				}
			})();
			return { sessionId, closed };
		},
	};

	let fatalErr: Error | undefined;
	const exposure = await createTailscaleForegroundServeExposure({
		localApi,
		onFatalHealthError: (err) => {
			fatalErr = err;
		},
	});
	await exposure.activate?.({ host: "127.0.0.1", port: 8787 });
	assert.ok(currentServeConfig.Foreground?.["sess-drop-1"]);

	streamCtrl?.end();
	await new Promise((r) => setTimeout(r, 10));

	assert.ok(fatalErr instanceof TailscaleExposureError);
	assert.equal(fatalErr.code, "health_failed");
	assert.deepEqual(await exposure.checkHealth?.(), {
		ok: false,
		reason: "watch_ipn_bus_disconnected",
	});

	// Re-activating after bus disconnect opens a fresh session and restores the route.
	await exposure.activate?.({ host: "127.0.0.1", port: 8787 });
	assert.ok(currentServeConfig.Foreground?.["sess-drop-2"]);
	assert.deepEqual(await exposure.checkHealth?.(), { ok: true });
	await exposure.close();
});

test("createTailscaleDirectExposure refreshTls rotates updated certs on interval and skips redundant fetches", async () => {
	let clock = 100_000;
	let certCalls = 0;
	let activeCert = { cert: TEST_CERT, key: TEST_KEY };
	const rotatedCert = {
		cert: `${TEST_CERT}\n`,
		key: `${TEST_KEY}\n`,
	};
	const localApi: LocalApiClient = {
		async status() {
			return {
				BackendState: "Running",
				Self: {
					DNSName: "rotate.tail123.ts.net.",
					TailscaleIPs: ["100.64.2.9"],
				},
			};
		},
		async whois() {
			return undefined;
		},
		async derpMap() {
			return {};
		},
		async ping() {
			return {};
		},
		async getServeConfig() {
			return {};
		},
		async setServeConfig() {},
		async getCertPair() {
			certCalls += 1;
			return activeCert;
		},
		async watchIpnBus() {
			throw new Error("unexpected watchIpnBus");
		},
	};

	const exposure = await createTailscaleDirectExposure({
		localApi,
		port: 8443,
		certCheckIntervalMs: 60_000,
		now: () => clock,
	});
	assert.equal(certCalls, 1);

	// Before check interval elapses: no LocalAPI call.
	assert.equal(await exposure.refreshTls?.(), undefined);
	assert.equal(certCalls, 1);

	// After check interval with unchanged cert: fetches once and returns undefined.
	clock += 60_000;
	assert.equal(await exposure.refreshTls?.(), undefined);
	assert.equal(certCalls, 2);

	// After check interval with rotated cert: updates exposure.tls and returns new pair.
	activeCert = rotatedCert;
	clock += 60_000;
	assert.deepEqual(await exposure.refreshTls?.(), rotatedCert);
	assert.equal(certCalls, 3);
	assert.deepEqual(exposure.tls, rotatedCert);
});

test("createTailscaleDirectExposure fetches TLS certs, exposes kernel peer resolver with caching, and supports HTTP opt-in", async () => {
	let whoisCalls = 0;
	let certCalls = 0;
	let clock = 10_000;

	const localApi: LocalApiClient = {
		async status() {
			return {
				BackendState: "Running",
				Self: {
					DNSName: "studio.tail123.ts.net.",
					TailscaleIPs: ["100.100.100.100", "100.64.2.5", "fd7a:115c:a1e0::5"],
				},
			};
		},
		async whois(addr) {
			whoisCalls += 1;
			if (addr.startsWith("100.64.9.9")) {
				return {
					stableId: "nPeer09",
					nodeKey: `nodekey:${"c".repeat(64)}`,
					tags: [],
					isTagged: false,
					dnsName: "worker.tail123.ts.net",
					userLogin: "bob@example.com",
					tailscaleIps: ["100.64.9.9"],
				};
			}
			return undefined;
		},
		async derpMap() {
			return {};
		},
		async ping() {
			return {};
		},
		async getServeConfig() {
			return {};
		},
		async setServeConfig() {},
		async getCertPair() {
			certCalls += 1;
			return { cert: TEST_CERT, key: TEST_KEY };
		},
		async watchIpnBus() {
			throw new Error("unexpected watchIpnBus");
		},
	};

	const httpsExposure = await createTailscaleDirectExposure({
		localApi,
		port: 8443,
	});
	assert.equal(httpsExposure.kind, "tailscale-direct");
	assert.equal(httpsExposure.bindHost, "100.64.2.5");
	assert.equal(
		httpsExposure.publicUrl?.href,
		"https://studio.tail123.ts.net:8443/",
	);
	assert.deepEqual(httpsExposure.tls, { cert: TEST_CERT, key: TEST_KEY });
	assert.equal(certCalls, 1);
	assert.equal(httpsExposure.peerIdentityResolver.channel, "kernel-tailnet");
	assert.equal(httpsExposure.peerIdentityResolver.trustable, true);
	assert.deepEqual(httpsExposure.allowedHosts, [
		"studio.tail123.ts.net",
		"100.64.2.5",
		"fd7a:115c:a1e0::5",
		"studio",
	]);

	// Kernel peer resolver caches positive lookups and skips loopback.
	const cachedResolver = createKernelTailnetPeerResolver(localApi, {
		cacheTtlMs: 5_000,
		now: () => clock,
	});
	assert.equal(await cachedResolver.resolve("127.0.0.1", 1234), undefined);
	assert.equal(
		await cachedResolver.resolve("100.100.100.100", 1234),
		undefined,
	);
	assert.equal(whoisCalls, 0);

	const first = await cachedResolver.resolve("::ffff:100.64.9.9", 40000);
	const second = await cachedResolver.resolve("100.64.9.9", 40001);
	assert.equal(first?.stableId, "nPeer09");
	assert.equal(second?.stableId, "nPeer09");
	assert.equal(whoisCalls, 1);

	clock += 5_001;
	const third = await cachedResolver.resolve("100.64.9.9", 40002);
	assert.equal(third?.stableId, "nPeer09");
	assert.equal(whoisCalls, 2);

	// Untrusted loopback resolver always returns undefined.
	const untrusted = createUntrustedLoopbackPeerResolver("loopback-direct");
	assert.equal(untrusted.trustable, false);
	assert.equal(await untrusted.resolve("100.64.9.9", 40000), undefined);

	// HTTP opt-in skips TLS cert fetch and honors preferIpv6.
	const httpExposure = await createTailscaleDirectExposure({
		localApi,
		port: 8787,
		allowTailnetHttp: true,
		preferIpv6: true,
	});
	assert.equal(httpExposure.bindHost, "fd7a:115c:a1e0::5");
	assert.equal(
		httpExposure.publicUrl?.href,
		"http://[fd7a:115c:a1e0::5]:8787/",
	);
	assert.equal(httpExposure.tls, undefined);
	assert.equal(certCalls, 1);
	assert.deepEqual(await httpExposure.checkHealth?.(), { ok: true });
	await httpExposure.close();
});

test("createTailscalePathProbe implements Hybrid Strategy P3: idle -> custom DERP 901 -> direct upgrade -> unreachable backoff", async () => {
	let clock = Date.parse("2026-12-15T10:00:00.000Z");
	let pingCalls = 0;
	let statusCalls = 0;

	let peerState: {
		Online: boolean;
		Active: boolean;
		CurAddr: string;
		Relay: string;
		PeerRelay: string;
	} = {
		Online: true,
		Active: false,
		CurAddr: "",
		Relay: "corp-hk",
		PeerRelay: "",
	};

	let pingBehavior: () => Promise<LocalApiPingResponse> = async () => ({
		IP: "100.64.8.8",
		DERPRegionID: 901,
		DERPRegionCode: "corp-hk",
		LatencySeconds: 0.042,
	});

	const derpMap: LocalApiDerpMap = {
		Regions: {
			"9": { RegionID: 9, RegionCode: "sin", RegionName: "Singapore" },
			"901": {
				RegionID: 901,
				RegionCode: "corp-hk",
				RegionName: "Corp HK Relay",
			},
		},
	};

	const localApi: Pick<LocalApiClient, "status" | "derpMap" | "ping"> = {
		async status() {
			statusCalls += 1;
			return {
				BackendState: "Running",
				Self: {
					DNSName: "self.tail123.ts.net.",
					TailscaleIPs: ["100.64.1.1"],
				},
				Peer: {
					peer1: {
						DNSName: "worker.tail123.ts.net.",
						TailscaleIPs: ["100.64.8.8"],
						...peerState,
					},
				},
			};
		},
		async derpMap() {
			return derpMap;
		},
		async ping() {
			pingCalls += 1;
			return pingBehavior();
		},
	};

	const changes: Array<{
		next: TailscalePathState;
		previous: TailscalePathState | undefined;
	}> = [];
	const probe = createTailscalePathProbe({
		localApi,
		targetHost: "worker.tail123.ts.net",
		statusCacheMs: 10_000,
		pingCacheMs: 30_000,
		initialBackoffMs: 30_000,
		maxBackoffMs: 120_000,
		now: () => clock,
		onPathChange: (next, previous) => changes.push({ next, previous }),
	});

	// 1. Passive idle peer with populated Relay MUST be classified as "idle", never "derp".
	const s1 = await probe.probe({ allowActivePing: false });
	assert.equal(s1.kind, "idle");
	assert.equal(s1.isCustomDerp, false);
	assert.equal(s1.probedVia, "status");
	assert.equal(pingCalls, 0);
	assert.equal(changes.length, 1);

	// Repeated identical passive probe emits NO duplicate callback and reuses status cache.
	clock += 2_000;
	const s1Repeat = await probe.probe({ allowActivePing: false });
	assert.equal(s1Repeat.kind, "idle");
	assert.equal(statusCalls, 1);
	assert.equal(changes.length, 1);

	// 2. Active peer on custom DERP 901 sets customDerpName and omits derpRegionCode.
	clock += 11_000;
	peerState = {
		Online: true,
		Active: true,
		CurAddr: "",
		Relay: "corp-hk",
		PeerRelay: "",
	};
	const s2 = await probe.probe({ allowActivePing: false });
	assert.equal(s2.kind, "derp");
	assert.equal(s2.derpRegionId, 901);
	assert.equal(s2.isCustomDerp, true);
	assert.equal(s2.customDerpName, "Corp HK Relay");
	assert.equal(s2.derpRegionCode, undefined);
	assert.equal(pingCalls, 0);
	assert.equal(changes.length, 2);

	// 3. Official DERP < 900 sets derpRegionCode and omits customDerpName.
	clock += 11_000;
	peerState.Relay = "sin";
	const s3 = await probe.probe({ allowActivePing: false });
	assert.equal(s3.kind, "derp");
	assert.equal(s3.derpRegionId, 9);
	assert.equal(s3.isCustomDerp, false);
	assert.equal(s3.derpRegionCode, "sin");
	assert.equal(s3.customDerpName, undefined);
	assert.equal(changes.length, 3);

	// 4. On-demand active ping upgrades DERP to direct with latencyMs.
	pingBehavior = async () => ({
		IP: "100.64.8.8",
		Endpoint: "203.0.113.5:41641",
		LatencySeconds: 0.0123,
	});
	const s4 = await probe.probe({ allowActivePing: true });
	assert.equal(s4.kind, "direct");
	assert.equal(s4.probedVia, "ping");
	assert.equal(s4.latencyMs, 12.3);
	assert.equal(pingCalls, 1);
	assert.equal(changes.length, 4);

	// Within pingCacheMs, repeated active probe reuses cached ping result without re-pinging.
	clock += 10_000;
	const s4Cached = await probe.probe({ allowActivePing: true });
	assert.equal(s4Cached.kind, "direct");
	assert.equal(pingCalls, 1);
	assert.equal(changes.length, 4);

	// 5. Ping failure triggers exponential backoff: 30s -> 60s.
	clock += 31_000;
	peerState = {
		Online: true,
		Active: false,
		CurAddr: "",
		Relay: "corp-hk",
		PeerRelay: "",
	};
	pingBehavior = async () => {
		throw new TailscaleLocalApiError(
			"daemon_error",
			"timeout waiting for pong",
		);
	};
	const s5 = await probe.probe({ allowActivePing: true });
	assert.equal(s5.kind, "idle");
	assert.equal(s5.probedVia, "status");
	assert.equal(pingCalls, 2);

	// 15s later (still inside 30s backoff) -> skips ping.
	clock += 15_000;
	await probe.probe({ allowActivePing: true, force: true });
	assert.equal(pingCalls, 2);

	// At +30s -> retries ping (2nd failure -> 60s backoff).
	clock += 15_000;
	await probe.probe({ allowActivePing: true });
	assert.equal(pingCalls, 3);

	// 45s later (inside 60s backoff) -> skips ping.
	clock += 45_000;
	await probe.probe({ allowActivePing: true });
	assert.equal(pingCalls, 3);

	// 6. Direct CurAddr in status resets backoff and NEVER pings!
	clock += 11_000;
	peerState = {
		Online: true,
		Active: true,
		CurAddr: "203.0.113.5:41641",
		Relay: "sin",
		PeerRelay: "",
	};
	const s6 = await probe.probe({ allowActivePing: true });
	assert.equal(s6.kind, "direct");
	assert.equal(s6.probedVia, "status");
	assert.equal(pingCalls, 3);

	// Because direct reset backoff, returning to idle allows immediate active ping again!
	clock += 11_000;
	peerState = {
		Online: true,
		Active: false,
		CurAddr: "",
		Relay: "corp-hk",
		PeerRelay: "",
	};
	pingBehavior = async () => ({
		IP: "100.64.8.8",
		DERPRegionID: 901,
		DERPRegionCode: "corp-hk",
		LatencySeconds: 0.05,
	});
	const s7 = await probe.probe({ allowActivePing: true });
	assert.equal(s7.kind, "derp");
	assert.equal(s7.derpRegionId, 901);
	assert.equal(s7.isCustomDerp, true);
	assert.equal(s7.customDerpName, "Corp HK Relay");
	assert.equal(s7.derpRegionCode, undefined);
	assert.equal(s7.probedVia, "ping");
	assert.equal(pingCalls, 4);

	// 7. Offline peer never pings.
	clock += 40_000;
	peerState = {
		Online: false,
		Active: false,
		CurAddr: "",
		Relay: "sin",
		PeerRelay: "",
	};
	const s8 = await probe.probe({ allowActivePing: true });
	assert.equal(s8.kind, "offline");
	assert.equal(pingCalls, 4);
});

test("createTailscalePathProbe aborts hanging pings after pingTimeoutMs and engages backoff", async () => {
	let clock = Date.parse("2026-12-15T11:00:00.000Z");
	let pingCalls = 0;
	let abortedSignals = 0;

	const probe = createTailscalePathProbe({
		localApi: {
			async status() {
				return {
					BackendState: "Running",
					Peer: {
						p1: {
							DNSName: "slow.tail123.ts.net.",
							TailscaleIPs: ["100.64.5.5"],
							Online: true,
							Active: false,
							CurAddr: "",
							Relay: "sin",
						},
					},
				};
			},
			async derpMap() {
				return {};
			},
			async ping(_ip, _type, signal) {
				pingCalls += 1;
				return new Promise<LocalApiPingResponse>((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() => {
							abortedSignals += 1;
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			},
		},
		targetHost: "100.64.5.5",
		pingTimeoutMs: 25,
		initialBackoffMs: 30_000,
		now: () => clock,
	});

	const first = await probe.probe({ allowActivePing: true });
	assert.equal(first.kind, "idle");
	assert.equal(first.probedVia, "status");
	assert.equal(pingCalls, 1);
	assert.equal(abortedSignals, 1);

	clock += 5_000;
	await probe.probe({ allowActivePing: true });
	assert.equal(pingCalls, 1);
});
