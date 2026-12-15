import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { TLSSocket } from "node:tls";
import { z } from "zod";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	createLocalApiClient,
	createUntrustedLoopbackPeerResolver,
	type TailscaleServeConfig,
} from "../runtime/tailscale/index.ts";
import { newToken } from "./modules/accounts/index.ts";
import { startServer } from "./start.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix = "pupa-ts-recovery-") => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const LogEntry = z.looseObject({ level: z.string(), event: z.string() });
type LogEntry = z.infer<typeof LogEntry>;

const generateSelfSignedCert = (
	dir: string,
	name: string,
	cn: string,
): { cert: string; key: string } => {
	const keyPath = join(dir, `${name}.key`);
	const certPath = join(dir, `${name}.crt`);
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-days",
			"1",
			"-subj",
			`/CN=${cn}`,
		],
		{ stdio: "ignore" },
	);
	return {
		cert: readFileSync(certPath, "utf8"),
		key: readFileSync(keyPath, "utf8"),
	};
};

const fetchPeerCertCn = async (
	baseUrl: string,
	hostHeader: string,
): Promise<{ status: number; cn: string | undefined }> =>
	new Promise((resolve, reject) => {
		const req = https.request(
			`${baseUrl}${paths.session}`,
			{
				rejectUnauthorized: false,
				agent: false,
				headers: {
					host: hostHeader,
					[contractHeader]: contractVersion.web,
				},
			},
			(res) => {
				const peerCert = (res.socket as TLSSocket).getPeerCertificate();
				res.resume();
				res.once("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						cn:
							typeof peerCert.subject?.CN === "string"
								? peerCert.subject.CN
								: undefined,
					}),
				);
			},
		);
		req.once("error", reject);
		req.end();
	});

test("Serve exposure automatically recovers Foreground route after watch-ipn-bus disconnect and still fails closed on Funnel", async (t) => {
	const dir = makeTempDir();
	let backendState = "Running";
	let serveConfig: TailscaleServeConfig = {};
	let sessionCounter = 0;
	const activeBusResponses = new Set<http.ServerResponse>();

	const mockServer = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://local-tailscaled.sock");
		if (req.method === "GET" && url.pathname === "/localapi/v0/status") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					BackendState: backendState,
					Self: {
						DNSName: "recover.tail1234.ts.net.",
						TailscaleIPs: ["100.64.0.21"],
					},
				}),
			);
			return;
		}
		if (req.method === "GET" && url.pathname === "/localapi/v0/serve-config") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(serveConfig));
			return;
		}
		if (req.method === "POST" && url.pathname === "/localapi/v0/serve-config") {
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				serveConfig = JSON.parse(body || "{}") as TailscaleServeConfig;
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			});
			return;
		}
		if (req.method === "GET" && url.pathname === "/localapi/v0/watch-ipn-bus") {
			sessionCounter += 1;
			const sessionId = `fg-recover-${sessionCounter}`;
			activeBusResponses.add(res);
			res.writeHead(200, { "content-type": "application/x-ndjson" });
			res.write(`${JSON.stringify({ SessionID: sessionId })}\n`);
			const cleanup = () => {
				if (!activeBusResponses.delete(res)) return;
				if (serveConfig.Foreground?.[sessionId] !== undefined) {
					const next: Record<string, TailscaleServeConfig> = {};
					for (const [k, v] of Object.entries(serveConfig.Foreground)) {
						if (k !== sessionId) next[k] = v;
					}
					if (Object.keys(next).length > 0) {
						serveConfig = { ...serveConfig, Foreground: next };
					} else {
						const { Foreground: _, ...rest } = serveConfig;
						serveConfig = rest;
					}
				}
			};
			req.on("close", cleanup);
			res.on("close", cleanup);
			return;
		}
		res.writeHead(404);
		res.end("not found");
	});
	await new Promise<void>((resolve) =>
		mockServer.listen(0, "127.0.0.1", resolve),
	);
	t.after(async () => {
		await new Promise<void>((resolve) => {
			mockServer.close(() => resolve());
			mockServer.closeAllConnections();
		});
	});

	const localApi = createLocalApiClient({
		kind: "http",
		host: "127.0.0.1",
		port: (mockServer.address() as AddressInfo).port,
	});
	const logged: LogEntry[] = [];
	const server = await startServer({
		dataDir: join(dir, "data"),
		port: 0,
		exposureHealthCheckMs: 40,
		mode: {
			kind: "local",
			person: { displayName: "Ana" },
			entryKey: newToken.entry(),
			tailscale: {
				mode: "serve",
				httpsPort: 443,
				localApi,
			},
			computer: {
				bindingDir: join(dir, "machine"),
				workspacesRoot: join(dir, "ws"),
				machineName: "recover",
				connect: async () => "stopped",
			},
		},
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => logged.push(LogEntry.parse(JSON.parse(line)))),
	});
	t.after(() => server.close());

	assert.ok(serveConfig.Foreground?.["fg-recover-1"]);

	// Simulate tailscaled restart: BackendState flips to Starting and watch-ipn-bus drops.
	backendState = "Starting";
	for (const res of [...activeBusResponses]) {
		res.end();
	}
	await sleep(80);
	assert.equal(Object.keys(serveConfig.Foreground ?? {}).length, 0);

	// tailscaled finishes restarting -> exposure automatically re-establishes Foreground route.
	backendState = "Running";
	const deadline = Date.now() + 3_000;
	while (
		Date.now() < deadline &&
		serveConfig.Foreground?.["fg-recover-2"] === undefined
	) {
		await sleep(25);
	}
	assert.ok(
		serveConfig.Foreground?.["fg-recover-2"],
		"Foreground Serve route must be re-established after watch-ipn-bus disconnect",
	);
	assert.equal(
		serveConfig.Foreground?.["fg-recover-2"]?.Web?.[
			"recover.tail1234.ts.net:443"
		]?.Handlers?.["/"]?.Proxy,
		server.url,
	);
	assert.ok(logged.some((e) => e.event === "tailscale.exposure.recovered"));

	// If Funnel is turned on while recovering from a second disconnect, it must fail closed.
	serveConfig = {
		...serveConfig,
		AllowFunnel: { "recover.tail1234.ts.net:443": true },
	};
	for (const res of [...activeBusResponses]) {
		res.end();
	}
	const funnelDeadline = Date.now() + 3_000;
	while (
		Date.now() < funnelDeadline &&
		!logged.some((e) => e.event === "tailscale.exposure.funnel_violation")
	) {
		await sleep(25);
	}
	assert.ok(
		logged.some((e) => e.event === "tailscale.exposure.funnel_violation"),
		"must fail closed when Funnel is active during recovery",
	);
	assert.equal(Object.keys(serveConfig.Foreground ?? {}).length, 0);
});

