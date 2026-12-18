import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { routePath } from "hono/route";
import {
	parseEdgeRequestId,
	parseTraceparent,
} from "../../packages/contract/src/diagnostics/index.ts";
import {
	AttachmentMediaType,
	attachmentLimits,
	imageNameFromHeader,
	imageNameHeader,
	imageSentences,
	maxBytesForMediaType,
} from "../../packages/contract/src/images.ts";
import { machineApi } from "../../packages/contract/src/machine-api.ts";
import {
	deliveryInviteSignupJoinsOrg,
	deliveryInvitesAdmitGuests,
} from "../../packages/contract/src/orgs.ts";
import {
	type ContractClient,
	type ContractWindows,
	contractHeader,
	contractQuery,
	defaultWindows,
	fenceReasonHeader,
	railwayRequestIdHeader,
	requestIdHeader,
	skewOf,
	traceIdHeader,
	traceIdQuery,
	versionOf,
} from "../../packages/contract/src/version.ts";
import { artifactLimits } from "../../packages/contract/src/workspaces.ts";
import {
	currentTraceContext,
	runWithRequestTrace,
} from "../runtime/diagnostics/index.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import { evaluateTailnetUrlPolicy } from "../runtime/loopback.ts";
import type { Runners } from "../runtime/runner.ts";
import type { ServerExposure } from "../runtime/tailscale/index.ts";
import { type Callers, callersOver } from "./callers.ts";
import {
	createLocalEventStream,
	createPostgresEventStream,
	type EventStream,
} from "./event-stream.ts";
import { createGuard, isMachinePath } from "./guard.ts";
import { fail, notFound } from "./http.ts";
import type { ServerMode } from "./mode.ts";
import {
	accountRoutes,
	BusyError,
	createPasswords,
	createSessions,
	createThrottle,
	type Passwords,
	type Sessions,
	sessionRoutes,
	type Throttle,
} from "./modules/accounts/index.ts";
import {
	createServerDiagnostics,
	type ServerDiagnostics,
} from "./modules/diagnostics/index.ts";
import {
	createDirectoryObjectStore,
	createS3ObjectStore,
	type ObjectStore,
	objectTransferPrefix,
} from "./modules/images/index.ts";
import { orgInviteRoutes, orgRoutes } from "./modules/orgs/index.ts";
import {
	deliveryRoutes,
	inviteRoutes,
	openRooms,
	type Rooms,
} from "./modules/rooms/index.ts";
import {
	createDurableRunCoordinator,
	type DurableRunCoordinator,
	machineRoutes,
} from "./modules/runs/index.ts";
import { workspaceRoutes } from "./modules/workspaces/index.ts";
import {
	createSignupRateLimiter,
	type SignupRateLimiter,
} from "./rate-limit.ts";
import type { Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { isInvalidStoredText } from "./stored-text.ts";
import {
	annotateRequestRoute,
	annotateRequestSpan,
	readActiveOtelContext,
	recordSpanError,
} from "./telemetry.ts";
import {
	formatServerTiming,
	initRequestTiming,
	isServerTimingEnabled,
	recordTiming,
} from "./timing.ts";

export type Limits = {
	hashing: { concurrency: number; queue: number };
	signInDelayMs: { first: number; max: number };
	heartbeatMs: number;
	disconnectGraceMs: number;
	roomSnapshotEveryEvents: number;
	roomIdleEvictMs: number;
	stagingTtlMs: number;
};

const defaultLimits: Limits = {
	hashing: { concurrency: 4, queue: 64 },
	signInDelayMs: { first: 1000, max: 8000 },
	heartbeatMs: 25_000,
	disconnectGraceMs: 120_000,
	roomSnapshotEveryEvents: 50,
	roomIdleEvictMs: 60_000,
	stagingTtlMs: 24 * 60 * 60 * 1000,
};

export type AppOptions = {
	dataDir: string;
	runners: Runners;
	mode: ServerMode;
	log?: Logger;
	limits?: Partial<Limits>;
	passwords?: Passwords;
	contract?: Partial<ContractWindows>;
	web?: { root: string };
	deliveryInvitesAdmitGuests?: boolean;
	deliveryInviteSignupJoinsOrg?: boolean;
	sharedStore?: Store;
	exposure?: ServerExposure;
};

export type PupaApp = {
	app: Hono;
	rooms: Rooms;
	coordinator: DurableRunCoordinator;
	objectStore: ObjectStore;
	readonly diagnostics: ServerDiagnostics;
	listen: { host: string; publicUrl: URL | undefined };
	beginDrain(): void;
	close(): Promise<void>;
};

const maxBodyBytes = 256 * 1024;
const secretInPath = /\b(inv|pmt|pss|pek)_[A-Za-z0-9_-]{43}/g;
const transferTicketInPath = /(\/object-transfer\/)[^/?#]+/gi;

const withoutSecrets = (path: string) =>
	path
		.replace(transferTicketInPath, "$1[REDACTED]")
		.replace(secretInPath, "$1_…");

type Services = {
	store: Store;
	rooms: Rooms;
	sessions: Sessions;
	coordinator: DurableRunCoordinator;
	eventStream: EventStream;
	objectStore: ObjectStore;
	passwords: Passwords;
	throttle: Throttle;
	signupRateLimit: SignupRateLimiter;
	heartbeatMs: number;
	log: Logger;
	closing: AbortSignal;
	callers: Callers;
	serverAgents: boolean;
	deliveryInvitesAdmitGuests: boolean;
	deliveryInviteSignupJoinsOrg: boolean;
};

type Served = {
	store: Store;
	eventStream: EventStream;
	objectStore: ObjectStore;
	listen: PupaApp["listen"];
};

const closingOnFailure = async (
	store: Store,
	rest: () => Promise<Omit<Served, "store">>,
): Promise<Served> => {
	try {
		return { store, ...(await rest()) };
	} catch (error) {
		await store.close();
		throw error;
	}
};

const serve = async (
	mode: ServerMode,
	{
		dataDir,
		limits,
		log,
		sharedStore,
		exposure,
	}: {
		dataDir: string;
		limits: Limits;
		log: Logger;
		sharedStore: Store | undefined;
		exposure: ServerExposure | undefined;
	},
): Promise<Served> => {
	const effectiveHost = exposure?.bindHost ?? mode.host;
	const effectivePublicUrl = exposure?.publicUrl ?? mode.publicUrl;
	const store =
		sharedStore ??
		(await openPostgresStore(mode.databaseUrl, { poolMax: mode.pgPoolMax }));
	return closingOnFailure(store, async () => {
		const eventStream =
			sharedStore === undefined
				? await createPostgresEventStream({
						databaseUrl: mode.databaseUrl,
						store,
						log,
						publisherPoolMax: mode.pgStreamPoolMax,
					})
				: createLocalEventStream({ store });
		let objectStore: ObjectStore | undefined;
		try {
			objectStore =
				mode.s3 === undefined
					? createDirectoryObjectStore({
							dataDir,
							stagingTtlMs: limits.stagingTtlMs,
							publicBaseUrl: effectivePublicUrl?.href,
						})
					: await createS3ObjectStore({
							...mode.s3,
							dataDir,
							...(effectivePublicUrl === undefined
								? {}
								: { allowedOrigins: [effectivePublicUrl.origin] }),
						});
			return {
				eventStream,
				objectStore,
				listen: { host: effectiveHost, publicUrl: effectivePublicUrl },
			};
		} catch (error) {
			await objectStore?.close();
			await eventStream.close();
			throw error;
		}
	});
};

export const createApp = async (options: AppOptions): Promise<PupaApp> => {
	const log = options.log ?? createLogger();
	const limits = { ...defaultLimits, ...options.limits };
	mkdirSync(options.dataDir, { recursive: true });
	const passwords = options.passwords ?? createPasswords(limits.hashing);
	const exposure = options.exposure ?? options.mode.exposure;
	const served = await serve(options.mode, {
		dataDir: options.dataDir,
		limits,
		log,
		sharedStore: options.sharedStore,
		exposure,
	});
	try {
		return await build(options, log, limits, passwords, served, exposure);
	} catch (error) {
		await served.objectStore.close();
		await served.eventStream.close();
		await served.store.close();
		throw error;
	}
};

const build = async (
	options: AppOptions,
	log: Logger,
	limits: Limits,
	passwords: Passwords,
	served: Served,
	exposure: ServerExposure | undefined,
): Promise<PupaApp> => {
	const { store, eventStream, objectStore } = served;
	const role = options.mode.role ?? "all";
	let coordinatorRef: DurableRunCoordinator | undefined;
	const rooms = await openRooms({
		dataDir: options.dataDir,
		store,
		log,
		eventStream,
		holderId: eventStream.nodeId,
		onOutboxCommitted: () => coordinatorRef?.kickOutbox(),
		graceMs: limits.disconnectGraceMs,
		snapshotEveryEvents: limits.roomSnapshotEveryEvents,
		idleEvictMs: limits.roomIdleEvictMs,
		evictSweepMs: Math.min(15_000, Math.max(25, limits.roomIdleEvictMs)),
		reconcileStartup: "untracked",
	});
	const coordinator = createDurableRunCoordinator({
		store,
		rooms,
		eventStream,
		objectStore,
		runners: options.runners,
		log,
		dataDir: options.dataDir,
		role,
		graceMs: limits.disconnectGraceMs,
		heartbeatMs: limits.heartbeatMs,
		reconcileIntervalMs: options.mode.reconcileIntervalMs,
	});
	coordinatorRef = coordinator;
	await coordinator.ready();
	const closing = new AbortController();
	if (served.listen.publicUrl !== undefined) {
		const urlPolicy = evaluateTailnetUrlPolicy(served.listen.publicUrl, {
			allowTailnetHttp: true,
		});
		if (urlPolicy.allowed && urlPolicy.wireguardOnlyHttp) {
			log.warn("server.tailnet_http_without_tls", {
				url: served.listen.publicUrl.origin,
				hint: "Serving Pupa over plain HTTP on the Tailnet without TLS. Session cookies omit the Secure attribute; enable MagicDNS HTTPS for production.",
			});
		}
	}
	const guard = createGuard(
		served.listen.publicUrl,
		exposure === undefined
			? undefined
			: { allowedHosts: exposure.allowedHosts },
	);
	const sessions = createSessions({
		store,
		secure: served.listen.publicUrl?.protocol === "https:",
		eventStream,
	});
	const serverAgents = options.mode.serverAgents ?? role !== "control";
	const signupRateLimitPerHour =
		options.mode.signupRateLimitPerHour ??
		(served.listen.publicUrl !== undefined ? 20 : 0);
	const services: Services = {
		store,
		rooms,
		sessions,
		coordinator,
		eventStream,
		objectStore,
		passwords,
		throttle: createThrottle({
			firstDelayMs: limits.signInDelayMs.first,
			maxDelayMs: limits.signInDelayMs.max,
		}),
		signupRateLimit: createSignupRateLimiter({
			store,
			maxPerHour: signupRateLimitPerHour,
			trustProxyHeaders: options.mode.trustProxy === true,
		}),
		heartbeatMs: limits.heartbeatMs,
		log,
		closing: closing.signal,
		callers: callersOver(store, options.mode.orgSignup !== false, serverAgents),
		serverAgents,
		deliveryInvitesAdmitGuests:
			options.deliveryInvitesAdmitGuests ?? deliveryInvitesAdmitGuests,
		deliveryInviteSignupJoinsOrg:
			options.deliveryInviteSignupJoinsOrg ?? deliveryInviteSignupJoinsOrg,
	};

	const diagnostics = createServerDiagnostics({
		nodeId: eventStream.nodeId,
		log,
		coordinator,
		eventStream,
	});

	const app = new Hono();

	app.onError((error, c) => {
		const trace = currentTraceContext(c.req.raw);
		if (trace !== undefined) {
			c.header(traceIdHeader, trace.traceId);
			c.header(requestIdHeader, trace.requestId);
		}
		if (error instanceof BusyError) {
			return fail(
				c,
				429,
				"too_many_attempts",
				"Too many password checks are waiting. Wait for one to finish, then try that check again.",
			);
		}
		const path = withoutSecrets(c.req.path);
		if (isInvalidStoredText(error)) {
			log.warn("http.invalid_text", {
				method: c.req.method,
				path,
				...(trace === undefined
					? {}
					: { traceId: trace.traceId, requestId: trace.requestId }),
			});
			return fail(
				c,
				400,
				"invalid_request",
				"This text cannot contain a NUL character.",
			);
		}
		recordSpanError(error);
		log.error("http.unhandled", {
			method: c.req.method,
			path,
			...(trace === undefined
				? {}
				: { traceId: trace.traceId, requestId: trace.requestId }),
			error,
		});
		return fail(
			c,
			500,
			"internal",
			"The server failed to handle this request. Retry it once. If it fails again, read the server log event http.unhandled.",
		);
	});

	app.use("/api/*", async (c, next) => {
		const incomingTraceId =
			c.req.header(traceIdHeader) ?? c.req.query(traceIdQuery);
		const edgeRequestId = parseEdgeRequestId(
			c.req.header(railwayRequestIdHeader),
		);
		const otelTraceId =
			readActiveOtelContext()?.traceId ??
			parseTraceparent(c.req.header("traceparent"))?.traceId;
		const safePath = withoutSecrets(c.req.path);
		const startedAt = performance.now();
		await runWithRequestTrace(
			c.req.raw,
			{
				route: safePath,
				method: c.req.method,
				incomingTraceId,
				...(otelTraceId === undefined ? {} : { otelTraceId }),
				...(edgeRequestId === undefined ? {} : { edgeRequestId }),
			},
			async (trace) => {
				annotateRequestSpan({
					traceId: trace.traceId,
					requestId: trace.requestId,
					...(trace.edgeRequestId === undefined
						? {}
						: { edgeRequestId: trace.edgeRequestId }),
				});
				c.header(traceIdHeader, trace.traceId);
				c.header(requestIdHeader, trace.requestId);
				let matchedRoute: string | undefined;
				try {
					await next();
					const candidateRoute = routePath(c);
					if (
						candidateRoute !== undefined &&
						candidateRoute !== "*" &&
						candidateRoute !== "/api/*"
					) {
						matchedRoute = candidateRoute;
						annotateRequestRoute(c.req.method, matchedRoute);
					}
					const fenceReason = c.res.headers.get(fenceReasonHeader);
					if (fenceReason !== null) {
						log.warn("machine.fenced", {
							reason: fenceReason,
							status: c.res.status,
							path: safePath,
						});
						diagnostics.recordMachineFence({
							reason: fenceReason,
							status: c.res.status,
							traceId: trace.traceId,
						});
					}
				} finally {
					c.header(traceIdHeader, trace.traceId);
					c.header(requestIdHeader, trace.requestId);
					const status = c.res?.status ?? 500;
					const durationMs =
						Math.round((performance.now() - startedAt) * 10) / 10;
					const level =
						status >= 500 ? "error" : status >= 400 ? "warn" : "info";
					log[level]("http.request", {
						message: `${c.req.method} ${safePath} ${status} ${durationMs}ms [${trace.requestId}]`,
						method: c.req.method,
						path: safePath,
						...(matchedRoute === undefined ? {} : { route: matchedRoute }),
						status,
						durationMs,
					});
				}
			},
		);
	});

	app.use("/api/*", async (c, next) => {
		if (!isServerTimingEnabled()) {
			await next();
			return;
		}
		initRequestTiming(c.req.raw);
		const startedAt = performance.now();
		await next();
		recordTiming(c.req.raw, "total", performance.now() - startedAt);
		const header = formatServerTiming(c.req.raw);
		if (header !== undefined) {
			c.header("Server-Timing", header);
		}
	});

	const privateBytes =
		/^\/api\/(?:deliveries\/[^/]+\/(?:images|artifacts)\/[^/]+|machine\/(?:jobs\/[^/]+\/images\/[^/]+|workspaces\/[^/]+\/(?:artifacts|blobs)\/[^/]+))$/;
	app.use("/api/*", async (c, next) => {
		await next();
		c.header(
			"Cache-Control",
			c.req.method === "GET" &&
				c.res.status === 200 &&
				privateBytes.test(c.req.path)
				? "private"
				: "no-store",
		);
	});

	app.get("/healthz", async (c) => {
		const funnelHeader = c.req.header("tailscale-funnel-request");
		if (funnelHeader !== undefined && funnelHeader.trim() !== "") {
			return fail(
				c,
				403,
				"forbidden_origin",
				"Requests arriving via Tailscale Funnel are forbidden.",
			);
		}
		c.header("Cache-Control", "no-store");
		if (closing.signal.aborted) {
			return c.json({ ok: false, status: "draining" }, 503);
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				store.ping(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("healthz_ping_timeout")),
						2_000,
					);
					timer.unref();
				}),
			]);
			return c.json({ ok: true, status: "ok" }, 200);
		} catch (error) {
			log.warn("healthz.db_unavailable", { error });
			return c.json({ ok: false, status: "db_unavailable" }, 503);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	});

	app.use("*", async (c, next) => {
		const rejection = guard({
			method: c.req.method,
			path: c.req.path,
			host: c.req.header("host") ?? new URL(c.req.url).host,
			origin: c.req.header("origin"),
			contentType: c.req.header("content-type"),
			funnelHeader: c.req.header("tailscale-funnel-request"),
		});
		if (rejection !== null) {
			return fail(c, rejection.status, rejection.code, rejection.message);
		}
		await next();
	});

	const contract = { ...defaultWindows, ...options.contract };
	app.use("/api/*", async (c, next) => {
		const client: ContractClient = isMachinePath(c.req.path)
			? "machine"
			: "web";
		const sent = c.req.header(contractHeader) ?? c.req.query(contractQuery);
		if (
			sent === undefined &&
			client === "machine" &&
			c.req.path === machineApi.jobs.pattern
		) {
			log.warn("machine.contract_missing", {
				hint: "This machine program is older than contract versions. Update Pupa's code on that computer.",
			});
		}
		if (skewOf(versionOf(sent), contract[client]) === "client-too-old") {
			return fail(
				c,
				426,
				"client_outdated",
				client === "machine"
					? "This machine program is too old for this server. Update Pupa's code on that computer, then start the machine again."
					: "This page is too old for this server. Refresh the page.",
			);
		}
		await next();
	});

	const imageUpload = /^\/api\/deliveries\/[^/]+\/images$/;
	const artifactUpload =
		/^\/api\/(?:deliveries\/[^/]+\/artifacts|machine\/workspaces\/[^/]+\/artifacts)$/;
	const blobUpload = /^\/api\/machine\/workspaces\/[^/]+\/blobs\/[^/]+$/;
	const manifestCommit = /^\/api\/machine\/workspaces\/[^/]+\/manifest$/;
	const imageBodyAllowance = 8 * 1024;
	const manifestMaxBytes = 2 * 1024 * 1024;
	app.use(`${objectTransferPrefix}/*`, (c, next) =>
		bodyLimit({
			maxSize: attachmentLimits.maxBytes + imageBodyAllowance,
			onError: () =>
				fail(
					c,
					413,
					"invalid_request",
					imageSentences.size(
						imageNameFromHeader(c.req.header(imageNameHeader)),
						attachmentLimits.maxBytes,
					),
				),
		})(c, next),
	);
	app.use("/api/*", async (c, next) => {
		if (c.req.method === "POST" && imageUpload.test(c.req.path)) {
			const name = imageNameFromHeader(c.req.header(imageNameHeader));
			const declared = AttachmentMediaType.safeParse(
				c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase(),
			);
			const cap = declared.success
				? maxBytesForMediaType(declared.data)
				: attachmentLimits.maxBytes;
			return bodyLimit({
				maxSize: cap + imageBodyAllowance,
				onError: () =>
					declared.success
						? fail(c, 413, "invalid_request", imageSentences.size(name, cap))
						: fail(c, 400, "invalid_request", imageSentences.type(name)),
			})(c, next);
		}
		if (
			(c.req.method === "POST" && artifactUpload.test(c.req.path)) ||
			(c.req.method === "PUT" && blobUpload.test(c.req.path))
		) {
			return bodyLimit({
				maxSize: artifactLimits.maxBytes + imageBodyAllowance,
				onError: (c) =>
					fail(
						c,
						413,
						"invalid_request",
						"The upload exceeds the 100 MB limit.",
					),
			})(c, next);
		}
		if (c.req.method === "POST" && manifestCommit.test(c.req.path)) {
			return bodyLimit({
				maxSize: manifestMaxBytes,
				onError: (c) =>
					fail(
						c,
						413,
						"invalid_request",
						"The workspace manifest is larger than 2 MB.",
					),
			})(c, next);
		}
		return bodyLimit({
			maxSize: maxBodyBytes,
			onError: (c) =>
				fail(
					c,
					413,
					"invalid_request",
					"The request body is larger than 256 kB.",
				),
		})(c, next);
	});

	sessionRoutes(app, services);
	accountRoutes(app, services);
	inviteRoutes(app, services);
	orgInviteRoutes(app, services);
	deliveryRoutes(app, { ...services, dataDir: options.dataDir });
	workspaceRoutes(app, {
		...services,
		dataDir: options.dataDir,
		runsServerWorkspaces: role === "all" || role === "worker",
		peerIdentityResolver: exposure?.peerIdentityResolver,
		onMachineFence: (record) => diagnostics.recordMachineFence(record),
		onSyncFailure: (record) => diagnostics.recordWorkspaceSyncFailure(record),
	});
	orgRoutes(app, services);
	machineRoutes(app, {
		...services,
		dataDir: options.dataDir,
		peerIdentityResolver: exposure?.peerIdentityResolver,
		onFence: (record) => diagnostics.recordMachineFence(record),
	});
	app.all("/api/*", notFound);

	const web = options.web?.root;
	if (web !== undefined && existsSync(join(web, "index.html"))) {
		app.use("*", serveStatic({ root: web }));
		app.get("*", serveStatic({ root: web, path: "index.html" }));
	} else if (web !== undefined) {
		log.info("server.web_missing", {
			root: web,
			hint: "There is no built page here, so the server answers only /api. Run pnpm build, or set PUPA_WEB_DIR to a built page.",
		});
	}

	let closed: Promise<void> | undefined;
	const shutDown = async () => {
		closing.abort();
		await coordinator.shutdown();
		await rooms.close();
		sessions.close();
		await eventStream.close();
		await objectStore.close();
		await store.close();
	};

	return {
		app,
		rooms,
		coordinator,
		objectStore,
		diagnostics,
		listen: served.listen,
		beginDrain: () => {
			closing.abort();
		},
		close: () => {
			closed ??= shutDown();
			return closed;
		},
	};
};
