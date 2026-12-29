import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import {
	deliveryInviteSignupJoinsOrg,
	deliveryInvitesAdmitGuests,
} from "../../packages/contract/src/orgs.ts";
import { ownerCommandHoldMs } from "../../packages/contract/src/owner-commands.ts";
import {
	type ContractWindows,
	defaultWindows,
} from "../../packages/contract/src/version.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import {
	answerErrors,
	guardRequests,
	limitApi,
	observeApi,
} from "./api-middleware.ts";
import { type Callers, callersOver } from "./callers.ts";
import type { ServerConfig } from "./config.ts";
import { connectRoutes } from "./connect-script.ts";
import { createPostgresEventStream, type EventStream } from "./event-stream.ts";
import { notFound } from "./http.ts";
import {
	accountRoutes,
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
} from "./modules/images/index.ts";
import { orgInviteRoutes, orgRoutes } from "./modules/orgs/index.ts";
import {
	commandRoutes,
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
import {
	createSandboxKeeper,
	loadSandboxesAtStart,
	type SandboxDriver,
} from "./modules/sandboxes/index.ts";
import { workspaceRoutes } from "./modules/workspaces/index.ts";
import {
	createSignupRateLimiter,
	type SignupRateLimiter,
} from "./rate-limit.ts";
import type { Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";

export type Limits = {
	hashing: { concurrency: number; queue: number };
	signInDelayMs: { first: number; max: number };
	heartbeatMs: number;
	disconnectGraceMs: number;
	ownerCommandHoldMs: number;
	roomSnapshotEveryEvents: number;
	roomIdleEvictMs: number;
	stagingTtlMs: number;
	sandboxWakeMs: number;
	sandboxSweepMs: number;
	sandboxSettleMs: number;
};

const defaultLimits: Limits = {
	hashing: { concurrency: 4, queue: 64 },
	signInDelayMs: { first: 1000, max: 8000 },
	heartbeatMs: 25_000,
	disconnectGraceMs: 120_000,
	ownerCommandHoldMs,
	roomSnapshotEveryEvents: 50,
	roomIdleEvictMs: 60_000,
	stagingTtlMs: 24 * 60 * 60 * 1000,
	sandboxWakeMs: 300_000,
	sandboxSweepMs: 5_000,
	sandboxSettleMs: 15_000,
};

export type AppOptions = ServerConfig & {
	runners: Runners;
	log?: Logger;
	limits?: Partial<Limits>;
	passwords?: Passwords;
	contract?: Partial<ContractWindows>;
	web?: { root: string };
	deliveryInvitesAdmitGuests?: boolean;
	deliveryInviteSignupJoinsOrg?: boolean;
	sandboxDriver?: SandboxDriver;
};

export type PupaApp = {
	app: Hono;
	rooms: Rooms;
	coordinator: DurableRunCoordinator;
	objectStore: ObjectStore;
	readonly diagnostics: ServerDiagnostics;
	store: Store;
	beginDrain(): void;
	close(): Promise<void>;
};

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
	{
		databaseUrl,
		publicUrl,
		dataDir,
		s3,
		pgPoolMax,
		pgStreamPoolMax,
	}: ServerConfig,
	limits: Limits,
	log: Logger,
): Promise<Served> => {
	const store = await openPostgresStore(databaseUrl, { poolMax: pgPoolMax });
	return closingOnFailure(store, async () => {
		const eventStream = await createPostgresEventStream({
			databaseUrl,
			store,
			log,
			publisherPoolMax: pgStreamPoolMax,
		});
		let objectStore: ObjectStore | undefined;
		try {
			objectStore =
				s3 === undefined
					? createDirectoryObjectStore({
							dataDir,
							stagingTtlMs: limits.stagingTtlMs,
							publicBaseUrl: publicUrl?.href,
						})
					: await createS3ObjectStore({
							...s3,
							dataDir,
							...(publicUrl === undefined
								? {}
								: { allowedOrigins: [publicUrl.origin] }),
						});
			return {
				eventStream,
				objectStore,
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
	const served = await serve(options, limits, log);
	try {
		return await build(options, log, limits, passwords, served);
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
): Promise<PupaApp> => {
	const { store, eventStream, objectStore } = served;
	const role = options.role ?? "all";
	const sandboxConfig = options.sandboxes;
	const sandboxDriver =
		sandboxConfig === undefined
			? undefined
			: await loadSandboxesAtStart(sandboxConfig, options.sandboxDriver);
	let coordinatorRef: DurableRunCoordinator | undefined;
	const rooms = await openRooms({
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
		ownerCommandHoldMs: limits.ownerCommandHoldMs,
		reconcileIntervalMs: options.reconcileIntervalMs,
		...(sandboxDriver === undefined
			? {}
			: { sandboxWakeMs: limits.sandboxWakeMs }),
	});
	coordinatorRef = coordinator;
	await coordinator.ready();
	const sandboxes =
		sandboxConfig === undefined || sandboxDriver === undefined
			? undefined
			: createSandboxKeeper({
					store,
					coordinator,
					wakeups: eventStream,
					settings: {
						driver: sandboxDriver,
						serverUrl: sandboxConfig.serverUrl,
						modelEnv: sandboxConfig.modelEnv,
						sweepMs: limits.sandboxSweepMs,
						settleMs: limits.sandboxSettleMs,
					},
					log,
					holder: eventStream.nodeId,
				});
	const closing = new AbortController();
	const sessions = createSessions({
		store,
		secure: options.publicUrl?.protocol === "https:",
		eventStream,
	});
	const serverAgents = options.serverAgents ?? role !== "control";
	const signupRateLimitPerHour =
		options.signupRateLimitPerHour ??
		(options.publicUrl !== undefined ? 20 : 0);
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
			trustProxyHeaders: options.trustProxy === true,
		}),
		heartbeatMs: limits.heartbeatMs,
		log,
		closing: closing.signal,
		callers: callersOver(store, options.orgSignup !== false, serverAgents),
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

	answerErrors(app, log);
	observeApi(app, { log, diagnostics });

	app.get("/healthz", async (c) => {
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

	guardRequests(app, options.publicUrl);
	connectRoutes(app, options.publicUrl);

	limitApi(app, {
		log,
		contract: { ...defaultWindows, ...options.contract },
	});

	sessionRoutes(app, services);
	accountRoutes(app, services);
	inviteRoutes(app, services);
	orgInviteRoutes(app, services);
	deliveryRoutes(app, { ...services, dataDir: options.dataDir, sandboxes });
	commandRoutes(app, services);
	workspaceRoutes(app, {
		...services,
		dataDir: options.dataDir,
		runsServerWorkspaces: role === "all" || role === "worker",
		onSyncFailure: (record) => diagnostics.recordWorkspaceSyncFailure(record),
	});
	orgRoutes(app, { ...services, sandboxAgents: sandboxes !== undefined });
	machineRoutes(app, {
		...services,
		dataDir: options.dataDir,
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

	sandboxes?.kick();

	let closed: Promise<void> | undefined;
	const shutDown = async () => {
		closing.abort();
		await sandboxes?.close();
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
		store,
		beginDrain: () => {
			closing.abort();
		},
		close: () => {
			closed ??= shutDown();
			return closed;
		},
	};
};
