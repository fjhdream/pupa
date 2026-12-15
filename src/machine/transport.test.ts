import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { newId, type RunId } from "../../packages/contract/src/ids.ts";
import {
	type MachineHeartbeatRequest,
	type MachineHeartbeatResponse,
	type MachineJob,
	MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	Sha256,
	type WorkspaceManifest,
} from "../../packages/contract/src/workspaces.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import type {
	TailscalePathProbe,
	TailscalePathState,
} from "../runtime/tailscale/index.ts";
import { executionWorkspace } from "../runtime/workspace.ts";
import { openSqliteStore } from "../server/store-sqlite.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	eventually,
	finishedRuns,
	listen,
	outcomeOf,
	queuedRunIds,
	quietLog,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../server/testing.ts";
import { createMachineDiagnostics } from "./diagnostics.ts";
import {
	machinesOf,
	refuseOnServer,
	waitUntil,
} from "./machine-test-helpers.ts";
import { MachineInvalidServerUrlError, runMachine } from "./run-machine.ts";
import {
	createFetchMachineTransport,
	createPooledMachineTransport,
	defaultMachineTimeouts,
	isRetryableTransportError,
	MachineTransportNetworkError,
	MachineTransportTimeoutError,
} from "./transport.ts";
import { classifyMachineSyncError, pullRemoteDesk } from "./workspace-sync.ts";

const machineEntry = fileURLToPath(new URL("./main.ts", import.meta.url));

const sha256Of = (value: string | Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(value).digest("hex"));

type DerpImpairment = Readonly<{
	rttMs: number;
	jitterMs: number;
	mtuBytes: number;
}>;

type ProxiedPair = {
	readonly id: number;
	readonly client: net.Socket;
	readonly upstream: net.Socket;
	frozen: boolean;
	freezeUpstreamAfterBytes: number | undefined;
	upstreamBytesSent: number;
	clientToUpstreamTail: Promise<void>;
	upstreamToClientTail: Promise<void>;
};

