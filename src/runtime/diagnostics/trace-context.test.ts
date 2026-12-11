import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { test } from "node:test";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
	RequestId,
	TraceId,
	traceIdHeader,
	traceIdQuery,
} from "../../../packages/contract/src/diagnostics/index.ts";
import {
	bindTraceSnapshot,
	currentTraceContext,
	diagnosticIdentityModeFromEnv,
	parseIncomingTraceId,
	runWithExplicitTrace,
	runWithRequestTrace,
} from "./index.ts";

test("parseIncomingTraceId accepts valid branded TraceId and replaces malformed or CRLF-injected values", () => {
	const valid = "trc_valid_1234567890ab";
	assert.equal(parseIncomingTraceId(valid), valid);

	const invalidInputs: Array<string | undefined> = [
		undefined,
		"",
		"trc_short",
		"req_1234567890abcdef",
		"trc_bad\r\nX-Injected: evil",
		"trc_bad\nline2_123456",
		"trc_has space 123456",
		"trc_has;semi_1234567",
		`trc_${"a".repeat(33)}`,
		"../etc/passwd",
	];

	for (const raw of invalidInputs) {
		const parsed = parseIncomingTraceId(raw);
		assert.equal(TraceId.safeParse(parsed).success, true);
		assert.notEqual(parsed, raw);
		assert.equal(/[\r\n\s]/.test(parsed), false);
	}
});

test("diagnosticIdentityModeFromEnv defaults to strict and opts into internal-team explicitly", () => {
	assert.equal(diagnosticIdentityModeFromEnv({}), "strict");
	assert.equal(
		diagnosticIdentityModeFromEnv({ PUPA_DIAG_IDENTITY_MODE: "" }),
		"strict",
	);
	assert.equal(
		diagnosticIdentityModeFromEnv({ PUPA_DIAG_IDENTITY_MODE: "relaxed" }),
		"strict",
	);
	assert.equal(
		diagnosticIdentityModeFromEnv({
			PUPA_DIAG_IDENTITY_MODE: "internal-team",
		}),
		"internal-team",
	);
	assert.equal(
		diagnosticIdentityModeFromEnv({
			PUPA_DIAG_IDENTITY_MODE: "  INTERNAL-TEAM  ",
		}),
		"internal-team",
	);
});

test("probes 1-3: Hono middleware propagates trace through sync route, await/setTimeout, app.onError, WeakMap fallback, and rejects hostile headers/queries", async () => {
	const app = new Hono();
	let syncTrace: string | undefined;
	let afterAwaitTrace: string | undefined;
	let insideTimeoutTrace: string | undefined;
	let onErrorAlsTrace: string | undefined;
	let onErrorFallbackTrace: string | undefined;

	app.onError((_err, c) => {
		onErrorAlsTrace = currentTraceContext()?.traceId;
		onErrorFallbackTrace = currentTraceContext(c.req.raw)?.traceId;
		return c.json(
			{
				traceId: onErrorFallbackTrace ?? null,
			},
			500,
		);
	});

	app.use("/api/*", async (c, next) => {
		const incomingTraceId =
			c.req.header(traceIdHeader) ?? c.req.query(traceIdQuery);
		await runWithRequestTrace(
			c.req.raw,
			{ route: c.req.path, method: c.req.method, incomingTraceId },
			async (ctx) => {
				c.header(traceIdHeader, ctx.traceId);
				await next();
			},
		);
	});

	app.get("/api/ok", async (c) => {
		syncTrace = currentTraceContext()?.traceId;
		await Promise.resolve();
		afterAwaitTrace = currentTraceContext()?.traceId;
		await new Promise<void>((resolve) => {
			setTimeout(() => {
				insideTimeoutTrace = currentTraceContext()?.traceId;
				resolve();
			}, 5);
		});
		const ctx = currentTraceContext(c.req.raw);
		return c.json({
			traceId: ctx?.traceId,
			requestId: ctx?.requestId,
		});
	});

	app.get("/api/boom", async () => {
		await Promise.resolve();
		throw new Error("boom");
	});

	const okTrace = TraceId.parse("trc_probe_ok_000001");
	const okRes = await app.request("/api/ok", {
		headers: { [traceIdHeader]: okTrace },
	});
	assert.equal(okRes.status, 200);
	const okBody = (await okRes.json()) as { traceId: string; requestId: string };
	assert.equal(syncTrace, okTrace);
	assert.equal(afterAwaitTrace, okTrace);
	assert.equal(insideTimeoutTrace, okTrace);
	assert.equal(okBody.traceId, okTrace);
	assert.equal(RequestId.safeParse(okBody.requestId).success, true);

	const queryTrace = TraceId.parse("trc_probe_qry_00002");
	const qryRes = await app.request(`/api/ok?${traceIdQuery}=${queryTrace}`);
	assert.equal(qryRes.status, 200);
	assert.equal(qryRes.headers.get(traceIdHeader), queryTrace);

	const hostileQueryRes = await app.request(
		`/api/ok?${traceIdQuery}=trc_evil%0d%0aSet-Cookie%3Apwned`,
	);
	assert.equal(hostileQueryRes.status, 200);
	const sanitizedTrace = hostileQueryRes.headers.get(traceIdHeader);
	assert.equal(TraceId.safeParse(sanitizedTrace).success, true);
	assert.equal(sanitizedTrace?.includes("evil"), false);

	const boomTrace = TraceId.parse("trc_probe_boom_0003");
	const boomRes = await app.request("/api/boom", {
		headers: { [traceIdHeader]: boomTrace },
	});
	assert.equal(boomRes.status, 500);
	assert.equal(onErrorAlsTrace, boomTrace);
	assert.equal(onErrorFallbackTrace, boomTrace);

	const detachedReq = new Request("http://127.0.0.1/api/fallback");
	let assignedTrace: TraceId | undefined;
	await runWithRequestTrace(
		detachedReq,
		{ incomingTraceId: boomTrace, route: "/api/fallback", method: "GET" },
		async (ctx) => {
			assignedTrace = ctx.traceId;
		},
	);
	assert.equal(currentTraceContext(), undefined);
	assert.equal(currentTraceContext(detachedReq)?.traceId, assignedTrace);
});

