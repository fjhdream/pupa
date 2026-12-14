import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type {
	EventBody,
	TimelineEvent,
} from "../../../../packages/contract/src/events.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import type { EventStream } from "../../event-stream.ts";
import {
	type DeliveryRecord,
	type OutboxInsert,
	StaleRoomLeaseError,
} from "../../store.ts";
import type { RoomsStore } from "./store.ts";

const detached = new AsyncResource("pupa-room-notify");

export type EventBodies =
	| readonly EventBody[]
	| ((state: RoomState) => readonly EventBody[]);

export type Room = {
	readonly delivery: DeliveryRecord;
	state(): RoomState;
	epoch(): number;
	replayedEventsCount(): number;
	isBusy(): boolean;
	lastUsedAt(): number;
	sync(): Promise<void>;
	transaction<T>(work: () => Promise<T>): Promise<T>;
	append(bodies: EventBodies): Promise<TimelineEvent[]>;
	attach(
		after: number,
		listener: (event: TimelineEvent) => void,
	): Promise<{ replay: TimelineEvent[]; unsubscribe(): void }>;
	passivate(): Promise<void>;
};

type TurnContext = {
	epoch: number;
	committedEvents: TimelineEvent[];
	hasQueuedRuns: boolean;
};

export type RoomActorOptions = {
	store: RoomsStore;
	delivery: DeliveryRecord;
	holderId: string;
	eventStream?: EventStream;
	onOutboxCommitted?: () => void;
	onEvict?: () => void;
	leaseTtlMs?: number;
	leaseWaitTimeoutMs?: number;
	snapshotEveryEvents?: number;
	now?: () => number;
};

const outboxForEvents = (
	deliveryId: DeliveryRecord["id"],
	state: RoomState,
	events: readonly TimelineEvent[],
	at: string,
): OutboxInsert[] => {
	if (events.length === 0) return [];
	const items: OutboxInsert[] = [];
	const firstSeq = events[0]?.seq;
	const lastSeq = events.at(-1)?.seq;
	if (firstSeq !== undefined && lastSeq !== undefined) {
		items.push({
			id: `obx_evt_${deliveryId}_${firstSeq}_${lastSeq}`,
			topic: "room.events",
			deliveryId,
			payload: { fromSeq: firstSeq, toSeq: lastSeq },
			createdAt: at,
		});
	}
	for (const event of events) {
		if (event.kind !== "run.queued") continue;
		const member = state.members.find(
			(candidate) => candidate.id === event.run.agentId,
		);
		const agent = member?.kind === "agent" ? member.agent : undefined;
		items.push({
			id: `obx_run_${event.run.id}`,
			topic: "run.queued",
			deliveryId,
			runId: event.run.id,
			agentId: event.run.agentId,
			eventSeq: event.seq,
			payload: {
				run: event.run,
				queuedSeq: event.seq,
				hostKind: agent?.host.kind ?? "server",
				machineId: agent?.host.kind === "machine" ? agent.host.machineId : null,
				machineName:
					agent?.host.kind === "machine" ? agent.host.machineName : null,
				runner: agent?.runner ?? "claude-code",
			},
			createdAt: at,
		});
	}
	return items;
};

