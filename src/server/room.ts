import { AsyncResource } from "node:async_hooks";
import type {
	EventBody,
	TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../packages/contract/src/room.ts";
import type { DeliveryRecord, Store } from "./store.ts";

const detached = new AsyncResource("pupa-room-notify");

export type EventBodies =
	| readonly EventBody[]
	| ((state: RoomState) => readonly EventBody[]);

export type Room = {
	readonly delivery: DeliveryRecord;
	state(): RoomState;
	append(bodies: EventBodies): Promise<TimelineEvent[]>;
	attach(
		after: number,
		listener: (event: TimelineEvent) => void,
	): Promise<{ replay: TimelineEvent[]; unsubscribe(): void }>;
};

export const openRoom = async (
	store: Store,
	delivery: DeliveryRecord,
): Promise<Room> => {
	let history = await store.eventsAfter(delivery.id, 0);
	let state = history.reduce(reduceRoom, emptyRoom);
	const listeners = new Set<(event: TimelineEvent) => void>();

	return {
		delivery,
		state: () => state,
		append: (bodies) => {
			let watchers: Array<(event: TimelineEvent) => void> = [];
			return store
				.transaction(async () => {
					const resolved =
						typeof bodies === "function" ? bodies(state) : bodies;
					const at = new Date().toISOString();
					const events = resolved.map(
						(body, index): TimelineEvent => ({
							deliveryId: delivery.id,
							seq: state.lastSeq + 1 + index,
							at,
							...body,
						}),
					);
					await store.insertEvents(events);
					history = history.concat(events);
					state = events.reduce(reduceRoom, state);
					watchers = [...listeners];
					return events;
				})
				.then((events) => {
					detached.runInAsyncScope(() => {
						for (const event of events) {
							for (const listener of watchers) listener(event);
						}
					});
					return events;
				});
		},
		attach: (after, listener) =>
			store.transaction(async () => {
				listeners.add(listener);
				return {
					replay: history.filter((event) => event.seq > after),
					unsubscribe: () => {
						listeners.delete(listener);
					},
				};
			}),
	};
};
