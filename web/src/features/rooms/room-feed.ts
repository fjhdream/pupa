import type { TimelineEvent } from "@pupa/contract/events.ts";
import {
	type DeliveryId,
	newId,
	type TraceId,
	type UserId,
} from "@pupa/contract/ids.ts";
import { emptyRoom, type RoomState, reduceRoom } from "@pupa/contract/room.ts";
import { pathOf } from "@pupa/contract/route.ts";
import {
	contractQuery,
	contractVersion,
	traceIdQuery,
} from "@pupa/contract/version.ts";
import { webApi } from "@pupa/contract/web-api.ts";
import { useEffect, useSyncExternalStore } from "react";
import { confirmAccount } from "../../api.ts";
import { webDiagnostics } from "../../diagnostics/hub.ts";
import { mark, measure, perfNow, recordPhase } from "../../perf.ts";
import type { Connection } from "./connection.ts";
import { readFeedFrame } from "./feed-frame.ts";

export type RoomFeed = {
	state: RoomState;
	connection: Connection;
	stale: boolean;
	consecutiveFailures: number;
	stalledSinceMs: number | null;
	lastTraceId?: TraceId;
	unrecognizedKinds: readonly string[];
};

const initialFeed: RoomFeed = {
	state: emptyRoom,
	connection: "connecting",
	stale: false,
	consecutiveFailures: 0,
	stalledSinceMs: null,
	unrecognizedKinds: [],
};
const feeds = new Map<DeliveryId, RoomFeed>();
const listeners = new Set<() => void>();
let account: UserId | null = null;
let generation = 0;
let activeDeliveryId: DeliveryId | null = null;

const feedOf = (id: DeliveryId) => feeds.get(id) ?? initialFeed;

webDiagnostics.registerContributor({
	id: "sse",
	priority: 80,
	collectSync: () => {
		const id = activeDeliveryId;
		if (id === null) return undefined;
		const feed = feedOf(id);
		return {
			source: "room_sse",
			deliveryId: id,
			connection: feed.connection,
			stale: feed.stale,
			lastSeq: feed.state.lastSeq,
			consecutiveFailures: feed.consecutiveFailures,
			...(feed.stalledSinceMs !== null
				? { stalledMs: Math.max(0, Date.now() - feed.stalledSinceMs) }
				: {}),
			...(feed.lastTraceId !== undefined
				? { lastTraceId: feed.lastTraceId }
				: {}),
			...(feed.unrecognizedKinds.length > 0
				? { unrecognizedKinds: feed.unrecognizedKinds }
				: {}),
			memberCount: feed.state.members.length,
			runCount: feed.state.runs.size,
			workspaceCount: feed.state.workspaces.size,
			trackedFeeds: feeds.size,
		};
	},
});

webDiagnostics.registerContributor({
	id: "workspaces",
	priority: 75,
	collectSync: () => {
		const ws = activeDeliveryId
			? [...feedOf(activeDeliveryId).state.workspaces.values()]
			: [];
		return ws.length
			? {
					deliveryId: activeDeliveryId,
					workspaces: ws.map(({ id, backing, syncMode, remoteRevision }) => ({
						id,
						backing: backing.kind,
						syncMode,
						rev: remoteRevision,
					})),
				}
			: undefined;
	},
});

const notify = () => {
	for (const listener of listeners) listener();
};

export const currentAccount = () => account;

