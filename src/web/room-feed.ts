import { useEffect, useSyncExternalStore } from "react";
import type { TimelineEvent } from "../contract/events.ts";
import type { DeliveryId, UserId } from "../contract/ids.ts";
import { emptyRoom, type RoomState, reduceRoom } from "../contract/room.ts";
import { pathOf } from "../contract/route.ts";
import { webApi } from "../contract/web-api.ts";
import { confirmAccount } from "./api.ts";

export type Connection = "connecting" | "live" | "reconnecting" | "broken";
export type RoomFeed = { state: RoomState; connection: Connection };

const initialFeed: RoomFeed = { state: emptyRoom, connection: "connecting" };
const feeds = new Map<DeliveryId, RoomFeed>();
const listeners = new Set<() => void>();
let account: UserId | null = null;
let generation = 0;

const feedOf = (id: DeliveryId) => feeds.get(id) ?? initialFeed;

const notify = () => {
	for (const listener of listeners) listener();
};

export const currentAccount = () => account;

export const switchAccount = (next: UserId | null) => {
	if (next === account) return;
	account = next;
	generation += 1;
	feeds.clear();
	notify();
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

const parseEvent = (data: string): TimelineEvent | null => {
	try {
		const parsed = webApi.events.reply.safeParse(JSON.parse(data));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
};

const retryDelayMs = (failures: number) => Math.min(500 * 2 ** failures, 8000);

const connect = (id: DeliveryId): (() => void) => {
	const born = generation;
	const update = (change: (feed: RoomFeed) => RoomFeed) => {
		if (born !== generation) return;
		feeds.set(id, change(feedOf(id)));
		notify();
	};
	let cursor = feedOf(id).state.lastSeq;
	let pending: TimelineEvent[] = [];
	let frame = 0;
	let failures = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let source: EventSource | undefined;
	let reopened = false;

	const setConnection = (connection: Connection) =>
		update((feed) => ({ ...feed, connection }));

	const flush = () => {
		frame = 0;
		const batch = pending;
		pending = [];
		update((feed) => ({
			...feed,
			state: batch.reduce(reduceRoom, feed.state),
		}));
	};

	const stop = () => {
		source?.close();
		clearTimeout(retry);
		cancelAnimationFrame(frame);
	};

	const open = () => {
		const current = new EventSource(
			`${pathOf(webApi.events, { id })}?after=${cursor}`,
		);
		source = current;
		current.onopen = () => {
			failures = 0;
			setConnection("live");
			if (reopened) void confirmAccount(account);
			reopened = true;
		};
		current.onmessage = (message: MessageEvent<string>) => {
			const event = parseEvent(message.data);
			if (event === null) {
				stop();
				setConnection("broken");
				return;
			}
			cursor = Math.max(cursor, event.seq);
			pending.push(event);
			if (frame === 0) frame = requestAnimationFrame(flush);
		};
		current.onerror = () => {
			setConnection("reconnecting");
			if (current.readyState !== EventSource.CLOSED) return;
			void confirmAccount(account);
			retry = setTimeout(open, retryDelayMs(failures));
			failures += 1;
		};
	};

	setConnection("connecting");
	open();
	return stop;
};

export const useRoomFeed = (id: DeliveryId): RoomFeed => {
	useEffect(() => connect(id), [id]);
	return useSyncExternalStore(subscribe, () => feedOf(id));
};
