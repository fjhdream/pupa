import { AsyncResource } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type MachineId, newId } from "../../packages/contract/src/ids.ts";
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
	requestIdHeader,
	skewOf,
	traceIdHeader,
	traceIdQuery,
	versionOf,
} from "../../packages/contract/src/version.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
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
import {
	createGuard,
	isMachinePath,
	reachableFromOtherComputers,
} from "./guard.ts";
import { fail, notFound } from "./http.ts";
import {
	createLocalComputer,
	followSignIns,
	type LocalComputer,
	type SignIns,
} from "./local-computer.ts";
import type { ServerMode } from "./mode.ts";
import {
	accountRoutes,
	BusyError,
	createPasswords,
	createSessions,
	createThrottle,
	entryRoutes,
	newSetupCode,
	type Passwords,
	type Sessions,
	sessionRoutes,
	type Throttle,
	userRoutes,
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
	addMachineRoutes,
	createDurableRunCoordinator,
	type DurableRunCoordinator,
	machineRoutes,
} from "./modules/runs/index.ts";
import { workspaceRoutes } from "./modules/workspaces/index.ts";
import type { Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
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
	setupCodeTtlMs: number;
};

const defaultLimits: Limits = {
	hashing: { concurrency: 4, queue: 64 },
	signInDelayMs: { first: 1000, max: 8000 },
	heartbeatMs: 25_000,
	disconnectGraceMs: 120_000,
	roomSnapshotEveryEvents: 50,
	roomIdleEvictMs: 60_000,
	stagingTtlMs: 24 * 60 * 60 * 1000,
	setupCodeTtlMs: 90_000,
};

export type AppOptions = {
	dataDir: string;
	runners: Runners;
	mode: ServerMode;
	log?: Logger;
	limits?: Partial<Limits>;
	passwords?: Passwords;
	onDatabaseLockLost?: () => void;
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
	listening(url: string): void;
	close(): Promise<void>;
};

const maxBodyBytes = 256 * 1024;
const secretInPath = /\b(inv|pmt|pss|pek)_[A-Za-z0-9_-]{43}/g;

const withoutSecrets = (path: string) => path.replace(secretInPath, "$1_…");

type Services = {
	store: Store;
	rooms: Rooms;
	sessions: Sessions;
	coordinator: DurableRunCoordinator;
	eventStream: EventStream;
	objectStore: ObjectStore;
	passwords: Passwords;
	throttle: Throttle;
	setupCode: string | undefined;
	setupCodeTtlMs: number;
	heartbeatMs: number;
	log: Logger;
	closing: AbortSignal;
	localComputer: LocalComputer | undefined;
	callers: Callers;
	deliveryInvitesAdmitGuests: boolean;
	deliveryInviteSignupJoinsOrg: boolean;
};

type Served = {
	store: Store;
	eventStream: EventStream;
	objectStore: ObjectStore;
	listen: PupaApp["listen"];
	setupCode: string | undefined;
	stopSetupCodeRefresh?: () => void;
	localComputer: LocalComputer | undefined;
	signIns: SignIns | undefined;
	routes(app: Hono, services: Services): void;
};

const localEmail = Email.parse("local@pupa.localhost");