const createFaultTcpProxy = async (targetPort: number) => {
	const pairs = new Set<ProxiedPair>();
	let nextId = 0;
	let totalConnections = 0;
	let blackholeActive = false;
	let impairment: DerpImpairment | undefined;
	let nextFreezeBodyAfterBytes: number | undefined;
	const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

	const schedule = (ms: number): Promise<void> =>
		new Promise((resolve) => {
			const timer = setTimeout(() => {
				pendingTimers.delete(timer);
				resolve();
			}, ms);
			pendingTimers.add(timer);
		});

	const forwardChunk = async (
		pair: ProxiedPair,
		dest: net.Socket,
		chunk: Buffer,
		isUpstreamToClient: boolean,
	) => {
		if (pair.frozen || dest.destroyed) return;
		const activeImpairment = impairment;
		const mtu = activeImpairment?.mtuBytes ?? chunk.length;
		const halfRtt =
			activeImpairment === undefined ? 0 : activeImpairment.rttMs / 2;
		const jitter = activeImpairment?.jitterMs ?? 0;

		for (let offset = 0; offset < chunk.length; offset += Math.max(1, mtu)) {
			if (pair.frozen || dest.destroyed) return;
			const slice = chunk.subarray(
				offset,
				Math.min(chunk.length, offset + Math.max(1, mtu)),
			);

			if (halfRtt > 0 || jitter > 0) {
				const extra = jitter > 0 ? Math.floor(Math.random() * jitter) : 0;
				await schedule(Math.max(1, Math.round(halfRtt + extra)));
			}
			if (pair.frozen || dest.destroyed) return;

			if (isUpstreamToClient && pair.freezeUpstreamAfterBytes !== undefined) {
				const remaining =
					pair.freezeUpstreamAfterBytes - pair.upstreamBytesSent;
				if (remaining <= 0) {
					pair.frozen = true;
					return;
				}
				if (slice.length >= remaining) {
					dest.write(slice.subarray(0, remaining));
					pair.upstreamBytesSent += remaining;
					pair.frozen = true;
					return;
				}
				dest.write(slice);
				pair.upstreamBytesSent += slice.length;
				continue;
			}

			dest.write(slice);
		}
	};

	const server = net.createServer((client) => {
		totalConnections += 1;
		const id = ++nextId;
		const upstream = net.createConnection({
			host: "127.0.0.1",
			port: targetPort,
		});
		const pair: ProxiedPair = {
			id,
			client,
			upstream,
			frozen: blackholeActive,
			freezeUpstreamAfterBytes:
				!blackholeActive && nextFreezeBodyAfterBytes !== undefined
					? nextFreezeBodyAfterBytes
					: undefined,
			upstreamBytesSent: 0,
			clientToUpstreamTail: Promise.resolve(),
			upstreamToClientTail: Promise.resolve(),
		};
		if (pair.freezeUpstreamAfterBytes !== undefined) {
			nextFreezeBodyAfterBytes = undefined;
		}
		pairs.add(pair);

		client.on("data", (chunk) => {
			if (pair.frozen) return;
			const copy = Buffer.from(chunk);
			pair.clientToUpstreamTail = pair.clientToUpstreamTail.then(() =>
				forwardChunk(pair, upstream, copy, false),
			);
		});

		upstream.on("data", (chunk) => {
			if (pair.frozen) return;
			const copy = Buffer.from(chunk);
			pair.upstreamToClientTail = pair.upstreamToClientTail.then(() =>
				forwardChunk(pair, client, copy, true),
			);
		});

		client.on("end", () => {
			if (pair.frozen) return;
			pair.clientToUpstreamTail = pair.clientToUpstreamTail.then(() => {
				if (!pair.frozen && !upstream.destroyed) upstream.end();
			});
		});

		upstream.on("end", () => {
			if (pair.frozen) return;
			pair.upstreamToClientTail = pair.upstreamToClientTail.then(() => {
				if (!pair.frozen && !client.destroyed) client.end();
			});
		});

		const cleanup = () => {
			pairs.delete(pair);
			if (!pair.frozen) {
				if (!client.destroyed) client.destroy();
				if (!upstream.destroyed) upstream.destroy();
			}
		};
		client.on("error", () => cleanup());
		upstream.on("error", () => cleanup());
		client.on("close", () => {
			pairs.delete(pair);
			if (!upstream.destroyed) upstream.destroy();
		});
		upstream.on("close", () => {
			if (!pair.frozen && !client.destroyed) client.destroy();
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");

	return {
		port: address.port,
		url: `http://127.0.0.1:${address.port}`,
		totalConnections: () => totalConnections,
		freezeExistingSockets: () => {
			for (const pair of pairs) {
				pair.frozen = true;
			}
		},
		startBlackhole: () => {
			blackholeActive = true;
			for (const pair of pairs) {
				pair.frozen = true;
			}
		},
		stopBlackhole: (options?: { keepOldSocketsFrozen?: boolean }) => {
			blackholeActive = false;
			if (options?.keepOldSocketsFrozen === false) {
				for (const pair of pairs) {
					pair.frozen = false;
				}
			}
		},
		freezeNextResponseAfterBytes: (bytes: number) => {
			nextFreezeBodyAfterBytes = bytes;
		},
		setDerpImpairment: (next: DerpImpairment | undefined) => {
			impairment = next;
		},
		close: async () => {
			for (const timer of pendingTimers) clearTimeout(timer);
			pendingTimers.clear();
			for (const pair of pairs) {
				pair.frozen = false;
				pair.client.destroy();
				pair.upstream.destroy();
			}
			pairs.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
};

const listenHttp = async (handler: http.RequestListener) => {
	const server = http.createServer(handler);
	server.keepAliveTimeout = 60_000;
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	return {
		port: address.port,
		url: `http://127.0.0.1:${address.port}`,
		close: async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
};

const readBodyJson = async (req: http.IncomingMessage): Promise<unknown> => {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	const text = Buffer.concat(chunks).toString("utf8");
	return text === "" ? undefined : JSON.parse(text);
};

test("5-9s roaming blackhole recovers via pool eviction and fast heartbeat-retry without expiring 12s lease or killing job", {
	timeout: 30_000,
}, async (t) => {
	const leaseTtlMs = 12_000;
	const token = MachineToken.parse(`pmt_${"r".repeat(43)}`);
	const runId = newId.run();
	const workspaceId = newId.workspace();

	let activeConnectionId: string | undefined;
	let registerCount = 0;
	let postRegisterHeartbeats = 0;
	let lastHeartbeatAt = 0;
	let maxHeartbeatGapMs = 0;
	let leaseExpired = false;
	let jobDispatched = false;
	let resultDelivered = false;
	const pullResolvers = new Set<() => void>();

	const backend = await listenHttp(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const now = Date.now();

		if (req.method === "POST" && url.pathname === machinePaths.heartbeat) {
			const body = (await readBodyJson(req)) as MachineHeartbeatRequest;
			if (lastHeartbeatAt > 0) {
				const gap = now - lastHeartbeatAt;
				maxHeartbeatGapMs = Math.max(maxHeartbeatGapMs, gap);
				if (gap > leaseTtlMs) leaseExpired = true;
			}
			lastHeartbeatAt = now;
			if (body.register) {
				registerCount += 1;
				activeConnectionId = body.connectionId;
			} else {
				postRegisterHeartbeats += 1;
			}
			const keepRunIds: RunId[] = (body.runs ?? []).map((r) => r.runId);
			const reply: MachineHeartbeatResponse = {
				replaced: false,
				hurry: false,
				leaseTtlMs,
				keepRunIds,
				abortRunIds: [],
			};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(reply));
			return;
		}

		if (req.method === "POST" && url.pathname === machinePaths.pull) {
			const body = (await readBodyJson(req)) as {
				connectionId: string;
				freeSlots: number;
				waitMs: number;
			};
			if (!jobDispatched && body.freeSlots > 0) {
				jobDispatched = true;
				const job: MachineJob = {
					runId,
					prompt: "Long task surviving roaming drop",
					systemPrompt: "",
					workspace: {
						id: workspaceId,
						backing: { kind: "remote-desk" },
						syncMode: "manual",
						pullBeforeRun: false,
						pushAfterRun: false,
						remoteRevision: 0,
						artifacts: [],
					},
					agent: {
						runner: "claude-code",
						model: "claude-haiku-5-5",
						permissions: defaultClaudePermissions,
					},
					epoch: 1,
				};
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						replaced: false,
						jobs: [job],
						abortRunIds: [],
						syncTasks: [],
					}),
				);
				return;
			}

			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					pullResolvers.delete(done);
					resolve();
				};
				const timer = setTimeout(done, Math.min(body.waitMs, 4_000));
				pullResolvers.add(done);
				req.once("close", done);
			});
			if (res.writableEnded || res.destroyed) return;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					replaced: false,
					jobs: [],
					abortRunIds: [],
					syncTasks: [],
				}),
			);
			return;
		}

		if (req.method === "POST" && url.pathname === machinePaths.result(runId)) {
			await readBodyJson(req);
			resultDelivered = true;
			res.writeHead(204);
			res.end();
			return;
		}

		if (req.method === "POST" && url.pathname === machinePaths.hurry) {
			await readBodyJson(req);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ hurry: false }));
			return;
		}

		res.writeHead(204);
		res.end();
	});

	const proxy = await createFaultTcpProxy(backend.port);
	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		for (const wake of pullResolvers) wake();
		await running?.catch(() => {});
		await proxy.close();
		await backend.close();
	});

	const workspacesRoot = tempDir();
	const diagnostics = createMachineDiagnostics({
		mountCount: 0,
		workspaceRoots: [workspacesRoot],
	});

	let jobStarted = false;
	let jobAborted = false;
	let releaseJob = () => {};
	const jobGate = new Promise<void>((resolve) => {
		releaseJob = resolve;
	});

	// Uses EXACT default calibrated timeouts (no timeout overrides!).
	running = runMachine({
		serverUrl: proxy.url,
		token,
		workspacesRoot,
		runners: {
			"claude-code": async ({ signal }) => {
				jobStarted = true;
				signal.addEventListener(
					"abort",
					() => {
						jobAborted = true;
					},
					{ once: true },
				);
				await Promise.race([
					jobGate,
					new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => resolve(), { once: true });
					}),
				]);
				return { reply: "Survived 6s roaming blackhole!" };
			},
		},
		log: quietLog,
		diagnostics,
		signal: stopping.signal,
		probe: async () => readyReport(),
		childrenDir: workspacesRoot,
	});
	running.catch(() => {});

	await waitUntil(
		() =>
			jobStarted &&
			postRegisterHeartbeats >= 2 &&
			activeConnectionId !== undefined,
		"job started and steady-state keep-alive heartbeats established",
		12_000,
	);

	// Inject a real 6.0s roaming blackhole (within 5-9s window, pre-blackhole sockets stay frozen half-open).
	const heartbeatsBeforeDrop = postRegisterHeartbeats;
	proxy.startBlackhole();
	await sleep(6_000);
	proxy.stopBlackhole({ keepOldSocketsFrozen: true });

	await waitUntil(
		() => postRegisterHeartbeats > heartbeatsBeforeDrop,
		"heartbeat recovered on fresh socket after roaming blackhole",
		10_000,
	);

	releaseJob();
	await waitUntil(
		() => resultDelivered,
		"running job delivered result after roaming recovery",
		10_000,
	);

	assert.equal(
		leaseExpired,
		false,
		`lease expired (max gap ${maxHeartbeatGapMs}ms)`,
	);
	assert.ok(
		maxHeartbeatGapMs < leaseTtlMs,
		`expected heartbeat gap < ${leaseTtlMs}ms, got ${maxHeartbeatGapMs}ms`,
	);
	assert.equal(
		jobAborted,
		false,
		"running job must not be aborted during roaming drop",
	);
	assert.ok(
		registerCount >= 1 && registerCount <= 2,
		`expected single recovery at most across roaming drop, got registerCount=${registerCount}`,
	);

	const snap = diagnostics.hub.captureSync({
		fault: {
			kind: "machine_lease",
			visibility: "silent",
			faultClass: "system",
			code: "heartbeat_expired",
			surfaceMessage: "Roaming check",
			primarySlice: "machine_runs",
		},
	});
	assert.ok(
		(snap.raw.slices.transport?.poolResetCount as number) >= 1,
		"expected transport pool reset to be recorded",
	);
});