export const switchAccount = (next: UserId | null): boolean => {
	if (next === account) return false;
	account = next;
	generation += 1;
	activeDeliveryId = null;
	feeds.clear();
	notify();
	return true;
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

const retryDelayMs = (failures: number) => Math.min(500 * 2 ** failures, 8000);

const appendKind = (
	existing: readonly string[],
	kind: string | undefined,
): readonly string[] => {
	if (kind === undefined || existing.includes(kind) || existing.length >= 16) {
		return existing;
	}
	return [...existing, kind];
};

const connect = (id: DeliveryId): (() => void) => {
	activeDeliveryId = id;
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
	let currentTraceId: TraceId | undefined;

	const setConnection = (connection: Connection) =>
		update((feed) => ({ ...feed, connection }));

	const flush = () => {
		const f0 = perfNow();
		frame = 0;
		const batch = pending;
		pending = [];
		update((feed) => {
			const r0 = perfNow();
			let state = feed.state;
			for (const event of batch) {
				const next = reduceRoom(state, event);
				if (event.seq <= state.lastSeq) {
					webDiagnostics.recordEvent({
						level: "warn",
						domain: "sse",
						event: "room.event_dropped_seq",
						traceId: currentTraceId,
						fields: {
							deliveryId: id,
							seq: event.seq,
							lastSeq: state.lastSeq,
							kind: event.kind,
						},
					});
				} else if (
					event.kind === "workspace.updated" &&
					next.workspaces === state.workspaces
				) {
					webDiagnostics.recordEvent({
						level: "warn",
						domain: "sse",
						event: "room.workspace_update_ignored",
						traceId: currentTraceId,
						fields: {
							deliveryId: id,
							seq: event.seq,
							workspaceId: event.workspaceId,
						},
					});
				} else if (
					event.kind === "context.patched" &&
					event.patches.length > 0 &&
					next.context === state.context
				) {
					webDiagnostics.recordEvent({
						level: "warn",
						domain: "sse",
						event: "room.context_patch_ignored",
						traceId: currentTraceId,
						fields: { deliveryId: id, seq: event.seq },
					});
				}
				state = next;
			}
			recordPhase("reduceRoom", r0);
			return { ...feed, state };
		});
		recordPhase("feedFlush", f0);
	};

	const stopStream = () => {
		source?.close();
		clearTimeout(retry);
		cancelAnimationFrame(frame);
	};

	const open = () => {
		if (born !== generation) return;
		const sseTraceId = newId.trace();
		currentTraceId = sseTraceId;
		update((feed) => ({ ...feed, lastTraceId: sseTraceId }));
		const current = new EventSource(
			`${pathOf(webApi.events, { id })}?after=${cursor}&${contractQuery}=${contractVersion.web}&${traceIdQuery}=${sseTraceId}`,
		);
		source = current;
		current.onopen = () => {
			if (born !== generation) return;
			if (!reopened) {
				mark("pupa:feed-open");
				measure("pupa:room-open-to-feed", "pupa:room-open", "pupa:feed-open");
			}
			failures = 0;
			update((feed) => ({
				...feed,
				connection: "live",
				consecutiveFailures: 0,
				stalledSinceMs: null,
			}));
			if (reopened) void confirmAccount(account);
			reopened = true;
		};
		current.onmessage = (message: MessageEvent<string>) => {
			if (born !== generation) return;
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
				webDiagnostics.recordEvent({
					level: "error",
					domain: "sse",
					event: "feed.frame_malformed",
					traceId: sseTraceId,
					fields: {
						deliveryId: id,
						lastSeq: cursor,
						byteLength: read.byteLength,
						snippet: read.snippet,
					},
				});
				stopStream();
				setConnection("broken");
				return;
			}
			if (read.kind === "unrecognized") {
				cursor = Math.max(cursor, read.seq);
				webDiagnostics.recordEvent({
					level: "warn",
					domain: "sse",
					event: "feed.frame_unrecognized",
					traceId: sseTraceId,
					fields: {
						deliveryId: id,
						seq: read.seq,
						...(read.eventKind !== undefined
							? { eventKind: read.eventKind }
							: {}),
					},
				});
				update((feed) => {
					const unrecognizedKinds = appendKind(
						feed.unrecognizedKinds,
						read.eventKind,
					);
					return feed.stale && unrecognizedKinds === feed.unrecognizedKinds
						? feed
						: { ...feed, stale: true, unrecognizedKinds };
				});
				return;
			}
			const { event } = read;
			cursor = Math.max(cursor, event.seq);
			pending.push(event);
			if (frame === 0) frame = requestAnimationFrame(flush);
		};
		current.onerror = () => {
			if (born !== generation) return;
			const nextFailures = failures + 1;
			failures = nextFailures;
			const nowMs = Date.now();
			update((feed) => ({
				...feed,
				connection: "reconnecting",
				consecutiveFailures: nextFailures,
				stalledSinceMs: feed.stalledSinceMs ?? nowMs,
			}));
			webDiagnostics.recordEvent({
				level: nextFailures >= 3 ? "error" : "warn",
				domain: "sse",
				event: "feed.reconnect_error",
				traceId: sseTraceId,
				fields: {
					deliveryId: id,
					lastSeq: cursor,
					failures: nextFailures,
					readyState: current.readyState,
				},
			});
			if (current.readyState !== EventSource.CLOSED) return;
			void confirmAccount(account);
			retry = setTimeout(open, retryDelayMs(nextFailures - 1));
		};
	};

	setConnection("connecting");
	open();
	return () => {
		stopStream();
		if (activeDeliveryId === id) activeDeliveryId = null;
	};
};

export const useRoomFeed = (id: DeliveryId): RoomFeed => {
	useEffect(() => connect(id), [id]);
	return useSyncExternalStore(subscribe, () => feedOf(id));
};