test("Direct HTTPS server hot-swaps renewed TLS certificates via setSecureContext", async (t) => {
	const dir = makeTempDir();
	const certV1 = generateSelfSignedCert(dir, "v1", "cert-v1.tail1234.ts.net");
	const certV2 = generateSelfSignedCert(dir, "v2", "cert-v2.tail1234.ts.net");

	let pendingRotation: { cert: string; key: string } | undefined;
	const logged: LogEntry[] = [];

	const server = await startServer({
		dataDir: join(dir, "tls-rotate"),
		port: 0,
		exposureHealthCheckMs: 40,
		mode: {
			kind: "local",
			person: { displayName: "TLS Rotator" },
			entryKey: newToken.entry(),
			computer: {
				bindingDir: join(dir, "tm"),
				workspacesRoot: join(dir, "tw"),
				machineName: "tls-rotate",
				connect: async () => "stopped",
			},
		},
		exposure: {
			kind: "tailscale-direct",
			bindHost: "127.0.0.1",
			publicUrl: new URL("https://tls-rotate.tail1234.ts.net"),
			allowedHosts: ["tls-rotate.tail1234.ts.net", "127.0.0.1"],
			peerIdentityResolver:
				createUntrustedLoopbackPeerResolver("loopback-direct"),
			tls: certV1,
			async refreshTls() {
				const next = pendingRotation;
				pendingRotation = undefined;
				return next;
			},
			close: async () => {},
		},
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => logged.push(LogEntry.parse(JSON.parse(line)))),
	});
	t.after(() => server.close());

	const before = await fetchPeerCertCn(
		server.url,
		"tls-rotate.tail1234.ts.net",
	);
	assert.equal(before.status, 200);
	assert.equal(before.cn, "cert-v1.tail1234.ts.net");

	// Trigger live certificate rotation.
	pendingRotation = certV2;
	const deadline = Date.now() + 3_000;
	while (
		Date.now() < deadline &&
		!logged.some((e) => e.event === "tailscale.exposure.tls_refreshed")
	) {
		await sleep(25);
	}
	assert.ok(
		logged.some((e) => e.event === "tailscale.exposure.tls_refreshed"),
		"must log tailscale.exposure.tls_refreshed",
	);

	const afterRotate = await fetchPeerCertCn(
		server.url,
		"tls-rotate.tail1234.ts.net",
	);
	assert.equal(afterRotate.status, 200);
	assert.equal(afterRotate.cn, "cert-v2.tail1234.ts.net");
});
