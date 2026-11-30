import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type MachineId, newId } from "../../packages/contract/src/ids.ts";
import {
	ImageMediaType,
	imageLimits,
	imageNameFromHeader,
	imageNameHeader,
	imageSentences,
} from "../../packages/contract/src/images.ts";
import { machineApi } from "../../packages/contract/src/machine-api.ts";
import {
	type ContractClient,
	type ContractWindows,
	contractHeader,
	contractQuery,
	defaultWindows,
	skewOf,
	versionOf,
} from "../../packages/contract/src/version.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import {
	BusyError,
	createPasswords,
	createThrottle,
	newSetupCode,
	type Passwords,
	type Throttle,
} from "./auth.ts";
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
import { createMachineHub, type MachineHub } from "./machines.ts";
import type { ServerMode } from "./mode.ts";
import { openRooms, type Rooms } from "./rooms.ts";
import { accountRoutes } from "./routes/accounts.ts";
import { deliveryRoutes } from "./routes/deliveries.ts";
import { inviteRoutes } from "./routes/invites.ts";
import { addMachineRoutes, machineRoutes } from "./routes/machines.ts";
import { entryRoutes, sessionRoutes } from "./routes/session.ts";
import { userRoutes } from "./routes/users.ts";
import { createRunScheduler, type RunScheduler } from "./runs.ts";
import { createSessions, type Sessions } from "./sessions.ts";
import type { Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";

export type Limits = {
	hashing: { concurrency: number; queue: number };
	signInDelayMs: { first: number; max: number };
	heartbeatMs: number;
	disconnectGraceMs: number;
};

const defaultLimits: Limits = {
	hashing: { concurrency: 4, queue: 64 },
	signInDelayMs: { first: 1000, max: 8000 },
	heartbeatMs: 25_000,
	disconnectGraceMs: 120_000,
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
	// The built page to serve. Without it the server answers only /api.
	web?: { root: string };
};

export type PupaApp = {
	app: Hono;
	// Where startServer listens. publicUrl is the address people open when
	// it differs.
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
	machines: MachineHub;
	scheduler: RunScheduler;
	passwords: Passwords;
	throttle: Throttle;
	setupCode: string | undefined;
	heartbeatMs: number;
	log: Logger;
	closing: AbortSignal;
	localComputer: LocalComputer | undefined;
};

type Served = {
	store: Store;
	listen: PupaApp["listen"];
	setupCode: string | undefined;
	localComputer: LocalComputer | undefined;
	signIns: SignIns | undefined;
	routes(app: Hono, services: Services): void;
};

const localEmail = Email.parse("local@pupa.localhost");

// The person a local server serves: its administrator, so they may choose
// any folder on their computer as a delivery's work folder. No password
// signs them in; the entry link does.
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
	await store.insertUser({ user, passwordHash }, new Date().toISOString());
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

// The one place a mode becomes behavior: its database, where it listens,
// and its own routes. Routes both modes share are mounted by build.
const serve = async (
	mode: ServerMode,
	{
		dataDir,
		passwords,
		log,
		onLockLost,
		onMachineStop,
	}: {
		dataDir: string;
		passwords: Passwords;
		log: Logger;
		onLockLost: () => void;
		onMachineStop: (machineId: MachineId) => void;
	},
): Promise<Served> => {
	switch (mode.kind) {
		case "shared": {
			const store = await openPostgresStore(mode.databaseUrl, { onLockLost });
			return closingOnFailure(store, async () => {
				const setupCode =
					reachableFromOtherComputers(mode.host, mode.publicUrl) &&
					!(await store.hasUsers())
						? newSetupCode()
						: undefined;
				if (setupCode !== undefined) {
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
					listen: { host: mode.host, publicUrl: mode.publicUrl },
					setupCode,
					localComputer: following,
					signIns: following,
					routes: (app, services) => {
						accountRoutes(app, services);
						inviteRoutes(app, services);
						userRoutes(app, services);
						addMachineRoutes(app, services);
					},
				};
			});
		}
		case "local": {
			const store = await openSqliteStore(join(dataDir, "pupa.sqlite"));
			return closingOnFailure(store, async () => {
				const person = await localPerson(store, passwords, log, mode.person);
				return {
					listen: { host: "127.0.0.1", publicUrl: undefined },
					setupCode: undefined,
					signIns: undefined,
					localComputer: createLocalComputer({
						...mode.computer,
						store,
						log,
						owner: person,
						onStop: onMachineStop,
					}),
					routes: (app, { sessions }) =>
						entryRoutes(app, { sessions, person, entryKey: mode.entryKey }),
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
	const lost = {
		stop: () => {
			options.onDatabaseLockLost?.();
		},
	};
	const passwords = options.passwords ?? createPasswords(limits.hashing);
	const bridge: { cancel: (machineId: MachineId) => void } = {
		cancel: () => {},
	};
	const served = await serve(options.mode, {
		dataDir: options.dataDir,
		passwords,
		log,
		onLockLost: () => lost.stop(),
		onMachineStop: (machineId) => bridge.cancel(machineId),
	});
	try {
		return await build(options, log, limits, passwords, served, lost, bridge);
	} catch (error) {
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
	lost: { stop: () => void },
	bridge: { cancel: (machineId: MachineId) => void },
): Promise<PupaApp> => {
	const { store } = served;
	const rooms = await openRooms({
		dataDir: options.dataDir,
		store,
		log,
		graceMs: limits.disconnectGraceMs,
	});
	const machines = createMachineHub({ graceMs: limits.disconnectGraceMs });
	for (const grace of rooms.graces) {
		machines.noteGrace(grace.machineId, Date.parse(grace.deadline));
	}
	const scheduler = createRunScheduler({
		runners: options.runners,
		machines,
		log,
		dataDir: options.dataDir,
	});
	for (const recovery of rooms.recoveries) {
		scheduler.adopt(recovery.room, recovery.run);
	}
	bridge.cancel = (machineId) => {
		machines.markStopped(machineId);
		scheduler.cancelMachine(machineId);
	};
	const closing = new AbortController();
	const guard = createGuard(served.listen.publicUrl);
	const services: Services = {
		store,
		rooms,
		sessions: createSessions({
			store,
			secure: served.listen.publicUrl?.protocol === "https:",
			signIns: served.signIns,
		}),
		machines,
		scheduler,
		passwords,
		throttle: createThrottle({
			firstDelayMs: limits.signInDelayMs.first,
			maxDelayMs: limits.signInDelayMs.max,
		}),
		setupCode: served.setupCode,
		heartbeatMs: limits.heartbeatMs,
		log,
		closing: closing.signal,
		localComputer: served.localComputer,
	};

	const app = new Hono();

	app.onError((error, c) => {
		if (error instanceof BusyError) {
			return fail(
				c,
				429,
				"too_many_attempts",
				"Too many password checks are waiting. Wait for one to finish, then try that check again.",
			);
		}
		log.error("http.unhandled", {
			method: c.req.method,
			path: withoutSecrets(c.req.path),
			error,
		});
		return fail(
			c,
			500,
			"internal",
			"The server failed to handle this request. Retry it once. If it fails again, read the server log event http.unhandled.",
		);
	});

	const imageBytes =
		/^\/api\/(?:deliveries\/[^/]+\/images|machine\/jobs\/[^/]+\/images)\/[^/]+$/;
	app.use("/api/*", async (c, next) => {
		await next();
		c.header(
			"Cache-Control",
			c.req.method === "GET" &&
				c.res.status === 200 &&
				imageBytes.test(c.req.path)
				? "private"
				: "no-store",
		);
	});

	app.use("*", async (c, next) => {
		const rejection = guard({
			method: c.req.method,
			path: c.req.path,
			host: new URL(c.req.url).host,
			origin: c.req.header("origin"),
			contentType: c.req.header("content-type"),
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
	const imageBodyAllowance = 8 * 1024;
	app.use("/api/*", async (c, next) => {
		if (c.req.method !== "POST" || !imageUpload.test(c.req.path)) {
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
		}
		const name = imageNameFromHeader(c.req.header(imageNameHeader));
		return bodyLimit({
			maxSize: imageLimits.maxBytes + imageBodyAllowance,
			onError: () => {
				const declared = ImageMediaType.safeParse(
					c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase(),
				);
				return declared.success
					? fail(c, 413, "invalid_request", imageSentences.size(name))
					: fail(c, 400, "invalid_request", imageSentences.type(name));
			},
		})(c, next);
	});

	sessionRoutes(app, {
		...services,
		mode: options.mode.kind,
		signIns: served.signIns,
	});
	deliveryRoutes(app, { ...services, dataDir: options.dataDir });
	machineRoutes(app, { ...services, dataDir: options.dataDir });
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
		machines.beginShutdown();
		closing.abort();
		// Runs end as cancelled before this computer disconnects, which would
		// otherwise fail the ones running on it.
		await scheduler.shutdown();
		await served.localComputer?.stop();
		await store.close();
	};
	lost.stop = () => {
		closed ??= shutDown();
		options.onDatabaseLockLost?.();
	};

	return {
		app,
		listen: served.listen,
		listening: (url) => served.localComputer?.bind(url),
		close: () => {
			closed ??= shutDown();
			return closed;
		},
	};
};
