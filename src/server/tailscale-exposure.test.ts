import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { ApiError } from "../../packages/contract/src/errors.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	CreatedImageUpload,
	paths,
	Session,
} from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	createLocalApiClient,
	createUntrustedLoopbackPeerResolver,
	type LocalApiClient,
	type ServerExposure,
	TailscaleFunnelForbiddenError,
	type TailscaleServeConfig,
} from "../runtime/tailscale/index.ts";
import { entryUrl, newToken } from "./modules/accounts/index.ts";
import { startServer } from "./start.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import {
	clientFor,
	createDelivery,
	createMachine,
	expectError,
	json,
	password,
	sessionCookieOf,
	setupCodesIn,
	startPupa,
} from "./testing.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix = "pupa-ts-exposure-") => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const LogEntry = z.looseObject({ level: z.string(), event: z.string() });
type LogEntry = z.infer<typeof LogEntry>;

const createMockLocalApiHttpServer = async (options?: {
	dnsName?: string;
	tailscaleIps?: string[];
	initialServeConfig?: TailscaleServeConfig;
	socketPath?: string;
}) => {
	let serveConfig: TailscaleServeConfig = structuredClone(
		options?.initialServeConfig ?? {},
	);
	let sessionCounter = 0;
	const activeSessions = new Set<string>();

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://local-tailscaled.sock");
		if (req.method === "GET" && url.pathname === "/localapi/v0/status") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					BackendState: "Running",
					Self: {
						DNSName: options?.dnsName ?? "box.tail1234.ts.net.",
						TailscaleIPs: options?.tailscaleIps ?? [
							"100.64.0.2",
							"fd7a:115c:a1e0::2",
						],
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
			const sessionId = `fg-session-${sessionCounter}`;
			activeSessions.add(sessionId);
			res.writeHead(200, { "content-type": "application/x-ndjson" });
			res.write(`${JSON.stringify({ SessionID: sessionId })}\n`);
			const cleanup = () => {
				if (!activeSessions.delete(sessionId)) return;
				if (
					serveConfig.Foreground !== undefined &&
					Object.hasOwn(serveConfig.Foreground, sessionId)
				) {
					const nextForeground: Record<string, TailscaleServeConfig> = {};
					for (const [k, v] of Object.entries(serveConfig.Foreground)) {
						if (k !== sessionId) nextForeground[k] = v;
					}
					if (Object.keys(nextForeground).length > 0) {
						serveConfig = { ...serveConfig, Foreground: nextForeground };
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

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		if (options?.socketPath !== undefined) {
			server.listen(options.socketPath, resolve);
		} else {
			server.listen(0, "127.0.0.1", resolve);
		}
	});

	const localApi: LocalApiClient =
		options?.socketPath !== undefined
			? createLocalApiClient({ kind: "unix", socketPath: options.socketPath })
			: createLocalApiClient({
					kind: "http",
					host: "127.0.0.1",
					port: (server.address() as AddressInfo).port,
				});

	return {
		localApi,
		getServeConfig: () => structuredClone(serveConfig),
		setServeConfig: (next: TailscaleServeConfig) => {
			serveConfig = structuredClone(next);
		},
		activeSessionCount: () => activeSessions.size,
		close: async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
};

test("external Funnel detection fails closed at startup, during periodic runtime checks, and via Tailscale-Funnel-Request header", async (t) => {
	const dir = makeTempDir();
	const mock = await createMockLocalApiHttpServer({
		dnsName: "box.tail1234.ts.net.",
		initialServeConfig: {
			AllowFunnel: { "box.tail1234.ts.net:443": true },
		},
	});
	t.after(() => mock.close());

	// 1. Startup fails closed when Funnel is active.
	await assert.rejects(
		() =>
			startServer({
				dataDir: join(dir, "startup-fail"),
				port: 0,
				sharedStore: undefined,
				mode: {
					kind: "local",
					person: { displayName: "Ana" },
					entryKey: newToken.entry(),
					tailscale: {
						mode: "serve",
						httpsPort: 443,
						localApi: mock.localApi,
					},
					computer: {
						bindingDir: join(dir, "m1"),
						workspacesRoot: join(dir, "w1"),
						machineName: "box",
						connect: async () => "stopped",
					},
				},
				runners: { "claude-code": createScriptedRunner() },
			}),
		TailscaleFunnelForbiddenError,
	);

	// 2. Clean startup, then runtime Funnel header AND runtime Funnel config change.
	mock.setServeConfig({});
	const logged: LogEntry[] = [];
	const server = await startServer({
		dataDir: join(dir, "runtime"),
		port: 0,
		exposureHealthCheckMs: 40,
		mode: {
			kind: "local",
			person: { displayName: "Ana" },
			entryKey: newToken.entry(),
			tailscale: {
				mode: "serve",
				httpsPort: 443,
				localApi: mock.localApi,
			},
			computer: {
				bindingDir: join(dir, "m2"),
				workspacesRoot: join(dir, "w2"),
				machineName: "box",
				connect: async () => "stopped",
			},
		},
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => logged.push(LogEntry.parse(JSON.parse(line)))),
	});
	t.after(() => server.close());

	// Runtime HTTP header fails closed with 403.
	const funnelReq = await fetch(`${server.url}${paths.session}`, {
		headers: {
			[contractHeader]: contractVersion.web,
			"tailscale-funnel-request": "?1",
		},
	});
	assert.equal(funnelReq.status, 403);
	assert.equal(
		ApiError.parse(await funnelReq.json()).error.code,
		"forbidden_origin",
	);

	// Verify Foreground entry exists before Funnel breach.
	assert.equal(Object.keys(mock.getServeConfig().Foreground ?? {}).length, 1);

	// Flip Funnel on externally -> periodic check detects violation and closes exposure!
	mock.setServeConfig({
		...mock.getServeConfig(),
		AllowFunnel: { "box.tail1234.ts.net:443": true },
	});
	const deadline = Date.now() + 3000;
	while (
		Date.now() < deadline &&
		Object.keys(mock.getServeConfig().Foreground ?? {}).length > 0
	) {
		await sleep(30);
	}
	assert.equal(
		Object.keys(mock.getServeConfig().Foreground ?? {}).length,
		0,
		"Foreground Serve route must be revoked upon runtime Funnel violation",
	);
	assert.ok(
		logged.some((e) => e.event === "tailscale.exposure.funnel_violation"),
		"must log tailscale.exposure.funnel_violation",
	);
});

test("Foreground Serve exposure cleans up on graceful close() AND on abrupt child SIGKILL with zero residual routes", async (t) => {
	const dir = makeTempDir();
	const mock = await createMockLocalApiHttpServer({
		dnsName: "clean.tail1234.ts.net.",
	});
	t.after(() => mock.close());

	// 1. Graceful close() cleanup.
	const server = await startServer({
		dataDir: join(dir, "graceful"),
		port: 0,
		mode: {
			kind: "local",
			person: { displayName: "Ana" },
			entryKey: newToken.entry(),
			tailscale: {
				mode: "serve",
				httpsPort: 443,
				localApi: mock.localApi,
			},
			computer: {
				bindingDir: join(dir, "mg"),
				workspacesRoot: join(dir, "wg"),
				machineName: "clean",
				connect: async () => "stopped",
			},
		},
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger(() => {}),
	});
	assert.equal(server.publicUrl, "https://clean.tail1234.ts.net/");
	const activeCfg = mock.getServeConfig();
	const fgKeys = Object.keys(activeCfg.Foreground ?? {});
	assert.equal(fgKeys.length, 1);
	const sessionEntry = activeCfg.Foreground?.[fgKeys[0] ?? ""];
	assert.equal(
		sessionEntry?.Web?.["clean.tail1234.ts.net:443"]?.Handlers?.["/"]?.Proxy,
		server.url,
	);
	await server.close();
	assert.equal(
		Object.keys(mock.getServeConfig().Foreground ?? {}).length,
		0,
		"graceful close() must remove Foreground Serve entry",
	);

	// 2. Abrupt SIGKILL child process test against a real Unix socket mock LocalAPI.
	const socketPath = join(dir, "tailscaled.sock");
	const unixMock = await createMockLocalApiHttpServer({
		dnsName: "crash.tail1234.ts.net.",
		socketPath,
	});
	t.after(() => unixMock.close());

	const childScript = `
		import { join } from "node:path";
		import { createLogger } from "./src/runtime/log.ts";
		import { createScriptedRunner } from "./src/runtime/runners/scripted.ts";
		import { newToken } from "./src/server/modules/accounts/index.ts";
		import { startServer } from "./src/server/start.ts";

		const dir = process.env.TEST_CHILD_DIR;
		const server = await startServer({
			dataDir: join(dir, "data"),
			port: 0,
			mode: {
				kind: "local",
				person: { displayName: "Crash Test" },
				entryKey: newToken.entry(),
				tailscale: { mode: "serve", httpsPort: 443 },
				computer: {
					bindingDir: join(dir, "machine"),
					workspacesRoot: join(dir, "ws"),
					machineName: "crash",
					connect: async () => "stopped",
				},
			},
			runners: { "claude-code": createScriptedRunner() },
			log: createLogger(() => {}),
		});
		process.stdout.write("READY:" + server.publicUrl + "\\n");
	`;

	const child = spawn(
		process.execPath,
		["--input-type=module", "-e", childScript],
		{
			cwd: process.cwd(),
			env: {
				...process.env,
				TAILSCALE_SOCKET: socketPath,
				TEST_CHILD_DIR: join(dir, "child"),
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	t.after(() => {
		if (!child.killed) child.kill("SIGKILL");
	});

	let stdout = "";
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`Child timed out. stderr=${stderr}`)),
			10_000,
		);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
			if (stdout.includes("READY:https://crash.tail1234.ts.net/")) {
				clearTimeout(timer);
				resolve();
			}
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`Child exited early (${code}). stderr=${stderr}`));
		});
	});

	assert.equal(
		Object.keys(unixMock.getServeConfig().Foreground ?? {}).length,
		1,
		"child process must register Foreground Serve route over Unix LocalAPI",
	);
	assert.equal(unixMock.activeSessionCount(), 1);

	const exited = new Promise<void>((resolve) =>
		child.once("exit", () => resolve()),
	);
	child.kill("SIGKILL");
	await exited;

	const deadline = Date.now() + 3000;
	while (
		Date.now() < deadline &&
		Object.keys(unixMock.getServeConfig().Foreground ?? {}).length > 0
	) {
		await sleep(25);
	}
	assert.equal(
		Object.keys(unixMock.getServeConfig().Foreground ?? {}).length,
		0,
		"SIGKILL must leave zero residual Foreground Serve routes after watch-ipn-bus socket closes",
	);
	assert.equal(unixMock.activeSessionCount(), 0);
});