const localPerson = async (
	store: Store,
	passwords: Passwords,
	log: Logger,
	{ displayName }: { displayName: string },
): Promise<User> => {
	const admin = (await store.users()).find((user) => user.isAdmin);
	if (admin !== undefined) return admin;
	const user: User = {
		id: newId.user(),
		email: localEmail,
		displayName,
		isAdmin: true,
	};
	const passwordHash = await passwords.hash(
		randomBytes(32).toString("base64url"),
	);
	const created = await store.createInitialAdmin(
		{ user, passwordHash },
		new Date().toISOString(),
	);
	if (!created) throw new Error("This database has accounts but no admin.");
	log.info("user.created", { userId: user.id, isAdmin: true });
	return user;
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
		passwords,
		log,
		onMachineStop,
		sharedStore,
		exposure,
		tailscaleActive,
	}: {
		dataDir: string;
		limits: Limits;
		passwords: Passwords;
		log: Logger;
		onMachineStop: (machineId: MachineId) => void;
		sharedStore: Store | undefined;
		exposure: ServerExposure | undefined;
		tailscaleActive: boolean;
	},
): Promise<Served> => {
	switch (mode.kind) {
		case "shared": {
			const effectiveHost = exposure?.bindHost ?? mode.host;
			const effectivePublicUrl = exposure?.publicUrl ?? mode.publicUrl;
			const store = sharedStore ?? (await openPostgresStore(mode.databaseUrl));
			return closingOnFailure(store, async () => {
				const eventStream =
					sharedStore === undefined
						? await createPostgresEventStream({
								databaseUrl: mode.databaseUrl,
								store,
								log,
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
					const setupCode =
						reachableFromOtherComputers(
							effectiveHost,
							effectivePublicUrl,
							tailscaleActive,
						) && !(await store.hasUsers())
							? newSetupCode()
							: undefined;
					let setupCodeTimer: ReturnType<typeof setInterval> | undefined;
					if (setupCode !== undefined) {
						await store.registerSetupCode(
							eventStream.nodeId,
							setupCode,
							new Date().toISOString(),
						);
						const refreshEveryMs = Math.max(
							25,
							Math.floor(limits.setupCodeTtlMs / 3),
						);
						setupCodeTimer = setInterval(() => {
							void (async () => {
								if (await store.hasUsers()) {
									if (setupCodeTimer !== undefined) {
										clearInterval(setupCodeTimer);
										setupCodeTimer = undefined;
									}
									return;
								}
								await store.registerSetupCode(
									eventStream.nodeId,
									setupCode,
									new Date().toISOString(),
								);
							})().catch(() => undefined);
						}, refreshEveryMs);
						setupCodeTimer.unref();
						log.info("server.setup_code", {
							code: setupCode,
							hint: "Other computers can reach this server, so creating the administrator needs this code. Enter it on the first page. A new code is made at each start until the administrator exists.",
						});
					}
					const { computer } = mode;
					const following =
						computer === undefined
							? undefined
							: followSignIns((owner) =>
									createLocalComputer({
										...computer,
										store,
										log,
										owner,
										onStop: onMachineStop,
									}),
								);
					return {
						eventStream,
						objectStore,
						listen: { host: effectiveHost, publicUrl: effectivePublicUrl },
						setupCode,
						stopSetupCodeRefresh: () => {
							if (setupCodeTimer !== undefined) {
								clearInterval(setupCodeTimer);
								setupCodeTimer = undefined;
							}
						},
						localComputer: following,
						signIns: following,
						routes: (app, services) => {
							accountRoutes(app, services);
							inviteRoutes(app, services);
							orgInviteRoutes(app, services);
							userRoutes(app, services);
							addMachineRoutes(app, services);
						},
					};
				} catch (error) {
					await objectStore?.close();
					await eventStream.close();
					throw error;
				}
			});
		}
		case "local": {
			const effectiveHost = exposure?.bindHost ?? "127.0.0.1";
			const effectivePublicUrl = exposure?.publicUrl;
			const store = await openSqliteStore(join(dataDir, "pupa.sqlite"));
			return closingOnFailure(store, async () => {
				const eventStream = createLocalEventStream({ store });
				const objectStore = createDirectoryObjectStore({
					dataDir,
					stagingTtlMs: limits.stagingTtlMs,
					...(effectivePublicUrl === undefined
						? {}
						: { publicBaseUrl: effectivePublicUrl.href }),
				});
				const person = await localPerson(store, passwords, log, mode.person);
				return {
					eventStream,
					objectStore,
					listen: { host: effectiveHost, publicUrl: effectivePublicUrl },
					setupCode: undefined,
					signIns: undefined,
					localComputer: createLocalComputer({
						...mode.computer,
						store,
						log,
						owner: person,
						onStop: onMachineStop,
					}),
					routes: (app, services) => {
						entryRoutes(app, {
							sessions: services.sessions,
							person,
							entryKey: mode.entryKey,
						});
						if (tailscaleActive) {
							addMachineRoutes(app, services);
						}
					},
				};
			});
		}
		default: {
			const _exhaustive: never = mode;
			return _exhaustive;
		}
	}
};

export const createApp = async (options: AppOptions): Promise<PupaApp> => {
	const log = options.log ?? createLogger();
	const limits = { ...defaultLimits, ...options.limits };
	mkdirSync(options.dataDir, { recursive: true });
	const passwords = options.passwords ?? createPasswords(limits.hashing);
	const bridge: { cancel: (machineId: MachineId) => void } = {
		cancel: () => {},
	};
	const exposure = options.exposure ?? options.mode.exposure;
	const tailscaleActive =
		(exposure !== undefined && exposure.kind !== "loopback") ||
		options.mode.tailscale !== undefined;
	const served = await serve(options.mode, {
		dataDir: options.dataDir,
		limits,
		passwords,
		log,
		onMachineStop: (machineId) => bridge.cancel(machineId),
		sharedStore: options.sharedStore,
		exposure,
		tailscaleActive,
	});
	try {
		return await build(
			options,
			log,
			limits,
			passwords,
			served,
			bridge,
			exposure,
			tailscaleActive,
		);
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
	bridge: { cancel: (machineId: MachineId) => void },
	exposure: ServerExposure | undefined,
	tailscaleActive: boolean,
): Promise<PupaApp> => {
	const { store, eventStream, objectStore } = served;
	const role =
		options.mode.kind === "shared" ? (options.mode.role ?? "all") : "all";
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
		reconcileStartup: options.mode.kind === "shared" ? "untracked" : true,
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
	});
	coordinatorRef = coordinator;
	await coordinator.ready();
	const detachedStop = new AsyncResource("pupa-machine-stop");
	bridge.cancel = (machineId) => {
		detachedStop.runInAsyncScope(() => {
			void coordinator.markMachineStopped(machineId);
		});
	};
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
		signIns: served.signIns,
		eventStream,
	});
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
		setupCode: served.setupCode,
		setupCodeTtlMs: limits.setupCodeTtlMs,
		heartbeatMs: limits.heartbeatMs,
		log,
		closing: closing.signal,
		localComputer: served.localComputer,
		callers: callersOver(
			store,
			options.mode.kind === "shared" && options.mode.orgSignup === true,
		),
		deliveryInvitesAdmitGuests:
			options.deliveryInvitesAdmitGuests ?? deliveryInvitesAdmitGuests,
		deliveryInviteSignupJoinsOrg:
			options.deliveryInviteSignupJoinsOrg ?? deliveryInviteSignupJoinsOrg,
	};

	const diagnostics = createServerDiagnostics({
		mode: options.mode.kind,
		nodeId: eventStream.nodeId,
		log,
		rooms,
		coordinator,
		store,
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
		log.error("http.unhandled", {
			method: c.req.method,
			path,
			...(trace === undefined
				? {}
				: { traceId: trace.traceId, requestId: trace.requestId }),
			error,
		});
		if (options.mode.kind === "local") {
			diagnostics.hub.recordEvent({
				level: "error",
				domain: "http",
				event: "http.unhandled",
				...(trace === undefined ? {} : { traceId: trace.traceId }),
				fields: {
					method: c.req.method,
					path,
					...(trace === undefined ? {} : { requestId: trace.requestId }),
					error,
				},
			});
		}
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
		await runWithRequestTrace(
			c.req.raw,
			{
				route: withoutSecrets(c.req.path),
				method: c.req.method,
				incomingTraceId,
			},
			async (trace) => {
				c.header(traceIdHeader, trace.traceId);
				c.header(requestIdHeader, trace.requestId);
				try {
					await next();
					const fenceReason = c.res.headers.get(fenceReasonHeader);
					if (fenceReason !== null) {
						log.warn("machine.fenced", {
							reason: fenceReason,
							status: c.res.status,
							path: withoutSecrets(c.req.path),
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

	sessionRoutes(app, {
		...services,
		mode: options.mode.kind,
		signIns: served.signIns,
		remoteMachines: options.mode.kind === "local" && tailscaleActive,
	});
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
	served.routes(app, services);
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
		await served.localComputer?.stop();
		await coordinator.shutdown();
		await rooms.close();
		sessions.close();
		served.stopSetupCodeRefresh?.();
		if (served.setupCode !== undefined) {
			await store
				.unregisterSetupCode(eventStream.nodeId)
				.catch(() => undefined);
		}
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
		listening: (url) => served.localComputer?.bind(url),
		close: () => {
			closed ??= shutDown();
			return closed;
		},
	};
};
