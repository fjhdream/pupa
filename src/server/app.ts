import { existsSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
	AddAgentRequest,
	type AddAgentResponse,
	type ApiError,
	type ApiErrorCode,
	CreateDeliveryRequest,
	type Delivery,
	type DeliveryList,
	PostMessageRequest,
	type PostMessageResponse,
	paths,
} from "../shared/api.ts";
import { Handle, type HumanMember } from "../shared/events.ts";
import { DeliveryId, newId, RunId } from "../shared/ids.ts";
import { abandonUnfinishedRuns, addAgent, postMessage } from "./decisions.ts";
import { guardRequest } from "./guard.ts";
import { createLogger, type Logger } from "./log.ts";
import { openRoom, type Room } from "./room.ts";
import { createRunScheduler, type Runners } from "./runs.ts";
import { openStore } from "./store.ts";

export type AppOptions = {
	dataDir: string;
	databasePath?: string;
	runners: Runners;
	userName: string;
	log?: Logger;
};

export type PupaApp = { app: Hono; close(): Promise<void> };

const webRoot = fileURLToPath(new URL("../../dist/web", import.meta.url));

const Cursor = z.coerce.number().int().nonnegative().default(0);

const ownerIdentity = (userName: string) => {
	const displayName = userName.trim().slice(0, 60) || "Operator";
	const handle = Handle.safeParse(
		displayName
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^[-_]+|[-_]+$/g, "")
			.slice(0, 32),
	);
	return {
		displayName,
		handle: handle.success ? handle.data : Handle.parse("operator"),
	};
};

const fail = (
	c: Context,
	status: ContentfulStatusCode,
	code: ApiErrorCode,
	message: string,
) => c.json({ error: { code, message } } satisfies ApiError, status);

const notFound = (c: Context) =>
	fail(c, 404, "not_found", `Nothing is at ${c.req.method} ${c.req.path}.`);

const readJson = async (c: Context): Promise<unknown> => {
	try {
		return await c.req.json<unknown>();
	} catch {
		return undefined;
	}
};