test("pure Tailnet end-to-end loop: setupCode, Secure vs opt-in HTTP cookies, /object-transfer URLs, local remoteMachines, and direct HTTPS TLS", async (t) => {
	const dir = makeTempDir();
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);

	// 1. Shared mode over Tailscale HTTPS: setupCode, Secure cookie, Tailnet /object-transfer URL.
	const httpsExposure: ServerExposure = {
		kind: "tailscale-serve",
		bindHost: "127.0.0.1",
		publicUrl: new URL("https://team.tail1234.ts.net"),
		allowedHosts: ["team.tail1234.ts.net", "100.64.0.5"],
		peerIdentityResolver: createUntrustedLoopbackPeerResolver("loopback-proxy"),
		close: async () => {},
	};
	const sharedHttps = await startPupa({
		dataDir: join(dir, "shared-https"),
		sharedStore: await openSqliteStore(join(dir, "shared-https.sqlite")),
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			exposure: httpsExposure,
		},
	});
	t.after(() => sharedHttps.close());

	const setupCodes = setupCodesIn(sharedHttps.logged);
	assert.equal(setupCodes.length, 1);
	const anonSession = Session.parse(
		await json(
			await sharedHttps.app.request(
				`https://team.tail1234.ts.net${paths.session}`,
				{
					headers: { [contractHeader]: contractVersion.web },
				},
			),
		),
	);
	assert.deepEqual(anonSession, {
		state: "setup",
		needsCode: true,
		orgSignup: false,
	});

	const setupRes = await sharedHttps.app.request(
		`https://team.tail1234.ts.net${paths.setup}`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://team.tail1234.ts.net",
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({
				email: "ana@example.com",
				displayName: "Ana",
				password,
				code: setupCodes[0],
			}),
		},
	);
	assert.equal(setupRes.status, 201);
	assert.ok(
		(setupRes.headers.get("set-cookie") ?? "").includes("Secure"),
		"HTTPS Tailnet session cookie must include Secure",
	);
	const cookie = sessionCookieOf(setupRes);
	const ana = clientFor(sharedHttps.app, cookie);
	const delivery = await createDelivery(ana, { title: "Pure Tailnet Assets" });
	const claimRes = await ana.post(paths.createImageUpload(delivery.id), {
		name: "pixel.png",
		mediaType: "image/png",
		bytes: png.byteLength,
	});
	assert.equal(claimRes.status, 201);
	const claim = CreatedImageUpload.parse(await json(claimRes));
	assert.ok(
		claim.upload.url.startsWith(
			"https://team.tail1234.ts.net/object-transfer/",
		),
		`expected Tailnet /object-transfer URL, got ${claim.upload.url}`,
	);
	const putRes = await sharedHttps.app.request(claim.upload.url, {
		method: claim.upload.method,
		headers: claim.upload.headers,
		body: png,
	});
	assert.ok(
		putRes.ok,
		`expected successful PUT to /object-transfer, got ${putRes.status}`,
	);

	// 2. Shared mode over opt-in Tailnet HTTP: warns server.tailnet_http_without_tls and omits Secure cookie.
	const httpExposure: ServerExposure = {
		kind: "tailscale-direct",
		bindHost: "127.0.0.1",
		publicUrl: new URL("http://100.64.0.9:8787"),
		allowedHosts: ["100.64.0.9"],
		peerIdentityResolver:
			createUntrustedLoopbackPeerResolver("loopback-direct"),
		close: async () => {},
	};
	const sharedHttp = await startPupa({
		dataDir: join(dir, "shared-http"),
		sharedStore: await openSqliteStore(join(dir, "shared-http.sqlite")),
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			exposure: httpExposure,
		},
	});
	t.after(() => sharedHttp.close());
	assert.ok(
		sharedHttp.logged.some(
			(e) => e.event === "server.tailnet_http_without_tls",
		),
		"must warn when serving Tailnet over HTTP without TLS",
	);
	const [httpCode] = setupCodesIn(sharedHttp.logged);
	assert.ok(httpCode);
	const httpSetupRes = await sharedHttp.app.request(
		`http://100.64.0.9:8787${paths.setup}`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "http://100.64.0.9:8787",
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({
				email: "bo@example.com",
				displayName: "Bo",
				password,
				code: httpCode,
			}),
		},
	);
	assert.equal(httpSetupRes.status, 201);
	assert.equal(
		(httpSetupRes.headers.get("set-cookie") ?? "").includes("Secure"),
		false,
		"opt-in HTTP Tailnet cookie must omit Secure",
	);

	// 3. Local mode WITH Tailscale overlay mounts createMachine, sets remoteMachines: true, and presigns Tailnet /object-transfer URLs.
	const localKey = newToken.entry();
	const localExposure: ServerExposure = {
		kind: "tailscale-serve",
		bindHost: "127.0.0.1",
		publicUrl: new URL("https://laptop.tail1234.ts.net"),
		allowedHosts: ["laptop.tail1234.ts.net", "100.64.0.7"],
		peerIdentityResolver: createUntrustedLoopbackPeerResolver("loopback-proxy"),
		close: async () => {},
	};
	const localTailnet = await startPupa({
		dataDir: join(dir, "local-ts"),
		mode: {
			kind: "local",
			person: { displayName: "Ana Lima" },
			entryKey: localKey,
			exposure: localExposure,
			computer: {
				bindingDir: join(dir, "lm"),
				workspacesRoot: join(dir, "lw"),
				machineName: "laptop",
				connect: async () => "stopped",
			},
		},
	});
	t.after(() => localTailnet.close());

	const entry = new URL(entryUrl("https://laptop.tail1234.ts.net", localKey));
	const entered = await localTailnet.app.request(
		`https://laptop.tail1234.ts.net${entry.pathname}${entry.search}`,
	);
	assert.equal(entered.status, 302);
	const localCookie = sessionCookieOf(entered);
	const localClient = clientFor(localTailnet.app, localCookie);

	const localSession = Session.parse(
		await json(await localClient.get(paths.session)),
	);
	assert.equal(localSession.state, "signed-in");
	if (localSession.state === "signed-in") {
		assert.equal(localSession.mode, "local");
		assert.equal(localSession.remoteMachines, true);
	}

	const remoteMachine = await createMachine(localClient, "office-gpu");
	assert.equal(remoteMachine.machine.name, "office-gpu");
	const localDelivery = await createDelivery(localClient, {
		title: "Local Tailnet Delivery",
	});
	const localClaim = CreatedImageUpload.parse(
		await json(
			await localClient.post(paths.createImageUpload(localDelivery.id), {
				name: "dot.png",
				mediaType: "image/png",
				bytes: png.byteLength,
			}),
		),
	);
	assert.ok(
		localClaim.upload.url.startsWith(
			"https://laptop.tail1234.ts.net/object-transfer/",
		),
	);

	// 4. Plain local mode WITHOUT Tailscale keeps remoteMachines absent and POST /api/machines 404.
	const plainKey = newToken.entry();
	const plainLocal = await startPupa({
		dataDir: join(dir, "local-plain"),
		mode: {
			kind: "local",
			person: { displayName: "Ana Lima" },
			entryKey: plainKey,
			computer: {
				bindingDir: join(dir, "pm"),
				workspacesRoot: join(dir, "pw"),
				machineName: "laptop",
				connect: async () => "stopped",
			},
		},
	});
	t.after(() => plainLocal.close());
	const plainEntry = new URL(entryUrl("http://127.0.0.1", plainKey));
	const plainEntered = await plainLocal.app.request(
		`${plainEntry.pathname}${plainEntry.search}`,
	);
	const plainClient = clientFor(plainLocal.app, sessionCookieOf(plainEntered));
	const plainSession = Session.parse(
		await json(await plainClient.get(paths.session)),
	);
	assert.equal(plainSession.state, "signed-in");
	if (plainSession.state === "signed-in") {
		assert.equal(plainSession.remoteMachines, undefined);
	}
	await expectError(
		await plainClient.post(paths.machines, { name: "nope" }),
		404,
		"not_found",
	);

	// 5. Direct HTTPS TLS listener via startServer({ exposure: { tls } }).
	const keyPath = join(dir, "test.key");
	const certPath = join(dir, "test.crt");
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
			"/CN=127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	const tlsServer = await startServer({
		dataDir: join(dir, "tls-direct"),
		port: 0,
		mode: {
			kind: "local",
			person: { displayName: "TLS User" },
			entryKey: newToken.entry(),
			computer: {
				bindingDir: join(dir, "tm"),
				workspacesRoot: join(dir, "tw"),
				machineName: "tls-box",
				connect: async () => "stopped",
			},
		},
		exposure: {
			kind: "tailscale-direct",
			bindHost: "127.0.0.1",
			publicUrl: new URL("https://tls-box.tail1234.ts.net"),
			allowedHosts: ["tls-box.tail1234.ts.net", "127.0.0.1"],
			peerIdentityResolver:
				createUntrustedLoopbackPeerResolver("loopback-direct"),
			tls: {
				cert: readFileSync(certPath, "utf8"),
				key: readFileSync(keyPath, "utf8"),
			},
			close: async () => {},
		},
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger(() => {}),
	});
	t.after(() => tlsServer.close());
	assert.match(tlsServer.url, /^https:\/\/127\.0\.0\.1:\d+$/);

	const tlsResponse = await new Promise<{ status: number; body: string }>(
		(resolve, reject) => {
			const req = https.request(
				`${tlsServer.url}${paths.session}`,
				{
					rejectUnauthorized: false,
					headers: {
						host: "tls-box.tail1234.ts.net",
						[contractHeader]: contractVersion.web,
					},
				},
				(res) => {
					let data = "";
					res.setEncoding("utf8");
					res.on("data", (c) => {
						data += c;
					});
					res.on("end", () =>
						resolve({ status: res.statusCode ?? 0, body: data }),
					);
				},
			);
			req.on("error", reject);
			req.end();
		},
	);
	assert.equal(tlsResponse.status, 200);
	const tlsSession = Session.parse(JSON.parse(tlsResponse.body));
	assert.equal(tlsSession.state, "anonymous");
	if (tlsSession.state === "anonymous") {
		assert.equal(tlsSession.remoteMachines, true);
	}
});