test("probes 4-9: streamSSE open, replay, heartbeat alive(), wake(), detach(), and bindTraceSnapshot subscriber + catch-up isolation", async () => {
	type Sub = {
		cursor: number;
		onEvent: (seq: number) => void;
		runCatchUp: (work: () => Promise<void>) => Promise<void>;
	};
	const subs = new Set<Sub>();
	const storeSeqs: number[] = [1];

	const observed = {
		open: undefined as string | undefined,
		replay: undefined as string | undefined,
		heartbeat: undefined as string | undefined,
		onEventDirect: undefined as string | undefined,
		catchUpQuery: undefined as string | undefined,
		catchUpOnEvent: undefined as string | undefined,
		postWakeLoop: undefined as string | undefined,
		detach: undefined as string | undefined,
	};

	const subscribe = (onEvent: (seq: number) => void) => {
		const sub: Sub = {
			cursor: 1,
			onEvent: bindTraceSnapshot(onEvent),
			runCatchUp: bindTraceSnapshot((work: () => Promise<void>) => work()),
		};
		subs.add(sub);
		return {
			replay: [...storeSeqs],
			unsubscribe: () => {
				subs.delete(sub);
			},
		};
	};

	const publish = async (seq: number, gapSeed?: number) => {
		if (gapSeed !== undefined) storeSeqs.push(gapSeed);
		storeSeqs.push(seq);
		for (const sub of subs) {
			if (seq === sub.cursor + 1) {
				sub.cursor = seq;
				sub.onEvent(seq);
			} else {
				await sub.runCatchUp(async () => {
					await Promise.resolve();
					observed.catchUpQuery = currentTraceContext()?.traceId;
					for (const missing of storeSeqs.filter((s) => s > sub.cursor)) {
						sub.cursor = missing;
						sub.onEvent(missing);
					}
				});
			}
		}
	};

	const app = new Hono();
	app.use("/api/*", async (c, next) => {
		const incomingTraceId =
			c.req.header(traceIdHeader) ?? c.req.query(traceIdQuery);
		await runWithRequestTrace(
			c.req.raw,
			{ route: c.req.path, method: c.req.method, incomingTraceId },
			async () => {
				await next();
			},
		);
	});

	app.get("/api/events", async (c) => {
		observed.open = currentTraceContext()?.traceId;
		const queue: number[] = [];
		let wake = () => {};
		const sub = subscribe((seq) => {
			if (seq === 2) observed.onEventDirect = currentTraceContext()?.traceId;
			if (seq === 4) observed.catchUpOnEvent = currentTraceContext()?.traceId;
			queue.push(seq);
			wake();
		});
		const replay = sub.replay.map((seq) => {
			observed.replay = currentTraceContext()?.traceId;
			return seq;
		});

		return streamSSE(c, async (stream) => {
			let aliveCalls = 0;
			const hb = setInterval(() => {
				aliveCalls += 1;
				if (observed.heartbeat === undefined) {
					observed.heartbeat = currentTraceContext()?.traceId;
				}
				void stream.write(": heartbeat\n\n");
			}, 10);
			try {
				for (const seq of replay) {
					await stream.writeSSE({ id: String(seq), data: JSON.stringify(seq) });
				}
				while (!stream.aborted) {
					if (queue.length === 0) {
						await new Promise<void>((resolve) => {
							wake = resolve;
						});
						if (observed.postWakeLoop === undefined && queue.length > 0) {
							observed.postWakeLoop = currentTraceContext()?.traceId;
						}
						continue;
					}
					const batch = queue.splice(0);
					for (const seq of batch) {
						await stream.writeSSE({
							id: String(seq),
							data: JSON.stringify(seq),
						});
					}
					if (batch.includes(4) && aliveCalls > 0) break;
				}
			} finally {
				clearInterval(hb);
				observed.detach = currentTraceContext()?.traceId;
				sub.unsubscribe();
			}
		});
	});

	app.post("/api/publish", async (c) => {
		const body = (await c.req.json()) as { seq: number; gapSeed?: number };
		await publish(body.seq, body.gapSeed);
		return c.json({ ok: true });
	});

	const subTrace = TraceId.parse("trc_subscriber_B0001");
	const pubDirectTrace = TraceId.parse("trc_publisher_A00001");
	const pubGapTrace = TraceId.parse("trc_publisher_GAP001");

	const sseRes = await app.request(`/api/events?${traceIdQuery}=${subTrace}`);
	assert.equal(sseRes.status, 200);
	assert.ok(sseRes.body);
	const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();

	let text = "";
	const readUntil = async (needle: string) => {
		const deadline = Date.now() + 2000;
		while (!text.includes(needle) && Date.now() < deadline) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += chunk.value;
		}
		assert.ok(
			text.includes(needle),
			`expected SSE output to contain ${needle}`,
		);
	};

	await readUntil("id: 1");
	await readUntil(": heartbeat");

	await app.request("/api/publish", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			[traceIdHeader]: pubDirectTrace,
		},
		body: JSON.stringify({ seq: 2 }),
	});
	await readUntil("id: 2");

	await app.request("/api/publish", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			[traceIdHeader]: pubGapTrace,
		},
		body: JSON.stringify({ seq: 4, gapSeed: 3 }),
	});
	await readUntil("id: 4");
	await reader.cancel();

	const detachDeadline = Date.now() + 1000;
	while (observed.detach === undefined && Date.now() < detachDeadline) {
		await new Promise((r) => setTimeout(r, 10));
	}

	assert.equal(observed.open, subTrace);
	assert.equal(observed.replay, subTrace);
	assert.equal(observed.heartbeat, subTrace);
	assert.equal(observed.onEventDirect, subTrace);
	assert.equal(observed.catchUpQuery, subTrace);
	assert.equal(observed.catchUpOnEvent, subTrace);
	assert.equal(observed.postWakeLoop, subTrace);
	assert.equal(observed.detach, subTrace);
});

test("probe 10: AsyncResource breaks implicit ALS and runWithExplicitTrace restores correlation explicitly", async () => {
	const detached = new AsyncResource("pupa-machine-stop");
	const outerTrace = TraceId.parse("trc_outer_req_000010");
	let implicitInside: string | undefined = "sentinel";
	let explicitInside: string | undefined;

	await runWithRequestTrace(
		new Request("http://127.0.0.1/api/stop"),
		{ incomingTraceId: outerTrace, route: "/api/stop", method: "POST" },
		async (ctx) => {
			detached.runInAsyncScope(() => {
				implicitInside = currentTraceContext()?.traceId;
				runWithExplicitTrace(ctx.traceId, () => {
					explicitInside = currentTraceContext()?.traceId;
				});
			});
		},
	);

	assert.equal(implicitInside, undefined);
	assert.equal(explicitInside, outerTrace);
});