test("in-session heartbeat timeout evicts frozen pool and recovers on heartbeat-retry without dropping the session", {
	timeout: 15_000,
}, async (t) => {
	const leaseTtlMs = 2_400;
	const token = MachineToken.parse(`pmt_${"h".repeat(43)}`);
	let registerCount = 0;
	let steadyHeartbeats = 0;
	const pullResolvers = new Set<() => void>();

	const backend = await listenHttp(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method === "POST" && url.pathname === machinePaths.heartbeat) {
			const body = (await readBodyJson(req)) as MachineHeartbeatRequest;
			if (body.register) {
				registerCount += 1;
			} else if (body.programs === undefined) {
				steadyHeartbeats += 1;
			}
			const reply: MachineHeartbeatResponse = {
				replaced: false,
				hurry: false,
				leaseTtlMs,
				keepRunIds: [],
				abortRunIds: [],
			};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(reply));
			return;
		}
		if (req.method === "POST" && url.pathname === machinePaths.pull) {
			const body = (await readBodyJson(req)) as { waitMs: number };
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					pullResolvers.delete(done);
					resolve();
				};
				const timer = setTimeout(done, Math.min(body.waitMs, 4_000));
				pullResolvers.add(done);
				req.once("close", done);
			});
			if (res.writableEnded || res.destroyed) return;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					replaced: false,
					jobs: [],
					abortRunIds: [],
					syncTasks: [],
				}),
			);
			return;
		}
		res.writeHead(204);
		res.end();
	});

	const proxy = await createFaultTcpProxy(backend.port);
	const resetReasons: string[] = [];
	const transport = createPooledMachineTransport({
		timeouts: {
			heartbeat: { connectMs: 250, headersMs: 300, totalMs: 300 },
			"heartbeat-retry": { connectMs: 250, headersMs: 400, totalMs: 400 },
			pull: { connectMs: 250, headersMs: 5_000, totalMs: 6_000 },
		},
		onPoolReset: (reason) => {
			resetReasons.push(reason);
		},
	});
	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		for (const wake of pullResolvers) wake();
		await running?.catch(() => {});
		await transport.close();
		await proxy.close();
		await backend.close();
	});

	const workspacesRoot = tempDir();
	running = runMachine({
		serverUrl: proxy.url,
		token,
		workspacesRoot,
		runners: { "claude-code": createScriptedRunner() },
		log: quietLog,
		signal: stopping.signal,
		probe: async () => readyReport(),
		transport,
		childrenDir: workspacesRoot,
	});
	running.catch(() => {});

	await waitUntil(
		() => steadyHeartbeats >= 1,
		"first steady-state heartbeat completed",
		5_000,
	);

	// Freeze all existing warm keep-alive sockets (heartbeat + pull sockets).
	// Heartbeat (300ms) times out well before pull (5000ms), triggers resetPool("heartbeat_failed"),
	// and recovers on heartbeat-retry while keeping registerCount === 1.
	const before = steadyHeartbeats;
	proxy.freezeExistingSockets();

	await waitUntil(
		() => steadyHeartbeats >= before + 2,
		"in-session heartbeat recovered after pool eviction",
		6_000,
	);

	assert.equal(
		registerCount,
		1,
		"session must stay alive without re-registering",
	);
	assert.ok(
		resetReasons.includes("heartbeat_failed"),
		`expected heartbeat_failed pool reset, got ${JSON.stringify(resetReasons)}`,
	);
});

