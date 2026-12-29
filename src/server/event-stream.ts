import { randomBytes } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	RunId,
	TraceId,
} from "../../packages/contract/src/ids.ts";
import {
	bindTraceSnapshot,
	currentTraceContext,
	runWithExplicitTrace,
} from "../runtime/diagnostics/index.ts";
import type { Logger } from "../runtime/log.ts";
import { settledWithin } from "./settled-within.ts";
import type { Store } from "./store.ts";

export const ControlSignal = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("sessions.revoked"),
		sessionKeys: z.array(z.string()).min(1),
	}),
	z.object({ kind: z.literal("outbox.wakeup") }),
	z.object({
		kind: z.literal("run.wakeup"),
		hostKind: z.enum(["server", "machine"]),
		machineId: MachineId.nullable(),
	}),
	z.object({
		kind: z.literal("run.cancel"),
		runId: RunId,
		machineId: MachineId.nullable(),
	}),
	z.object({
		kind: z.literal("machine.wakeup"),
		machineId: MachineId,
	}),
	z.object({
		kind: z.literal("machine.replaced"),
		machineId: MachineId,
		connectionId: MachineConnectionId,
	}),
	z.object({
		kind: z.literal("machine.revoked"),
		machineId: MachineId,
	}),
]);
export type ControlSignal = z.infer<typeof ControlSignal>;

const EventHint = z.object({
	nodeId: z.string(),
	deliveryId: DeliveryId,
	maxSeq: z.number().int().positive(),
	traceId: TraceId.optional(),
});

const ControlEnvelope = z.object({
	nodeId: z.string(),
	signal: ControlSignal,
	traceId: TraceId.optional(),
});

export type EventSubscription = {
	replay: AsyncGenerator<TimelineEvent[], void>;
	unsubscribe(): void;
};

export type EventStream = {
	readonly nodeId: string;
	publishEvents(
		deliveryId: DeliveryId,
		events: readonly TimelineEvent[],
	): Promise<void>;
	notifyDeliverySeq(deliveryId: DeliveryId, maxSeq: number): Promise<void>;
	subscribe(
		deliveryId: DeliveryId,
		afterSeq: number,
		onEvent: (event: TimelineEvent) => void,
	): EventSubscription;
	publishControl(signal: ControlSignal): Promise<void>;
	onControl(listener: (signal: ControlSignal) => void): () => void;
	waitForSignal(
		predicate: (signal: ControlSignal) => boolean,
		timeoutMs: number,
		abortSignal?: AbortSignal,
	): Promise<boolean>;
	close(): Promise<void>;
};

const pageSize = 64;

type Subscriber = {
	cursor: number;
	recheck: boolean;
	ready: boolean;
	closed: boolean;
	buffered: Map<number, TimelineEvent>;
	catchingUp: boolean;
	onEvent: (event: TimelineEvent) => void;
	runCatchUp: (work: () => Promise<void>) => Promise<void>;
};

function deliver(sub: Subscriber, event: TimelineEvent): void {
	sub.cursor = event.seq;
	sub.onEvent(event);
}

function deliverBuffered(sub: Subscriber): boolean {
	let delivered = false;
	for (;;) {
		const next = sub.buffered.get(sub.cursor + 1);
		if (next === undefined) {
			return delivered;
		}
		sub.buffered.delete(next.seq);
		deliver(sub, next);
		delivered = true;
	}
}

