import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { machineApi } from "../../packages/contract/src/machine-api.ts";
import {
	type ContractClient,
	type ContractWindows,
	contractHeader,
	contractQuery,
	contractVersion,
	skewOf,
	versionOf,
} from "../../packages/contract/src/version.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import {
	BusyError,
	createPasswords,
	createThrottle,
	newSetupCode,
	type Passwords,
} from "./auth.ts";
import {
	createGuard,
	isMachinePath,
	reachableFromOtherComputers,
} from "./guard.ts";
import { fail, notFound } from "./http.ts";
import {
	createLocalComputer,
	type LocalComputerConfig,
} from "./local-computer.ts";
import { createMachineHub } from "./machines.ts";
import { openRooms, type Rooms } from "./rooms.ts";
import { accountRoutes } from "./routes/accounts.ts";
import { deliveryRoutes } from "./routes/deliveries.ts";
import { inviteRoutes } from "./routes/invites.ts";
import { machineRoutes } from "./routes/machines.ts";
import { userRoutes } from "./routes/users.ts";
import { createRunScheduler } from "./runs.ts";
import { createSessions } from "./sessions.ts";
import { openStore } from "./store.ts";

export type Limits = {
	hashing: { concurrency: number; queue: number };
	signInDelayMs: { first: number; max: number };
	heartbeatMs: number;
};

const defaultLimits: Limits = {
	hashing: { concurrency: 4, queue: 64 },
	signInDelayMs: { first: 1000, max: 8000 },
	heartbeatMs: 25_000,
};

export type AppOptions = {
	dataDir: string;
	databaseUrl: string;
	runners: Runners;
	host?: string;
	publicUrl?: URL;
	log?: Logger;
	limits?: Partial<Limits>;
	passwords?: Passwords;
	onDatabaseLockLost?: () => void;
	localComputer?: LocalComputerConfig;
	contract?: Partial<ContractWindows>;
	// The built page to serve. Without it the server answers only /api.
	web?: { root: string };
};

export type PupaApp = {
	app: Hono;
	bindLocalComputer(url: string): void;
	close(): Promise<void>;
};

// The oldest page and machine program this server still serves. Raise one
// only as the last step of a breaking change; see docs/reference.md「契约版本」.
const oldestAccepted = { web: 1, machine: 1 } as const;

const defaultContract: ContractWindows = {
	web: { current: contractVersion.web, oldest: oldestAccepted.web },
	machine: { current: contractVersion.machine, oldest: oldestAccepted.machine },
};

const maxBodyBytes = 256 * 1024;
const secretInPath = /\b(inv|pmt|pss)_[A-Za-z0-9_-]{43}/g;

const withoutSecrets = (path: string) => path.replace(secretInPath, "$1_…");

export const createApp = async (options: AppOptions): Promise<PupaApp> => {
	const log = options.log ?? createLogger();
	const limits = { ...defaultLimits, ...options.limits };
	mkdirSync(options.dataDir, { recursive: true });
	const lost = {
		stop: () => {
			options.onDatabaseLockLost?.();
		},
	};
	const store = await openStore(options.databaseUrl, {
		onLockLost: () => lost.stop(),
	});
	try {
		return await build(options, log, limits, store, lost);
	} catch (error) {
		await store.close();
		throw error;
	}
};

const build = async (
	options: AppOptions,
	log: Logger,
	limits: Limits,
	store: Awaited<ReturnType<typeof openStore>>,
	lost: { stop: () => void },
): Promise<PupaApp> => {
	const rooms: Rooms = await openRooms({
		dataDir: options.dataDir,
		store,
		log,
	});
	const machines = createMachineHub();
	const scheduler = createRunScheduler({
		runners: options.runners,
		machines,
		log,
	});
	const closing = new AbortController();
	const guard = createGuard(options.publicUrl);
	const setupCode =
		reachableFromOtherComputers(
			options.host ?? "127.0.0.1",
			options.publicUrl,
		) && !(await store.hasUsers())
			? newSetupCode()
			: undefined;
	if (setupCode !== undefined) {
		log.info("server.setup_code", {
			code: setupCode,
			hint: "Other computers can reach this server, so creating the administrator needs this code. Enter it on the first page. A new code is made at each start until the administrator exists.",
		});
	}
	const localComputer =
		options.localComputer === undefined
			? undefined
			: createLocalComputer({ ...options.localComputer, store, log });
	const services = {
		store,
		rooms,
		sessions: createSessions({
			store,
			secure: options.publicUrl?.protocol === "https:",
			onStart: (user, session) => localComputer?.signedIn(user, session),
			onEnd: (session) => localComputer?.signedOut({ session }),
			onEnded: (userId) => localComputer?.signedOut({ user: userId }),
			onKept: (userId, session) => localComputer?.keepSession(userId, session),
		}),
		machines,
		scheduler,
		passwords: options.passwords ?? createPasswords(limits.hashing),
		throttle: createThrottle({
			firstDelayMs: limits.signInDelayMs.first,
			maxDelayMs: limits.signInDelayMs.max,
		}),
		setupCode,
		heartbeatMs: limits.heartbeatMs,
		log,
		closing: closing.signal,
		localComputer,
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

	app.use("/api/*", async (c, next) => {
		await next();
		c.header("Cache-Control", "no-store");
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

	const contract = { ...defaultContract, ...options.contract };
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

	app.use(
		"/api/*",
		bodyLimit({
			maxSize: maxBodyBytes,
			onError: (c) =>
				fail(
					c,
					413,
					"invalid_request",
					"The request body is larger than 256 kB.",
				),
		}),
	);

	accountRoutes(app, services);
	deliveryRoutes(app, services);
	inviteRoutes(app, services);
	machineRoutes(app, services);
	userRoutes(app, services);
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
		await localComputer?.stop();
		await scheduler.shutdown();
		await store.close();
	};
	lost.stop = () => {
		closed ??= shutDown();
		options.onDatabaseLockLost?.();
	};

	return {
		app,
		bindLocalComputer: (url) => localComputer?.bind(url),
		close: () => {
			closed ??= shutDown();
			return closed;
		},
	};
};