test("half-open zombie keep-alive sockets trigger pool eviction on first timeout and immediately succeed on fresh socket", async (t) => {
	let requestCount = 0;
	const backend = await listenHttp((_req, res) => {
		requestCount += 1;
		const id = requestCount;
		setTimeout(() => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, id }));
		}, 40);
	});
	const proxy = await createFaultTcpProxy(backend.port);
	const poolResets: string[] = [];
	const transport = createPooledMachineTransport({
		timeouts: {
			"control-post": {
				connectMs: 300,
				headersMs: 350,
				totalMs: 500,
			},
		},
		onPoolReset: (reason) => {
			poolResets.push(reason);
		},
	});
	t.after(async () => {
		await transport.close();
		await proxy.close();
		await backend.close();
	});

	// Warm 3 concurrent pooled keep-alive sockets.
	const warmResponses = await Promise.all([
		transport.fetch(`${proxy.url}/warm-1`, { requestClass: "control-post" }),
		transport.fetch(`${proxy.url}/warm-2`, { requestClass: "control-post" }),
		transport.fetch(`${proxy.url}/warm-3`, { requestClass: "control-post" }),
	]);
	for (const r of warmResponses) {
		assert.equal(r.status, 200);
		await r.json();
	}
	assert.equal(
		proxy.totalConnections(),
		3,
		"expected 3 warm pooled TCP sockets",
	);

	// Silently freeze all 3 warm sockets (NO FIN/RST).
	proxy.freezeExistingSockets();

	// Next request hits a half-open zombie socket, times out on headers, and evicts the pool.
	await assert.rejects(
		() =>
			transport.fetch(`${proxy.url}/after-freeze`, {
				requestClass: "control-post",
			}),
		(error: unknown) => {
			assert.ok(error instanceof MachineTransportTimeoutError);
			assert.equal(error.phase, "headers");
			assert.equal(error.requestClass, "control-post");
			assert.equal(isRetryableTransportError(error), true);
			return true;
		},
	);
	assert.equal(poolResets.length, 1);

	// Subsequent requests must immediately succeed on fresh TCP sockets (no zombie sockets left).
	for (let i = 0; i < 3; i += 1) {
		const res = await transport.fetch(`${proxy.url}/fresh-${i}`, {
			requestClass: "control-post",
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as { ok: boolean };
		assert.equal(body.ok, true);
	}
	assert.ok(
		proxy.totalConnections() >= 4,
		"expected fresh TCP connection after pool eviction",
	);
});

test("direct <-> DERP path switch (220ms RTT + jitter + 1280B MTU chunking) causes zero false timeouts and delivers multi-MTU payloads", {
	timeout: 25_000,
}, async (t) => {
	const pupa = await startPupa({
		runner: refuseOnServer,
		sharedStore: await openSqliteStore(join(tempDir(), "derp.sqlite")),
		limits: { disconnectGraceMs: 10_000 },
	});
	const server = await listen(pupa.app);
	const serverPort = Number(new URL(server.url).port);
	const proxy = await createFaultTcpProxy(serverPort);
	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		await running?.catch(() => {});
		await proxy.close();
		server.close();
		await pupa.close();
	});

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "DERP Switch Machine");
	const workspacesRoot = tempDir();
	const diagnostics = createMachineDiagnostics({
		mountCount: 0,
		workspaceRoots: [workspacesRoot],
	});

	let pathState: TailscalePathState = {
		kind: "direct",
		isCustomDerp: false,
		latencyMs: 8,
		probedVia: "status",
		observedAt: new Date().toISOString(),
	};
	const stubProbe: TailscalePathProbe = {
		probe: async () => pathState,
		current: () => pathState,
		reset: () => {},
	};

	const largeReply = `DERP-PAYLOAD-${"A".repeat(12_000)}-END`;
	let runCount = 0;

	running = runMachine({
		serverUrl: proxy.url,
		token: created.token,
		workspacesRoot,
		runners: {
			"claude-code": async (_req, emit) => {
				runCount += 1;
				emit({ kind: "note", text: `Step ${runCount}: ${"S".repeat(3_000)}` });
				return { reply: runCount === 1 ? largeReply : "Back on direct!" };
			},
		},
		log: quietLog,
		diagnostics,
		tailscaleProbe: stubProbe,
		signal: stopping.signal,
		probe: async () => readyReport(),
		childrenDir: workspacesRoot,
	});
	running.catch(() => {});

	await eventually(async () => {
		const machine = (await machinesOf(ana.client)).find(
			(candidate) => candidate.id === created.machine.id,
		);
		return (
			machine?.online === true &&
			machine.programs["claude-code"].state === "ready"
		);
	}, "machine online over direct path");

	await addAgent(ana.client, delivery.id, "claude", {
		kind: "machine",
		machineId: created.machine.id,
		acceptsRoomCommands: true,
	});

	// Switch live from Direct to DERP (220ms RTT + 40ms jitter + 1280B MTU chunking).
	proxy.setDerpImpairment({ rttMs: 220, jitterMs: 40, mtuBytes: 1280 });
	pathState = {
		kind: "derp",
		derpRegionId: 1,
		derpRegionCode: "nyc",
		isCustomDerp: false,
		latencyMs: 220,
		probedVia: "ping",
		observedAt: new Date().toISOString(),
	};
	diagnostics.recordTransportPath(pathState);

	await say(ana.client, delivery.id, "@claude send large payload over DERP");
	const firstEvents = await readEvents(
		ana.client,
		delivery.id,
		finishedRuns(1),
	);
	const firstOutcome = outcomeOf(firstEvents, queuedRunIds(firstEvents)[0]);
	assert.equal(firstOutcome?.kind, "succeeded");
	assert.ok(
		firstEvents.some(
			(e) => e.kind === "message.posted" && e.message.body === largeReply,
		),
		"multi-MTU reply delivered intact over DERP",
	);

	// Switch back from DERP to Direct.
	proxy.setDerpImpairment(undefined);
	pathState = {
		kind: "direct",
		isCustomDerp: false,
		latencyMs: 9,
		probedVia: "status",
		observedAt: new Date().toISOString(),
	};
	diagnostics.recordTransportPath(pathState);

	await say(ana.client, delivery.id, "@claude confirm direct recovery");
	const secondEvents = await readEvents(
		ana.client,
		delivery.id,
		finishedRuns(2),
	);
	const secondOutcome = outcomeOf(secondEvents, queuedRunIds(secondEvents)[1]);
	assert.equal(secondOutcome?.kind, "succeeded");

	const snap = diagnostics.hub.captureSync({
		fault: {
			kind: "machine_lease",
			visibility: "silent",
			faultClass: "system",
			code: "heartbeat_expired",
			surfaceMessage: "DERP switch check",
			primarySlice: "machine_runs",
		},
	});
	assert.equal(
		snap.raw.slices.transport?.poolResetCount,
		0,
		"expected zero false timeouts across Direct <-> DERP switch",
	);
	assert.equal(
		snap.raw.slices.machine_runs?.reconnectCount,
		0,
		"expected continuous session across Direct <-> DERP switch",
	);
	assert.ok(
		(snap.raw.slices.transport?.pathSwitchCount as number) >= 2,
		"expected direct -> derp -> direct transitions recorded",
	);
});