const parseBody = async <T>(
	c: Context,
	schema: z.ZodType<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> => {
	const parsed = schema.safeParse(await readJson(c));
	return parsed.success
		? { ok: true, value: parsed.data }
		: {
				ok: false,
				response: fail(
					c,
					400,
					"invalid_request",
					z.prettifyError(parsed.error),
				),
			};
};

export const createApp = (options: AppOptions): PupaApp => {
	const log = options.log ?? createLogger();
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
	const scheduler = createRunScheduler({ runners: options.runners, log });
	const closing = new AbortController();
	const owner = ownerIdentity(options.userName);

	const roomOf = (id: string | undefined) => {
		const parsed = DeliveryId.safeParse(id);
		return parsed.success ? rooms.get(parsed.data) : undefined;
	};

	const workspaceFor = (id: DeliveryId, requested: string | null) => {
		if (requested === null) {
			const dir = join(options.dataDir, "workspaces", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		}
		const isDirectory =
			isAbsolute(requested) &&
			statSync(requested, { throwIfNoEntry: false })?.isDirectory() === true;
		return isDirectory ? resolve(requested) : undefined;
	};

	const app = new Hono();

	app.onError((error, c) => {
		log.error("http.unhandled", {
			method: c.req.method,
			path: c.req.path,
			error,
		});
		return fail(
			c,
			500,
			"internal",
			"The server failed to handle this request.",
		);
	});

	app.use("*", async (c, next) => {
		const rejection = guardRequest({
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

	app.get(paths.deliveries, (c) =>
		c.json({ deliveries: store.deliveries() } satisfies z.infer<
			typeof DeliveryList
		>),
	);

	app.post(paths.deliveries, async (c) => {
		const body = await parseBody(c, CreateDeliveryRequest);
		if (!body.ok) return body.response;
		const id = newId.delivery();
		const workspaceDir = workspaceFor(id, body.value.workspaceDir);
		if (workspaceDir === undefined) {
			return fail(
				c,
				400,
				"workspace_not_a_directory",
				"workspaceDir must be an absolute path to an existing directory.",
			);
		}
		const member: HumanMember = { id: newId.member(), kind: "human", ...owner };
		const delivery: Delivery = {
			id,
			title: body.value.title,
			brief: body.value.brief,
			workspaceDir,
			ownerId: member.id,
			createdAt: new Date().toISOString(),
		};
		const room = store.transaction(() => {
			store.insertDelivery(delivery);
			const room = openRoom(store, delivery);
			room.append([{ kind: "member.joined", member }]);
			return room;
		});
		rooms.set(id, room);
		log.info("delivery.created", { deliveryId: id, workspaceDir });
		return c.json(delivery, 201);
	});

	app.get("/api/deliveries/:id/events", (c) => {
		const room = roomOf(c.req.param("id"));
		if (room === undefined) return notFound(c);
		const after = Cursor.safeParse(c.req.query("after"));
		const lastEventId = Cursor.safeParse(c.req.header("last-event-id"));
		if (!after.success || !lastEventId.success) {
			return fail(
				c,
				400,
				"invalid_request",
				"after and Last-Event-ID must be non-negative integers.",
			);
		}
		const cursor = Math.max(after.data, lastEventId.data);
		return streamSSE(c, async (stream) => {
			let queue = room.eventsAfter(cursor);
			let wake = () => {};
			const unsubscribe = room.subscribe((event) => {
				queue.push(event);
				wake();
			});
			const stop = () => stream.abort();
			closing.signal.addEventListener("abort", stop, { once: true });
			stream.onAbort(() => {
				unsubscribe();
				wake();
			});
			const heartbeat = setInterval(() => {
				stream.write(": heartbeat\n\n");
			}, 25_000);
			try {
				while (!stream.aborted) {
					if (queue.length === 0) {
						await new Promise<void>((resolve) => {
							wake = resolve;
						});
						continue;
					}
					const batch = queue;
					queue = [];
					for (const event of batch) {
						await stream.writeSSE({
							id: String(event.seq),
							data: JSON.stringify(event),
						});
					}
				}
			} finally {
				clearInterval(heartbeat);
				closing.signal.removeEventListener("abort", stop);
				unsubscribe();
			}
		});
	});

	app.post("/api/deliveries/:id/members", async (c) => {
		const room = roomOf(c.req.param("id"));
		if (room === undefined) return notFound(c);
		const body = await parseBody(c, AddAgentRequest);
		if (!body.ok) return body.response;
		const decision = addAgent(room.state(), body.value);
		if (!decision.ok) {
			return fail(
				c,
				409,
				decision.rejection,
				`@${body.value.handle} is already a member of this delivery.`,
			);
		}
		room.append(decision.events);
		return c.json(
			{ memberId: decision.id } satisfies z.infer<typeof AddAgentResponse>,
			201,
		);
	});

	app.post("/api/deliveries/:id/messages", async (c) => {
		const room = roomOf(c.req.param("id"));
		if (room === undefined) return notFound(c);
		const body = await parseBody(c, PostMessageRequest);
		if (!body.ok) return body.response;
		const decision = postMessage(room.state(), body.value);
		if (!decision.ok) {
			return fail(
				c,
				403,
				decision.rejection,
				"Only a human member of this delivery can post messages.",
			);
		}
		for (const event of room.append(decision.events)) {
			if (event.kind === "run.queued") scheduler.enqueue(room, event.run);
		}
		return c.json(
			{ messageId: decision.id } satisfies z.infer<typeof PostMessageResponse>,
			201,
		);
	});

	app.post("/api/deliveries/:id/runs/:runId/cancel", (c) => {
		const room = roomOf(c.req.param("id"));
		const runId = RunId.safeParse(c.req.param("runId"));
		if (room === undefined || !runId.success) return notFound(c);
		if (room.state().runs.has(runId.data)) scheduler.cancel(runId.data);
		return c.body(null, 202);
	});

	app.all("/api/*", notFound);

	if (existsSync(join(webRoot, "index.html"))) {
		app.use("*", serveStatic({ root: webRoot }));
		app.get("*", serveStatic({ root: webRoot, path: "index.html" }));
	}

	return {
		app,
		close: async () => {
			closing.abort();
			await scheduler.shutdown();
			store.close();
		},
	};
};