const createDeliveryHub = (store: Store) => {
	const rooms = new Map<DeliveryId, Set<Subscriber>>();

	const catchUpSubscriber = (deliveryId: DeliveryId, sub: Subscriber) =>
		sub.runCatchUp(async () => {
			sub.catchingUp = true;
			try {
				while (!sub.closed) {
					const missing = await store.eventsAfter(
						deliveryId,
						sub.cursor,
						pageSize,
					);
					if (sub.closed) return;
					for (const event of missing) {
						if (event.seq <= sub.cursor) continue;
						sub.buffered.delete(event.seq);
						deliver(sub, event);
					}
					const progressed = deliverBuffered(sub);
					const remainingGap = sub.buffered.size > 0;
					if (!progressed && !remainingGap) break;
					if (remainingGap && missing.length === 0) break;
				}
			} finally {
				// Cleared before anything else runs, so no event is left in the
				// buffer of a catch-up that has already ended.
				sub.catchingUp = false;
			}
		});

	const offer = (deliveryId: DeliveryId, events: readonly TimelineEvent[]) => {
		const subs = rooms.get(deliveryId);
		if (subs === undefined || subs.size === 0 || events.length === 0) return;
		for (const sub of [...subs]) {
			if (sub.closed) continue;
			for (const event of events) {
				if (event.seq <= sub.cursor) continue;
				if (!sub.ready) {
					sub.recheck = true;
					continue;
				}
				if (sub.catchingUp) {
					sub.buffered.set(event.seq, event);
					continue;
				}
				if (event.seq === sub.cursor + 1) {
					deliver(sub, event);
					deliverBuffered(sub);
				} else {
					sub.buffered.set(event.seq, event);
					// The next event of the room tries again.
					catchUpSubscriber(deliveryId, sub).catch(() => undefined);
				}
			}
		}
	};

	const catchUpRoomTo = async (deliveryId: DeliveryId, maxSeq?: number) => {
		const subs = rooms.get(deliveryId);
		if (subs === undefined || subs.size === 0) return;
		for (const sub of subs) {
			if (!sub.closed && !sub.ready) {
				if (maxSeq === undefined || sub.cursor < maxSeq) sub.recheck = true;
			}
		}
		const active = [...subs].filter(
			(sub) =>
				!sub.closed &&
				sub.ready &&
				(maxSeq === undefined || sub.cursor < maxSeq),
		);
		if (active.length === 0) return;
		let cursor = Math.min(...active.map((sub) => sub.cursor));
		while (active.some((sub) => !sub.closed)) {
			const fetched = await store.eventsAfter(deliveryId, cursor, pageSize);
			const last = fetched.at(-1);
			if (last === undefined) break;
			offer(deliveryId, fetched);
			if (
				fetched.length < pageSize ||
				(maxSeq !== undefined && last.seq >= maxSeq)
			)
				break;
			cursor = last.seq;
		}
	};

	const catchUpAll = async () => {
		await Promise.all(
			[...rooms.keys()].map((deliveryId) => catchUpRoomTo(deliveryId)),
		);
	};

	const subscribe = (
		deliveryId: DeliveryId,
		afterSeq: number,
		onEvent: (event: TimelineEvent) => void,
	): EventSubscription => {
		const boundOnEvent = bindTraceSnapshot(onEvent);
		const runCatchUp = bindTraceSnapshot((work: () => Promise<void>) => work());
		const sub: Subscriber = {
			cursor: afterSeq,
			recheck: false,
			ready: false,
			closed: false,
			buffered: new Map(),
			catchingUp: false,
			onEvent: boundOnEvent,
			runCatchUp,
		};
		const set = rooms.get(deliveryId) ?? new Set<Subscriber>();
		set.add(sub);
		rooms.set(deliveryId, set);

		// During replay, concurrent commits only mark the cursor dirty. The
		// next pull reads them from the log instead of buffering their payloads.
		async function* replay() {
			while (!sub.closed && !sub.ready) {
				sub.recheck = false;
				const page = await store.eventsAfter(deliveryId, sub.cursor, pageSize);
				if (sub.closed) return;
				sub.ready = page.length < pageSize && !sub.recheck;
				const last = page.at(-1);
				if (last !== undefined) {
					sub.cursor = last.seq;
					yield page;
				}
			}
		}

		return {
			replay: replay(),
			unsubscribe: () => {
				sub.closed = true;
				sub.buffered.clear();
				set.delete(sub);
				if (set.size === 0 && rooms.get(deliveryId) === set)
					rooms.delete(deliveryId);
			},
		};
	};

	return { offer, catchUpRoomTo, catchUpAll, subscribe };
};