test("mid-stream blob sync interruption hits bodyIdleMs fast, evicts pool, retries cleanly with SHA-256 verification, and steady slow streams succeed", async (t) => {
	const workspaceId = newId.workspace();
	const token = MachineToken.parse(`pmt_${"b".repeat(43)}`);
	const payload = Buffer.alloc(64 * 1024, 0x5a);
	for (let i = 0; i < payload.length; i += 1) {
		payload[i] = (i * 31) & 0xff;
	}
	const expectedSha = sha256Of(payload);

	let blobDownloads = 0;
	let slowStreamMode = false;
	let freezeFirstBlob = true;
	let proxy: Awaited<ReturnType<typeof createFaultTcpProxy>> | undefined;

	const backend = await listenHttp((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (
			req.method === "GET" &&
			url.pathname === machinePaths.workspaceManifest(workspaceId)
		) {
			if (freezeFirstBlob) {
				freezeFirstBlob = false;
				// Arm fault right after manifest is served on the control lane so the
				// upcoming blob-transfer socket on the data lane stalls mid-stream after 8KB.
				proxy?.freezeNextResponseAfterBytes(8_192);
			}
			const manifest: WorkspaceManifest = {
				workspaceId,
				revision: 1,
				files: [
					{
						path: "artifact.bin",
						bytes: payload.byteLength,
						sha256: expectedSha,
						mediaType: "application/octet-stream",
					},
				],
				updatedAt: "2026-12-15T10:00:00.000Z",
			};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(manifest));
			return;
		}
		if (
			req.method === "GET" &&
			url.pathname ===
				machinePaths.downloadWorkspaceBlob(workspaceId, expectedSha)
		) {
			blobDownloads += 1;
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": String(payload.byteLength),
			});
			if (!slowStreamMode) {
				res.end(payload);
				return;
			}
			// Slow-but-steady streaming: 6 chunks spaced 90ms apart (total 540ms > bodyIdleMs 250ms).
			const chunkSize = Math.ceil(payload.byteLength / 6);
			let offset = 0;
			const pump = () => {
				if (res.destroyed) return;
				const next = payload.subarray(
					offset,
					Math.min(payload.byteLength, offset + chunkSize),
				);
				offset += next.length;
				res.write(next);
				if (offset >= payload.byteLength) {
					res.end();
					return;
				}
				setTimeout(pump, 90);
			};
			pump();
			return;
		}
		res.writeHead(404);
		res.end();
	});

	proxy = await createFaultTcpProxy(backend.port);
	const activeProxy = proxy;
	const poolResets: string[] = [];
	const transport = createPooledMachineTransport({
		timeouts: {
			"blob-transfer": {
				connectMs: 500,
				headersMs: 1_000,
				bodyIdleMs: 250,
				totalMs: 10_000,
			},
		},
		onPoolReset: (reason) => {
			poolResets.push(reason);
		},
	});
	t.after(async () => {
		await transport.close();
		await activeProxy.close();
		await backend.close();
	});

	const root = tempDir();
	const deskDir = join(root, workspaceId);
	const executionWs = executionWorkspace({
		id: workspaceId,
		rootPath: deskDir,
		redactRoots: [root],
	});

	const started = Date.now();
	await assert.rejects(
		() =>
			pullRemoteDesk({
				serverUrl: activeProxy.url,
				token,
				workspaceId,
				executionWs,
				transport,
			}),
		(error: unknown) => {
			assert.ok(error instanceof MachineTransportTimeoutError);
			assert.equal(error.phase, "body-idle");
			assert.equal(error.requestClass, "blob-transfer");
			assert.equal(isRetryableTransportError(error), true);
			assert.equal(classifyMachineSyncError(error).errorCode, "sync_timeout");
			return true;
		},
	);
	const elapsed = Date.now() - started;
	assert.ok(
		elapsed < 2_500,
		`bodyIdleMs should fail well below totalMs (took ${elapsed}ms)`,
	);
	assert.ok(poolResets.length >= 1, "mid-stream body-idle must evict pool");

	// Retry on fresh socket with slow-but-steady streaming (> bodyIdleMs total, < bodyIdleMs per chunk).
	slowStreamMode = true;
	const retried = await pullRemoteDesk({
		serverUrl: activeProxy.url,
		token,
		workspaceId,
		executionWs,
		transport,
	});
	assert.equal(retried.revision, 1);
	assert.equal(retried.downloaded, 1);
	assert.equal(blobDownloads, 2);

	const written = readFileSync(join(deskDir, "artifact.bin"));
	assert.equal(sha256Of(written), expectedSha);
	assert.deepEqual(written, payload);
});

