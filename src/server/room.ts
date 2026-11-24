import type { Delivery } from "../shared/api.ts";
import type { EventBody, TimelineEvent } from "../shared/events.ts";
import { emptyRoom, type RoomState, reduceRoom } from "../shared/room.ts";
import type { Store } from "./store.ts";

export type Room = {
	readonly delivery: Delivery;
	state(): RoomState;
	append(bodies: readonly EventBody[]): TimelineEvent[];
	eventsAfter(seq: number): TimelineEvent[];
	subscribe(listener: (event: TimelineEvent) => void): () => void;
};

export const openRoom = (store: Store, delivery: Delivery): Room => {
	let state = store.eventsAfter(delivery.id, 0).reduce(reduceRoom, emptyRoom);
	const listeners = new Set<(event: TimelineEvent) => void>();

	return {
		delivery,
		state: () => state,
		append: (bodies) => {
			const at = new Date().toISOString();
			const events = bodies.map(
				(body, index): TimelineEvent => ({
					deliveryId: delivery.id,
					seq: state.lastSeq + 1 + index,
					at,
					...body,
				}),
			);
			store.insertEvents(events);
			state = events.reduce(reduceRoom, state);
			for (const event of events) {
				for (const listener of listeners) listener(event);
			}
			return events;
		},
		eventsAfter: (seq) => store.eventsAfter(delivery.id, seq),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
};
