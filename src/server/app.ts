import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DeliveryId } from "../shared/ids.ts";
import {
	BusyError,
	createPasswords,
	createThrottle,
	newSetupCode,
	type Passwords,
	type Throttle,
} from "./auth.ts";
import { abandonUnfinishedRuns } from "./decisions.ts";
import { createGuard, reachableFromOtherComputers } from "./guard.ts";
import { fail, notFound } from "./http.ts";
import { createLogger, type Logger } from "./log.ts";
import { createMachineHub, type MachineHub } from "./machines.ts";
import { openRoom, type Room } from "./room.ts";
import { accountRoutes } from "./routes/accounts.ts";
import { deliveryRoutes } from "./routes/deliveries.ts";
import { inviteRoutes } from "./routes/invites.ts";
import { machineRoutes } from "./routes/machines.ts";
import { userRoutes } from "./routes/users.ts";
import { createRunScheduler, type Runners, type RunScheduler } from "./runs.ts";
import { createSessions, type Sessions } from "./sessions.ts";
import { openStore, type Store } from "./store.ts";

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
	databasePath?: string;
	runners: Runners;
	host?: string;
	publicUrl?: URL;
	log?: Logger;
	limits?: Partial<Limits>;
	passwords?: Passwords;
};

export type PupaApp = { app: Hono; close(): Promise<void> };

export type Services = {
	dataDir: string;
	store: Store;
	rooms: Map<DeliveryId, Room>;
	sessions: Sessions;
	machines: MachineHub;
	scheduler: RunScheduler;
	passwords: Passwords;
	throttle: Throttle;
	setupCode: string | undefined;
	heartbeatMs: number;
	log: Logger;
	closing: AbortSignal;
};

const webRoot = fileURLToPath(new URL("../../dist/web", import.meta.url));
const maxBodyBytes = 256 * 1024;
const secretInPath = /\b(inv|pmt|pss)_[A-Za-z0-9_-]{43}/g;

const withoutSecrets = (path: string) => path.replace(secretInPath, "$1_…");

export const createApp = (options: AppOptions): PupaApp => {
	const log = options.log ?? createLogger();
	const limits = { ...defaultLimits, ...options.limits };
	mkdirSync(options.dataDir, { recursive: true });
	const store = openStore(
		options.databasePath ?? join(options.dataDir, "pupa.db"),
	);
	const rooms = new Map<DeliveryId, Room>(
		store
			.deliveries()
			.map((delivery) => [delivery.id, openRoom(store, delivery)]),
	);
	for (const room of rooms.values()) {
		const abandoned = abandonUnfinishedRuns(room.state());
		if (abandoned.length === 0) continue;
		room.append(abandoned);
		log.info("runs.abandoned", {
			deliveryId: room.delivery.id,
			count: abandoned.length,
		});
	}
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
		) && !store.hasUsers()
			? newSetupCode()
			: undefined;
	if (setupCode !== undefined) {
		log.info("server.setup_code", {
			code: setupCode,
			hint: "Other computers can reach this server, so creating the administrator needs this code. Enter it on the first page. A new code is made at each start until the administrator exists.",
		});
	}
	const services: Services = {
		dataDir: options.dataDir,
		store,
		rooms,
		sessions: createSessions({
			store,
			secure: options.publicUrl?.protocol === "https:",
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
	};

	const app = new Hono();

	app.onError((error, c) => {
		if (error instanceof BusyError) {
			return fail(
				c,
				429,
				"too_many_attempts",
				"Too many password checks are waiting. Try again in a moment.",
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
			"The server failed to handle this request.",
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

	if (existsSync(join(webRoot, "index.html"))) {
		app.use("*", serveStatic({ root: webRoot }));
		app.get("*", serveStatic({ root: webRoot, path: "index.html" }));
	}

	let closed: Promise<void> | undefined;
	const shutDown = async () => {
		closing.abort();
		await scheduler.shutdown();
		store.close();
	};

	return {
		app,
		close: () => {
			closed ??= shutDown();
			return closed;
		},
	};
};