test("true outage exceeding graceMs aborts held job cleanly, converges on server, and reconnects when network returns", {
	timeout: 25_000,
}, async (t) => {
	const pupa = await startPupa({
		runner: refuseOnServer,
		sharedStore: await openSqliteStore(join(tempDir(), "outage.sqlite")),
		limits: { disconnectGraceMs: 500 },
	});
	const server = await listen(pupa.app);
	const serverPort = Number(new URL(server.url).port);
	const proxy = await createFaultTcpProxy(serverPort);
	const transport = createPooledMachineTransport({
		timeouts: {
			heartbeat: { connectMs: 200, headersMs: 250, totalMs: 250 },
			"heartbeat-retry": { connectMs: 200, headersMs: 250, totalMs: 250 },
			pull: { connectMs: 200, headersMs: 400, totalMs: 450 },
			hurry: { connectMs: 150, headersMs: 200, totalMs: 200 },
		},
	});
	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		await running?.catch(() => {});
		await transport.close();
		await proxy.close();
		server.close();
		await pupa.close();
	});

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "Outage Laptop");
	const workspacesRoot = tempDir();
	const lines: string[] = [];

	let firstStarted = false;
	let firstAborted = false;
	let runCount = 0;

	running = runMachine({
		serverUrl: proxy.url,
		token: created.token,
		workspacesRoot,
		runners: {
			"claude-code": async ({ signal }) => {
				runCount += 1;
				if (runCount === 1) {
					firstStarted = true;
					signal.addEventListener(
						"abort",
						() => {
							firstAborted = true;
						},
						{ once: true },
					);
					await new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => resolve(), { once: true });
					});
					return { reply: "should not finish" };
				}
				return { reply: "Recovered cleanly after true outage!" };
			},
		},
		log: createLogger((line) => lines.push(line)),
		signal: stopping.signal,
		graceMs: 400,
		retryDelaysMs: [5, 5],
		probe: async () => readyReport(),
		transport,
		childrenDir: workspacesRoot,
	});
	running.catch(() => {});

	await eventually(async () => {
		const machine = (await machinesOf(ana.client)).find(
			(candidate) => candidate.id === created.machine.id,
		);
		return (
			machine?.online === true &&
			machine.programs["claude-code"].state === "ready"
		);
	}, "machine online before outage");

	await addAgent(ana.client, delivery.id, "claude", {
		kind: "machine",
		machineId: created.machine.id,
		acceptsRoomCommands: true,
	});
	await say(ana.client, delivery.id, "@claude long work during true outage");
	await eventually(() => firstStarted, "first job started");

	// Engage full blackhole exceeding both local grace (400ms) and server disconnectGrace (500ms).
	proxy.startBlackhole();
	await waitUntil(
		() =>
			firstAborted &&
			lines.some((line) => line.includes("machine.grace_elapsed")),
		"local grace elapsed and aborted held job",
		5_000,
	);
	await sleep(700);

	// Network returns!
	proxy.stopBlackhole({ keepOldSocketsFrozen: true });

	const eventsAfterOutage = await readEvents(
		ana.client,
		delivery.id,
		finishedRuns(1),
	);
	assert.deepEqual(
		outcomeOf(eventsAfterOutage, queuedRunIds(eventsAfterOutage)[0]),
		{
			kind: "failed",
			failure: { reason: "machine-disconnected", machineName: "Outage Laptop" },
		},
	);

	await eventually(async () => {
		const machine = (await machinesOf(ana.client)).find(
			(candidate) => candidate.id === created.machine.id,
		);
		return (
			machine?.online === true &&
			machine.programs["claude-code"].state === "ready"
		);
	}, "machine reconnected after true outage");

	await say(ana.client, delivery.id, "@claude post-outage check");
	const finalEvents = await readEvents(
		ana.client,
		delivery.id,
		finishedRuns(2),
	);
	assert.equal(
		outcomeOf(finalEvents, queuedRunIds(finalEvents)[1])?.kind,
		"succeeded",
	);
});

test("Tailnet HTTP policy enforcement rejects plain Tailnet HTTP and Quad100 by default and allows opt-in Tailnet HTTP with warning", async () => {
	const token = MachineToken.parse(`pmt_${"t".repeat(43)}`);
	const workspacesRoot = tempDir();

	for (const url of [
		"http://100.64.1.2:8787",
		"http://node.tail1234.ts.net:8787",
		"http://[fd7a:115c:a1e0::1]:8787",
	]) {
		await assert.rejects(
			() =>
				runMachine({
					serverUrl: url,
					token,
					workspacesRoot,
					runners: { "claude-code": createScriptedRunner() },
					log: quietLog,
					signal: AbortSignal.abort(),
					childrenDir: workspacesRoot,
				}),
			(error: unknown) => {
				assert.ok(error instanceof MachineInvalidServerUrlError);
				assert.equal(error.reason, "tailnet_https_required");
				return true;
			},
		);
	}

	for (const allowTailnetHttp of [false, true]) {
		await assert.rejects(
			() =>
				runMachine({
					serverUrl: "http://100.100.100.100:8787",
					token,
					workspacesRoot,
					runners: { "claude-code": createScriptedRunner() },
					log: quietLog,
					signal: AbortSignal.abort(),
					allowTailnetHttp,
					childrenDir: workspacesRoot,
				}),
			(error: unknown) => {
				assert.ok(error instanceof MachineInvalidServerUrlError);
				assert.equal(error.reason, "quad100_forbidden");
				return true;
			},
		);
	}

	const lines: string[] = [];
	await runMachine({
		serverUrl: "http://100.64.1.2:8787",
		token,
		workspacesRoot,
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => lines.push(line)),
		signal: AbortSignal.abort(),
		allowTailnetHttp: true,
		childrenDir: workspacesRoot,
	});
	assert.equal(lines.length, 1);
	assert.match(lines[0] ?? "", /"event":"machine\.tailnet_http_without_tls"/);
	assert.equal(lines[0]?.includes("machine.unencrypted_server"), false);

	// CLI --dry-run enforcement & opt-in via flag and env var.
	const runCli = (
		args: readonly string[],
		env?: Record<string, string | undefined>,
	) => {
		const inherited = Object.fromEntries(
			Object.entries(process.env).filter(
				([name]) => !name.startsWith("PUPA_") && name !== "INIT_CWD",
			),
		);
		return spawnSync(process.execPath, [machineEntry, ...args], {
			env: { ...inherited, ...env },
			encoding: "utf8",
		});
	};

	const refusedTailnet = runCli([
		"--dry-run",
		"--server",
		"http://100.64.1.2:8787",
	]);
	assert.equal(refusedTailnet.status, 1);
	assert.match(refusedTailnet.stderr, /machine\.invalid_settings/);

	const refusedQuad100 = runCli([
		"--dry-run",
		"--server",
		"http://100.100.100.100:8787",
		"--allow-tailnet-http",
	]);
	assert.equal(refusedQuad100.status, 1);
	assert.match(refusedQuad100.stderr, /machine\.invalid_settings/);

	const allowedByFlag = runCli([
		"--dry-run",
		"--server",
		"http://100.64.1.2:8787",
		"--allow-tailnet-http",
	]);
	assert.equal(allowedByFlag.status, 0, allowedByFlag.stderr);
	assert.equal(
		(JSON.parse(allowedByFlag.stdout) as { allowTailnetHttp: boolean })
			.allowTailnetHttp,
		true,
	);

	const allowedByEnv = runCli(
		["--dry-run", "--server", "http://100.64.1.2:8787"],
		{ PUPA_TAILSCALE_ALLOW_HTTP: "1" },
	);
	assert.equal(allowedByEnv.status, 0, allowedByEnv.stderr);
	assert.equal(
		(JSON.parse(allowedByEnv.stdout) as { allowTailnetHttp: boolean })
			.allowTailnetHttp,
		true,
	);
});