export const openRoom = async ({
	store,
	delivery,
	holderId,
	eventStream,
	onOutboxCommitted,
	onEvict,
	leaseTtlMs = 1_500,
	leaseWaitTimeoutMs = 10_000,
	snapshotEveryEvents = 50,
	now = () => Date.now(),
}: RoomActorOptions): Promise<Room> => {
	const turnScope = new AsyncLocalStorage<TurnContext>();
	const snapshot = await store.roomSnapshot(delivery.id);
	let snapshotSeq = snapshot?.seq ?? 0;
	const initialDelta = await store.eventsAfter(delivery.id, snapshotSeq);
	let replayed = initialDelta.length;
	let state = initialDelta.reduce(reduceRoom, snapshot?.state ?? emptyRoom);
	let currentEpoch = 0;
	let activeTurns = 0;
	let queuedTurns = 0;
	let usedAt = now();
	let evicted = false;
	let turnChain: Promise<void> = Promise.resolve();
	const localListeners = new Set<(event: TimelineEvent) => void>();

	const enqueueTurn = <T>(work: () => Promise<T>): Promise<T> => {
		queuedTurns += 1;
		const run = turnChain.then(work).finally(() => {
			queuedTurns -= 1;
		});
		turnChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const acquireLeaseWithRetry = async () => {
		const deadline = now() + leaseWaitTimeoutMs;
		let delayMs = 8;
		for (;;) {
			const nowMs = now();
			const nowIso = new Date(nowMs).toISOString();
			const expiresAtIso = new Date(nowMs + leaseTtlMs).toISOString();
			const lease = await store.acquireRoomLease(
				delivery.id,
				holderId,
				nowIso,
				expiresAtIso,
			);
			if (lease !== undefined) return lease;
			if (now() >= deadline) {
				throw new StaleRoomLeaseError(delivery.id, currentEpoch);
			}
			await sleep(delayMs);
			delayMs = Math.min(delayMs * 2, 50);
		}
	};

	const notifyCommitted = (
		events: readonly TimelineEvent[],
		hasQueuedRuns: boolean,
	) => {
		if (events.length === 0) return;
		detached.runInAsyncScope(() => {
			for (const event of events) {
				for (const listener of [...localListeners]) listener(event);
			}
		});
		if (eventStream !== undefined) {
			void eventStream.publishEvents(delivery.id, events);
		}
		if (hasQueuedRuns) {
			onOutboxCommitted?.();
		}
	};

	const runOuterTurn = <T>(work: () => Promise<T>): Promise<T> =>
		enqueueTurn(async () => {
			activeTurns += 1;
			usedAt = now();
			let renewalTimer: ReturnType<typeof setInterval> | undefined;
			let acquiredEpoch = currentEpoch;
			let committedEvents: TimelineEvent[] = [];
			let hasQueuedRuns = false;
			let result: T;
			try {
				const lease = await acquireLeaseWithRetry();
				acquiredEpoch = lease.epoch;
				const delta = await store.eventsAfter(delivery.id, state.lastSeq);
				if (delta.length > 0) {
					if (lease.epoch !== currentEpoch) {
						replayed += delta.length;
					}
					state = delta.reduce(reduceRoom, state);
				}
				currentEpoch = lease.epoch;
				const renewEveryMs = Math.max(50, Math.floor(leaseTtlMs / 3));
				renewalTimer = setInterval(() => {
					const nextExpiry = new Date(now() + leaseTtlMs).toISOString();
					void store
						.renewRoomLease(delivery.id, holderId, acquiredEpoch, nextExpiry)
						.catch(() => undefined);
				}, renewEveryMs);
				renewalTimer.unref();

				const context: TurnContext = {
					epoch: acquiredEpoch,
					committedEvents: [],
					hasQueuedRuns: false,
				};
				const priorState = state;
				const priorSnapshotSeq = snapshotSeq;
				try {
					result = await store.transaction(delivery.id, () =>
						turnScope.run(context, work),
					);
				} catch (error) {
					state = priorState;
					snapshotSeq = priorSnapshotSeq;
					if (error instanceof StaleRoomLeaseError) {
						evicted = true;
						onEvict?.();
					}
					throw error;
				}
				committedEvents = context.committedEvents;
				hasQueuedRuns = context.hasQueuedRuns;
			} finally {
				if (renewalTimer !== undefined) clearInterval(renewalTimer);
				activeTurns -= 1;
				usedAt = now();
				if (activeTurns === 0 && !evicted && acquiredEpoch > 0) {
					await store
						.parkRoomLease(delivery.id, holderId, acquiredEpoch)
						.catch(() => undefined);
				}
			}
			notifyCommitted(committedEvents, hasQueuedRuns);
			return result;
		});

	const sync = (): Promise<void> => {
		if (turnScope.getStore() !== undefined) {
			return Promise.resolve();
		}
		return enqueueTurn(async () => {
			usedAt = now();
			const delta = await store.eventsAfter(delivery.id, state.lastSeq);
			if (delta.length > 0) {
				state = delta.reduce(reduceRoom, state);
			}
		});
	};

	const transaction = <T>(work: () => Promise<T>): Promise<T> => {
		if (turnScope.getStore() !== undefined) {
			return store.transaction(delivery.id, work);
		}
		return runOuterTurn(work);
	};

	const append = (bodies: EventBodies): Promise<TimelineEvent[]> =>
		transaction(async () => {
			const context = turnScope.getStore();
			if (context === undefined) {
				throw new Error("Room append requires an active lease turn.");
			}
			const resolved = typeof bodies === "function" ? bodies(state) : bodies;
			if (resolved.length === 0) return [];
			const at = new Date(now()).toISOString();
			const events = resolved.map(
				(body, index): TimelineEvent => ({
					deliveryId: delivery.id,
					seq: state.lastSeq + 1 + index,
					at,
					...body,
				}),
			);
			const nextState = events.reduce(reduceRoom, state);
			const outboxItems = outboxForEvents(delivery.id, nextState, events, at);
			const shouldSnapshot =
				snapshotEveryEvents > 0 &&
				nextState.lastSeq - snapshotSeq >= snapshotEveryEvents;
			await store.appendRoomEvents({
				deliveryId: delivery.id,
				holderId,
				epoch: context.epoch,
				events,
				outboxItems,
				...(shouldSnapshot
					? {
							snapshot: {
								seq: nextState.lastSeq,
								state: nextState,
								updatedAt: at,
							},
						}
					: {}),
			});
			state = nextState;
			if (shouldSnapshot) snapshotSeq = nextState.lastSeq;
			context.committedEvents.push(...events);
			if (events.some((event) => event.kind === "run.queued")) {
				context.hasQueuedRuns = true;
			}
			return events;
		});

	return {
		delivery,
		state: () => state,
		epoch: () => currentEpoch,
		replayedEventsCount: () => replayed,
		isBusy: () => queuedTurns > 0 || activeTurns > 0 || localListeners.size > 0,
		lastUsedAt: () => usedAt,
		sync,
		transaction,
		append,
		attach: async (after, listener) => {
			if (eventStream !== undefined) {
				const sub = eventStream.subscribe(delivery.id, after, listener);
				try {
					return {
						replay: (await Array.fromAsync(sub.replay)).flat(),
						unsubscribe: sub.unsubscribe,
					};
				} catch (error) {
					sub.unsubscribe();
					throw error;
				}
			}
			return store.transaction(delivery.id, async () => {
				localListeners.add(listener);
				const replay = await store.eventsAfter(delivery.id, after);
				return {
					replay,
					unsubscribe: () => {
						localListeners.delete(listener);
					},
				};
			});
		},
		passivate: async () => {
			if (evicted) return;
			evicted = true;
			if (state.lastSeq > snapshotSeq) {
				await store
					.saveRoomSnapshot(
						delivery.id,
						state.lastSeq,
						state,
						new Date(now()).toISOString(),
					)
					.catch(() => undefined);
				snapshotSeq = state.lastSeq;
			}
			if (currentEpoch > 0) {
				await store
					.releaseRoomLease(delivery.id, holderId, currentEpoch)
					.catch(() => undefined);
			}
		},
	};
};
