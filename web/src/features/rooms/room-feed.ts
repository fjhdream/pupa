import type { TimelineEvent } from "@pupa/contract/events.ts";
import type { DeliveryId, UserId } from "@pupa/contract/ids.ts";
import { emptyRoom, type RoomState, reduceRoom } from "@pupa/contract/room.ts";
import { pathOf } from "@pupa/contract/route.ts";
import { contractQuery, contractVersion } from "@pupa/contract/version.ts";
import { webApi } from "@pupa/contract/web-api.ts";
import { useEffect, useSyncExternalStore } from "react";
import { confirmAccount } from "../../api.ts";
import { mark, measure, perfNow, recordPhase } from "../../perf.ts";
import type { Connection } from "./connection.ts";
import { readFeedFrame } from "./feed-frame.ts";

export type { Connection };
// stale: the feed skipped at least one event it could not read, so the
// room may be missing something until the page is refreshed.
export type RoomFeed = {
	state: RoomState;
	connection: Connection;
	stale: boolean;
};

const initialFeed: RoomFeed = {
	state: emptyRoom,
	connection: "connecting",
	stale: false,
};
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
	let firstFrameSeen = false;

	const setConnection = (connection: Connection) =>
		update((feed) => ({ ...feed, connection }));

	const flush = () => {
		const f0 = perfNow();
		frame = 0;
		const batch = pending;
		pending = [];
		update((feed) => {
			const r0 = perfNow();
			const state = batch.reduce(reduceRoom, feed.state);
			recordPhase("reduceRoom", r0);
			return { ...feed, state };
		});
		recordPhase("feedFlush", f0);
	};

	const stop = () => {
		source?.close();
		clearTimeout(retry);
		cancelAnimationFrame(frame);
	};

	const open = () => {
		const current = new EventSource(
			`${pathOf(webApi.events, { id })}?after=${cursor}&${contractQuery}=${contractVersion.web}`,
		);
		source = current;
		current.onopen = () => {
			if (!reopened) {
				mark("pupa:feed-open");
				measure("pupa:room-open-to-feed", "pupa:room-open", "pupa:feed-open");
			}
			failures = 0;
			setConnection("live");
			if (reopened) void confirmAccount(account);
			reopened = true;
		};
		current.onmessage = (message: MessageEvent<string>) => {
			if (!firstFrameSeen) {
				firstFrameSeen = true;
				mark("pupa:feed-first-frame");
				measure(
					"pupa:room-open-to-first-frame",
					"pupa:room-open",
					"pupa:feed-first-frame",
				);
			}
			const t0 = perfNow();
			const read = readFeedFrame(message.data);
			recordPhase("readFeedFrame", t0);
			if (read.kind === "malformed") {
				stop();
				setConnection("broken");
				return;
			}
			if (read.kind === "unrecognized") {
				cursor = Math.max(cursor, read.seq);
				update((feed) => (feed.stale ? feed : { ...feed, stale: true }));
				return;
			}
			const { event } = read;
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