const createControlHub = () => {
	const listeners = new Set<(signal: ControlSignal) => void>();

	const emit = (signal: ControlSignal) => {
		for (const listener of [...listeners]) listener(signal);
	};

	const onControl = (listener: (signal: ControlSignal) => void) => {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};

	const waitForSignal = (
		predicate: (signal: ControlSignal) => boolean,
		timeoutMs: number,
		abortSignal?: AbortSignal,
	): Promise<boolean> => {
		if (timeoutMs <= 0 || abortSignal?.aborted) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (matched: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				abortSignal?.removeEventListener("abort", onAbort);
				off();
				resolve(matched);
			};
			const onAbort = () => finish(false);
			const off = onControl((signal) => {
				if (predicate(signal)) finish(true);
			});
			const timer = setTimeout(() => finish(false), timeoutMs);
			timer.unref();
			abortSignal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	return { emit, onControl, waitForSignal };
};

export const createLocalEventStream = ({
	store,
	nodeId = `node_${randomBytes(6).toString("hex")}`,
}: {
	store: Store;
	nodeId?: string;
}): EventStream => {
	const hub = createDeliveryHub(store);
	const control = createControlHub();

	return {
		nodeId,
		publishEvents: async (deliveryId, events) => {
			hub.offer(deliveryId, events);
		},
		notifyDeliverySeq: async (deliveryId, maxSeq) => {
			await hub.catchUpRoomTo(deliveryId, maxSeq);
		},
		subscribe: hub.subscribe,
		publishControl: async (signal) => {
			control.emit(signal);
		},
		onControl: control.onControl,
		waitForSignal: control.waitForSignal,
		close: async () => {},
	};
};

const eventsChannel = "pupa_events";
const controlChannel = "pupa_control";
const lostRetryMs = 250;
const failedRetryMs = 500;
const endWaitMs = 1_000;

interface OpenLink {
	kind: "open";
	client: pg.Client;
	listening: Promise<void>;
}

type ListenerLink =
	| OpenLink
	| { kind: "waiting"; timer: ReturnType<typeof setTimeout> }
	| { kind: "closed" };

// pg reports one broken connection several times: as an error, as an end, and
// as the failure of the query under way. Only the first one finds the link
// open, so each connection is followed by one retry.
async function openListener({
	newClient,
	onNotification,
	catchUp,
	log,
}: {
	newClient: () => pg.Client;
	onNotification: (notification: pg.Notification) => void;
	catchUp: () => Promise<void>;
	log: Logger;
}): Promise<{ close(): Promise<void> }> {
	function retryAfter(client: pg.Client, delayMs: number) {
		if (link.kind !== "open" || link.client !== client) {
			return;
		}
		client.end().catch(() => undefined);
		const timer = setTimeout(() => {
			link = connect(true);
		}, delayMs);
		timer.unref();
		link = { kind: "waiting", timer };
	}

	async function listen(client: pg.Client, isReconnect: boolean) {
		try {
			await client.connect();
			await client.query(`LISTEN ${eventsChannel}`);
			await client.query(`LISTEN ${controlChannel}`);
			if (isReconnect) {
				await catchUp();
			}
		} catch (error) {
			if (link.kind !== "closed") {
				log.error("stream.listener_failed", { error });
			}
			retryAfter(client, failedRetryMs);
		}
	}

	function connect(isReconnect: boolean): OpenLink {
		const client = newClient();
		client.on("error", () => retryAfter(client, lostRetryMs));
		client.on("end", () => retryAfter(client, lostRetryMs));
		client.on("notification", onNotification);
		return { kind: "open", client, listening: listen(client, isReconnect) };
	}

	const first = connect(false);
	let link: ListenerLink = first;
	await first.listening;

	return {
		close: async () => {
			const last = link;
			link = { kind: "closed" };
			if (last.kind === "waiting") {
				clearTimeout(last.timer);
			} else if (last.kind === "open") {
				await settledWithin(last.client.end(), endWaitMs);
			}
		},
	};
}

export const createPostgresEventStream = async ({
	databaseUrl,
	store,
	log,
	nodeId = `node_${randomBytes(6).toString("hex")}`,
	publisherPoolMax = 4,
}: {
	databaseUrl: string;
	store: Store;
	log: Logger;
	nodeId?: string;
	publisherPoolMax?: number;
}): Promise<EventStream> => {
	const hub = createDeliveryHub(store);
	const control = createControlHub();
	const { default: postgres } = await import("pg");
	const publisher = new postgres.Pool({
		connectionString: databaseUrl,
		max: Math.max(1, publisherPoolMax),
		application_name: "pupa-stream-pub",
	});
	publisher.on("error", () => undefined);

	let closed = false;

	const handleNotification = (msg: pg.Notification) => {
		if (msg.payload === undefined) return;
		try {
			const parsed: unknown = JSON.parse(msg.payload);
			if (msg.channel === eventsChannel) {
				const hint = EventHint.safeParse(parsed);
				if (hint.success && hint.data.nodeId !== nodeId) {
					const { deliveryId, maxSeq, traceId } = hint.data;
					const catchUp = () =>
						hub.catchUpRoomTo(deliveryId, maxSeq).catch(() => undefined);
					void (traceId === undefined
						? catchUp()
						: runWithExplicitTrace(traceId, catchUp));
				}
			} else if (msg.channel === controlChannel) {
				const envelope = ControlEnvelope.safeParse(parsed);
				if (envelope.success && envelope.data.nodeId !== nodeId) {
					const { signal, traceId } = envelope.data;
					if (traceId === undefined) {
						control.emit(signal);
					} else {
						runWithExplicitTrace(traceId, () => control.emit(signal));
					}
				}
			}
		} catch {
			// Not one of ours: any program can notify on these channels.
		}
	};

	const listener = await openListener({
		newClient: () =>
			new postgres.Client({
				connectionString: databaseUrl,
				application_name: "pupa-stream-sub",
			}),
		onNotification: handleNotification,
		catchUp: hub.catchUpAll,
		log,
	});

	const sendNotify = async (
		channel: string,
		payload: Record<string, unknown>,
	) => {
		if (closed) return;
		const traceId = currentTraceContext()?.traceId;
		const wirePayload =
			traceId === undefined ? payload : { ...payload, traceId };
		await publisher
			.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify(wirePayload)])
			.catch((error: unknown) => {
				if (!closed) log.error("stream.notify_failed", { channel, error });
			});
	};

	return {
		nodeId,
		publishEvents: async (deliveryId, events) => {
			if (events.length === 0) return;
			hub.offer(deliveryId, events);
			const maxSeq = events.at(-1)?.seq;
			if (maxSeq !== undefined) {
				await sendNotify(eventsChannel, { nodeId, deliveryId, maxSeq });
			}
		},
		notifyDeliverySeq: async (deliveryId, maxSeq) => {
			await hub.catchUpRoomTo(deliveryId, maxSeq);
			await sendNotify(eventsChannel, { nodeId, deliveryId, maxSeq });
		},
		subscribe: hub.subscribe,
		publishControl: async (signal) => {
			control.emit(signal);
			await sendNotify(controlChannel, { nodeId, signal });
		},
		onControl: control.onControl,
		waitForSignal: control.waitForSignal,
		close: async () => {
			if (closed) return;
			closed = true;
			await listener.close();
			await publisher.end().catch(() => undefined);
		},
	};
};
