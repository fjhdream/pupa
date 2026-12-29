import type { TimelineEvent } from "@pupa/contract/events.ts";
import type { DeliveryId, TraceId } from "@pupa/contract/ids.ts";
import { emptyRoom, type RoomState, reduceRoom } from "@pupa/contract/room.ts";
import { messagePageSize } from "@pupa/contract/web-api.ts";
import { webDiagnostics } from "../../diagnostics/hub.ts";
import type { Connection } from "./connection.ts";
import { archivedMessage } from "./feed-frame.ts";

export interface RoomFeed {
	state: RoomState;
	connection: Connection;
	stale: boolean;
	consecutiveFailures: number;
	stalledSinceMs: number | null;
	lastTraceId?: TraceId;
	unrecognizedKinds: readonly string[];
}

export const initialFeed: RoomFeed = {
	state: emptyRoom,
	connection: "connecting",
	stale: false,
	consecutiveFailures: 0,
	stalledSinceMs: null,
	unrecognizedKinds: [],
};

const noFailures = { consecutiveFailures: 0, stalledSinceMs: null };

/** A new stream. The failures of the one before it say nothing about this one. */
export function connectingFeed(feed: RoomFeed): RoomFeed {
	return { ...feed, ...noFailures, connection: "connecting" };
}

export function openedFeed(feed: RoomFeed): RoomFeed {
	return { ...feed, ...noFailures, connection: "live" };
}

export function failedFeed(feed: RoomFeed, nowMs: number): RoomFeed {
	return {
		...feed,
		connection: "reconnecting",
		consecutiveFailures: feed.consecutiveFailures + 1,
		stalledSinceMs: feed.stalledSinceMs ?? nowMs,
	};
}

/** An event this page cannot read. The room it shows is missing something. */
export function staleFeed(feed: RoomFeed, kind: string | undefined): RoomFeed {
	const known = feed.unrecognizedKinds;
	const isNew =
		kind !== undefined && !known.includes(kind) && known.length < 16;
	if (feed.stale && !isNew) return feed;
	return {
		...feed,
		stale: true,
		unrecognizedKinds: isNew ? [...known, kind] : known,
	};
}

function ignoredEvent(
	event: TimelineEvent,
	state: RoomState,
	next: RoomState,
): { event: string; fields: Record<string, unknown> } | null {
	if (event.seq <= state.lastSeq) {
		return {
			event: "room.event_dropped_seq",
			fields: { seq: event.seq, lastSeq: state.lastSeq, kind: event.kind },
		};
	}
	if (
		event.kind === "workspace.updated" &&
		next.workspaces === state.workspaces
	) {
		return {
			event: "room.workspace_update_ignored",
			fields: { seq: event.seq, workspaceId: event.workspaceId },
		};
	}
	if (
		event.kind === "context.patched" &&
		event.patches.length > 0 &&
		next.context === state.context
	) {
		return {
			event: "room.context_patch_ignored",
			fields: { seq: event.seq },
		};
	}
	return null;
}

export function applyEvents(
	room: RoomState,
	batch: readonly TimelineEvent[],
	stream: { deliveryId: DeliveryId; traceId: TraceId | undefined },
): RoomState {
	let state = room;
	for (const event of batch) {
		const next = reduceRoom(state, event);
		const ignored = ignoredEvent(event, state, next);
		if (ignored !== null) {
			webDiagnostics.recordEvent({
				level: "info",
				domain: "sse",
				event: ignored.event,
				traceId: stream.traceId,
				fields: { deliveryId: stream.deliveryId, ...ignored.fields },
			});
		}
		state = next;
	}
	return state;
}

/** The last event whose message body can leave memory. At least one full page stays. */
export function archiveCutoff(lastSeq: number) {
	return (Math.floor(lastSeq / messagePageSize) - 1) * messagePageSize;
}

/** Drops the message bodies from item `from` up to the cutoff, and says where to go on. */
export function archiveMessages(
	state: RoomState,
	from: number,
	cutoff: number,
): { state: RoomState; next: number } {
	let items: Array<(typeof state.items)[number]> | undefined;
	let next = from;
	for (; next < state.items.length; next++) {
		const item = state.items[next];
		if (!item || item.seq > cutoff) break;
		if (item.kind !== "message" || "pageSeq" in item.message) continue;
		items ??= [...state.items];
		items[next] = {
			...item,
			message: archivedMessage(item.seq, item.message),
		};
	}
	return { state: items ? { ...state, items } : state, next };
}