test("MachineTransport contract: defaults, custom createConnection hook, redirect error, streaming body/cancel, and fetch wrapper timeout", async (t) => {
	assert.deepEqual(defaultMachineTimeouts.heartbeat, {
		connectMs: 2_500,
		headersMs: 3_500,
		totalMs: 3_500,
	});
	assert.deepEqual(defaultMachineTimeouts["heartbeat-retry"], {
		connectMs: 2_000,
		headersMs: 3_000,
		totalMs: 3_000,
	});
	assert.deepEqual(defaultMachineTimeouts.pull, {
		connectMs: 2_500,
		headersMs: 8_000,
		totalMs: 9_000,
	});
	assert.deepEqual(defaultMachineTimeouts.hurry, {
		connectMs: 1_500,
		headersMs: 2_000,
		totalMs: 2_000,
	});
	assert.deepEqual(defaultMachineTimeouts["blob-transfer"], {
		connectMs: 5_000,
		headersMs: 15_000,
		bodyIdleMs: 8_000,
		totalMs: 60_000,
	});

	let customDialCalls = 0;
	const backend = await listenHttp(async (req, res) => {
		if (req.url === "/redirect") {
			res.writeHead(307, { location: "/target" });
			res.end();
			return;
		}
		if (req.url === "/echo") {
			const chunks: Buffer[] = [];
			for await (const c of req) {
				chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
			}
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(Buffer.concat(chunks));
			return;
		}
		if (req.url === "/stream") {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.write(Buffer.alloc(16 * 1024, 0x61));
			const timer = setInterval(() => {
				if (res.destroyed) {
					clearInterval(timer);
					return;
				}
				res.write(Buffer.alloc(16 * 1024, 0x62));
			}, 20);
			req.once("close", () => clearInterval(timer));
			return;
		}
		res.writeHead(200);
		res.end("ok");
	});

	const transport = createPooledMachineTransport({
		kind: "tailscale-http",
		createConnection: (opts) => {
			customDialCalls += 1;
			return net.createConnection({
				host: opts.host ?? "127.0.0.1",
				port: Number(opts.port),
			});
		},
	});
	t.after(async () => {
		await transport.close();
		await backend.close();
	});

	assert.equal(transport.kind, "tailscale-http");

	// Custom createConnection hook + ReadableStream request body.
	const streamBody = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("hello "));
			controller.enqueue(new TextEncoder().encode("tsnet-ready"));
			controller.close();
		},
	});
	const echoRes = await transport.fetch(`${backend.url}/echo`, {
		method: "POST",
		body: streamBody,
		requestClass: "control-post",
	});
	assert.equal(echoRes.status, 200);
	assert.equal(await echoRes.text(), "hello tsnet-ready");
	assert.ok(customDialCalls >= 1);

	// Default redirect: "error" rejects 3xx with TypeError("Redirect is not allowed").
	await assert.rejects(
		() => transport.fetch(`${backend.url}/redirect`),
		(error: unknown) => {
			assert.ok(error instanceof TypeError);
			assert.equal(error.message, "Redirect is not allowed");
			return true;
		},
	);

	// Cancelling an infinite response stream closes cleanly with zero unhandled errors.
	const streamRes = await transport.fetch(`${backend.url}/stream`, {
		requestClass: "blob-transfer",
	});
	const reader = streamRes.body?.getReader();
	assert.ok(reader !== undefined);
	const firstChunk = await reader.read();
	assert.equal(firstChunk.done, false);
	await reader.cancel();

	// createFetchMachineTransport enforces totalMs timeout.
	let fetchResetReason: string | undefined;
	const wrappedFetch = createFetchMachineTransport(
		async (_input, init) => {
			await new Promise<void>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => reject(init.signal?.reason),
					{ once: true },
				);
			});
			return new Response("never");
		},
		{
			timeouts: {
				hurry: { connectMs: 50, headersMs: 80, totalMs: 80 },
			},
			onPoolReset: (reason) => {
				fetchResetReason = reason;
			},
		},
	);
	assert.equal(wrappedFetch.kind, "custom");
	await assert.rejects(
		() =>
			wrappedFetch.fetch("http://127.0.0.1:1/hurry", { requestClass: "hurry" }),
		(error: unknown) => {
			assert.ok(error instanceof MachineTransportTimeoutError);
			assert.equal(error.phase, "total");
			assert.equal(error.requestClass, "hurry");
			return true;
		},
	);
	assert.equal(fetchResetReason, "timeout:total:hurry");

	assert.equal(
		isRetryableTransportError(new MachineTransportNetworkError("reset")),
		true,
	);
	assert.equal(
		isRetryableTransportError(new DOMException("timeout", "TimeoutError")),
		true,
	);
	assert.equal(isRetryableTransportError(new Error("generic")), false);
});

test("createPooledMachineTransport connects cleanly to IPv6 literal server URLs", async (t) => {
	let seenHostHeader: string | undefined;
	const server = http.createServer((req, res) => {
		seenHostHeader = req.headers.host;
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("ipv6-ok");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "::1", () => resolve());
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");

	const transport = createPooledMachineTransport({ kind: "tailscale-http" });
	t.after(async () => {
		await transport.close();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	});

	const response = await transport.fetch(
		`http://[::1]:${address.port}/ipv6-check`,
		{ requestClass: "heartbeat" },
	);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), "ipv6-ok");
	assert.equal(seenHostHeader, `[::1]:${address.port}`);
});

