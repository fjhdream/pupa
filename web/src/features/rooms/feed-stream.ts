import type { TimelineEvent } from "@pupa/contract/events.ts";
import { type DeliveryId, newTraceId } from "@pupa/contract/ids.ts";
import { pathOf } from "@pupa/contract/route.ts";
import {
	contractQuery,
	contractVersion,
	traceIdQuery,
} from "@pupa/contract/version.ts";
import { messagePageSize, webApi } from "@pupa/contract/web-api.ts";
import { webDiagnostics } from "../../diagnostics/hub.ts";
import { mark, measure, perfNow, recordPhase } from "../../perf.ts";
import {
	applyEvents,
	archiveCutoff,
	archiveMessages,
	connectingFeed,
	failedFeed,
	openedFeed,
	type RoomFeed,
	staleFeed,
} from "./feed-apply.ts";
import { readFeedFrame } from "./feed-frame.ts";

export interface FeedHost {
	readonly publish: (feed: RoomFeed) => void;
	/** The stream ended or came back. The session may have changed meanwhile. */
	readonly confirmAccount: () => void;
}

function retryDelayMs(failures: number) {
	return Math.min(500 * 2 ** (failures - 1), 8000);
}

/** Streams a room from the feed's last event until the returned function runs. */
export function streamFeed(
	id: DeliveryId,
	from: RoomFeed,
	host: FeedHost,
): () => void {
	let reduced = from;
	let replayEnd: number | undefined;
	let nextToArchive = 0;
	let cursor = from.state.lastSeq;
	let pending: TimelineEvent[] = [];
	let frame = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let source: EventSource | undefined;
	let reopened = false;
	let firstFrameSeen = false;

	function update(change: (feed: RoomFeed) => RoomFeed) {
		reduced = change(reduced);
		// Half a history would show as a room of its own, and the pages its tail
		// fetches disappear again before the reader sees them.
		if (
			replayEnd !== undefined &&
			reduced.connection === "live" &&
			!reduced.stale &&
			reduced.state.lastSeq < replayEnd
		) {
			return;
		}
		host.publish(reduced);
	}

	function flush() {
		const f0 = perfNow();
		frame = 0;
		const batch = pending;
		pending = [];
		update((feed) => {
			const r0 = perfNow();
			let state = applyEvents(feed.state, batch, {
				deliveryId: id,
				traceId: feed.lastTraceId,
			});
			// Compact only on page boundaries.
			const cutoff = archiveCutoff(state.lastSeq);
			if (
				replayEnd !== undefined &&
				cutoff > 0 &&
				feed.state.lastSeq < cutoff + messagePageSize
			) {
				const archived = archiveMessages(state, nextToArchive, cutoff);
				state = archived.state;
				nextToArchive = archived.next;
			}
			recordPhase("reduceRoom", r0);
			return { ...feed, state };
		});
		recordPhase("feedFlush", f0);
	}

	function stop() {
		if (source) {
			source.onmessage = source.onerror = source.onopen = null;
			source.close();
		}
		clearTimeout(retry);
		cancelAnimationFrame(frame);
	}

	function open() {
		const traceId = newTraceId();
		update((feed) => ({ ...feed, lastTraceId: traceId }));
		const current = new EventSource(
			`${pathOf(webApi.events, { id })}?after=${cursor}&history=paged&steps=paged&${contractQuery}=${contractVersion.web}&${traceIdQuery}=${traceId}`,
		);
		source = current;
		current.addEventListener("history", (event: MessageEvent<string>) => {
			const end = Number(event.data);
			if (Number.isSafeInteger(end) && end >= 0) replayEnd = end;
		});
		current.onopen = () => {
			replayEnd = undefined;
			if (!reopened) {
				mark("pupa:feed-open");
				measure("pupa:room-open-to-feed", "pupa:room-open", "pupa:feed-open");
			}
			update(openedFeed);
			if (reopened) host.confirmAccount();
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
				webDiagnostics.recordEvent({
					level: "error",
					domain: "sse",
					event: "feed.frame_malformed",
					traceId,
					fields: {
						visibility: "ui-visible",
						deliveryId: id,
						lastSeq: cursor,
						byteLength: read.byteLength,
						snippet: read.snippet,
					},
				});
				stop();
				update((feed) => ({ ...feed, connection: "broken" }));
				return;
			}
			if (read.kind === "unrecognized") {
				const { seq, eventKind } = read;
				cursor = Math.max(cursor, seq);
				webDiagnostics.recordEvent({
					level: "warn",
					domain: "sse",
					event: "feed.frame_unrecognized",
					traceId,
					fields: {
						deliveryId: id,
						seq,
						...(eventKind !== undefined ? { eventKind } : {}),
					},
				});
				update((feed) => staleFeed(feed, eventKind));
				return;
			}
			const { event } = read;
			cursor = Math.max(cursor, event.seq);
			pending.push(event);
			if (event.seq === replayEnd) {
				cancelAnimationFrame(frame);
				flush();
			} else if (frame === 0) {
				frame = requestAnimationFrame(flush);
			}
		};
		current.onerror = () => {
			update((feed) => failedFeed(feed, Date.now()));
			const failures = reduced.consecutiveFailures;
			webDiagnostics.recordEvent({
				level: failures >= 3 ? "error" : "info",
				domain: "sse",
				event: "feed.reconnect_error",
				traceId,
				fields: {
					...(failures >= 3 ? { visibility: "ui-visible" } : {}),
					deliveryId: id,
					lastSeq: cursor,
					failures,
					readyState: current.readyState,
				},
			});
			if (current.readyState !== EventSource.CLOSED) return;
			host.confirmAccount();
			retry = setTimeout(open, retryDelayMs(failures));
		};
	}

	update(connectingFeed);
	open();
	return stop;
}