test("response headers timeout arms after request upload finishes while body-idle catches stalled uploads", async (t) => {
	const backend = await listenHttp(async (req, res) => {
		let receivedBytes = 0;
		try {
			for await (const chunk of req) {
				receivedBytes += Buffer.isBuffer(chunk) ? chunk.length : chunk.length;
			}
		} catch {
			return;
		}
		if (req.url === "/hang-after-upload") {
			// Intentionally hold response headers until client times out.
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ receivedBytes }));
	});

	const transport = createPooledMachineTransport({
		timeouts: {
			"blob-transfer": {
				connectMs: 1_000,
				headersMs: 300,
				bodyIdleMs: 350,
				totalMs: 4_000,
			},
		},
	});
	t.after(async () => {
		await transport.close();
		await backend.close();
	});

	// 1. Continuously progressing upload lasting longer than headersMs (300ms) completes cleanly.
	const steadyUpload = new ReadableStream<Uint8Array>({
		async start(controller) {
			for (let i = 0; i < 6; i += 1) {
				controller.enqueue(new Uint8Array(8 * 1024).fill(i + 1));
				await sleep(110);
			}
			controller.close();
		},
	});
	const okRes = await transport.fetch(`${backend.url}/upload`, {
		method: "PUT",
		body: steadyUpload,
		requestClass: "blob-transfer",
	});
	assert.equal(okRes.status, 200);
	assert.deepEqual(await okRes.json(), { receivedBytes: 6 * 8 * 1024 });

	// 2. Once upload completes, a server that fails to return response headers still hits headersMs.
	await assert.rejects(
		() =>
			transport.fetch(`${backend.url}/hang-after-upload`, {
				method: "PUT",
				body: Buffer.alloc(16 * 1024, 0x55),
				requestClass: "blob-transfer",
			}),
		(error: unknown) => {
			assert.ok(error instanceof MachineTransportTimeoutError);
			assert.equal(error.phase, "headers");
			assert.equal(error.requestClass, "blob-transfer");
			return true;
		},
	);

	// 3. An upload stream that stalls mid-transmission hits body-idle fast instead of waiting totalMs.
	const stalledUpload = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(4 * 1024).fill(0x22));
		},
	});
	const startedAt = Date.now();
	await assert.rejects(
		() =>
			transport.fetch(`${backend.url}/upload`, {
				method: "PUT",
				body: stalledUpload,
				requestClass: "blob-transfer",
			}),
		(error: unknown) => {
			assert.ok(error instanceof MachineTransportTimeoutError);
			assert.equal(error.phase, "body-idle");
			assert.equal(error.requestClass, "blob-transfer");
			return true;
		},
	);
	assert.ok(
		Date.now() - startedAt < 2_000,
		"stalled upload should fail at bodyIdleMs well before totalMs",
	);
});

test("saturated bulk data transfers never starve control or sync-meta requests, and queued total timeouts do not evict healthy transfers", async (t) => {
	const backend = await listenHttp(async (req, res) => {
		if (req.url === "/heartbeat" || req.url === "/manifest") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, path: req.url }));
			return;
		}
		if (req.url?.startsWith("/slow-blob")) {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			for (let i = 0; i < 6; i += 1) {
				if (res.destroyed) return;
				res.write(Buffer.alloc(4 * 1024, 0x30 + i));
				await sleep(100);
			}
			res.end();
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const poolResets: string[] = [];
	const transport = createPooledMachineTransport({
		maxSockets: 1,
		timeouts: {
			heartbeat: { connectMs: 250, headersMs: 300, totalMs: 300 },
			"sync-meta": { connectMs: 250, headersMs: 300, totalMs: 300 },
			"blob-transfer": {
				connectMs: 250,
				headersMs: 500,
				bodyIdleMs: 500,
				totalMs: 4_000,
			},
		},
		onPoolReset: (reason) => poolResets.push(reason),
	});
	t.after(async () => {
		await transport.close();
		await backend.close();
	});

	const downloadBlob = async (name: string, totalMs?: number) => {
		const res = await transport.fetch(`${backend.url}/slow-blob/${name}`, {
			requestClass: "blob-transfer",
			...(totalMs === undefined
				? {}
				: {
						timeoutOverride: {
							connectMs: 250,
							headersMs: 500,
							bodyIdleMs: 500,
							totalMs,
						},
					}),
		});
		assert.equal(res.status, 200);
		const bytes = new Uint8Array(await res.arrayBuffer());
		assert.equal(bytes.byteLength, 6 * 4 * 1024);
	};

	// Two concurrent blob downloads saturate the 1-socket data pool for > 2x connectMs.
	const downloads = Promise.all([downloadBlob("a"), downloadBlob("b")]);
	await sleep(80);

	// A 3rd queued blob transfer that expires while still waiting for a socket must NOT evict healthy transfers.
	await assert.rejects(
		() => downloadBlob("queued-short", 150),
		(error: unknown) => {
			assert.ok(error instanceof MachineTransportTimeoutError);
			assert.equal(error.phase, "total");
			assert.equal(error.requestClass, "blob-transfer");
			return true;
		},
	);

	// Control heartbeats AND sync-meta requests must bypass the saturated data pool immediately.
	for (let i = 0; i < 3; i += 1) {
		const started = Date.now();
		const [hb, manifest] = await Promise.all([
			transport.fetch(`${backend.url}/heartbeat`, {
				method: "POST",
				body: "{}",
				requestClass: "heartbeat",
			}),
			transport.fetch(`${backend.url}/manifest`, {
				requestClass: "sync-meta",
			}),
		]);
		assert.equal(hb.status, 200);
		assert.deepEqual(await hb.json(), { ok: true, path: "/heartbeat" });
		assert.equal(manifest.status, 200);
		assert.deepEqual(await manifest.json(), { ok: true, path: "/manifest" });
		assert.ok(
			Date.now() - started < 200,
			"control and sync-meta requests must not queue behind saturated bulk blob transfers",
		);
		await sleep(100);
	}

	await downloads;
	assert.deepEqual(poolResets, []);
});
