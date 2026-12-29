// One page's room feed, read the way Chrome's EventSource and
// web/src/features/rooms/feed-stream.ts read it. A dropped stream reconnects after the
// browser's reconnection time and sends Last-Event-ID. A refused stream
// (an HTTP error) closes, and the page opens a new one after 0.5 s, 1 s,
// 2 s … 8 s with ?after=<last seq>.
import { type Agent, type ClientRequest, request } from "node:http";
import {
	contractQuery,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import type { Histogram } from "./histogram.ts";

// burst: a step of the run a scenario marked as its burst, kept apart
// from every other agent's steps.
export type Stamp = "message" | "step" | "reply" | "burst";

export type FeedCounters = {
	opened: number;
	received: number;
	duplicates: number;
	lost: number;
	reconnects: number;
	refused: Record<string, number>;
	networkErrors: number;
	heartbeats: number;
};

export type FeedTarget = {
	host: string;
	port: number;
	deliveryId: string;
	cookie: string;
	localAddress?: string;
};

export type FeedTiming = {
	// Opens the feed's socket. A request with agent: false would ignore a
	// createConnection of its own.
	agent: Agent;
	browserRetryMs: number;
	now: () => number;
	latency: Record<Stamp, Histogram>;
	heartbeatGap: Histogram;
};

const pageRetryMs = (failures: number) => Math.min(500 * 2 ** failures, 8000);

export const stampOf = (
	data: string,
): { stamp: Stamp; at: number } | undefined => {
	for (const [marker, stamp] of [
		["lt=", "message"],
		["st=", "step"],
		["rt=", "reply"],
		["bt=", "burst"],
	] as const) {
		const at = data.indexOf(marker);
		if (at === -1) continue;
		const end = data.indexOf(";", at);
		const value = Number(data.slice(at + 3, end));
		if (Number.isFinite(value)) return { stamp, at: value };
	}
	return undefined;
};

export type Feed = {
	readonly target: FeedTarget;
	readonly counters: FeedCounters;
	lastSeq(): number;
	isOpen(): boolean;
	openedAt(): number | undefined;
	start(): Promise<number>;
	drop(): void;
	stop(): void;
};

export const createFeed = (target: FeedTarget, timing: FeedTiming): Feed => {
	const counters: FeedCounters = {
		opened: 0,
		received: 0,
		duplicates: 0,
		lost: 0,
		reconnects: 0,
		refused: {},
		networkErrors: 0,
		heartbeats: 0,
	};
	// The page's cursor and the browser's Last-Event-ID.
	let cursor = 0;
	let lastEventId: number | undefined;
	// The URL of the current EventSource. Its own reconnects reuse it.
	let sourceAfter = 0;
	let failures = 0;
	let stopped = false;
	let open = false;
	let current: ClientRequest | undefined;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let firstAnswer: ((status: number) => void) | undefined;
	let lastHeartbeatAt: number | undefined;
	let openSince: number | undefined;

	const answered = (status: number) => {
		firstAnswer?.(status);
		firstAnswer = undefined;
	};

	const later = (ms: number, resume: () => void) => {
		if (stopped) return;
		clearTimeout(retry);
		retry = setTimeout(resume, ms);
	};

	const onFrame = (frame: string) => {
		if (frame.startsWith(":")) {
			counters.heartbeats += 1;
			const now = timing.now();
			if (lastHeartbeatAt !== undefined) {
				timing.heartbeatGap.add(now - lastHeartbeatAt);
			}
			lastHeartbeatAt = now;
			return;
		}
		const idAt = frame.lastIndexOf("\nid: ");
		if (idAt === -1) return;
		const lineEnd = frame.indexOf("\n", idAt + 5);
		const seq = Number(
			frame.slice(idAt + 5, lineEnd === -1 ? undefined : lineEnd),
		);
		if (!Number.isInteger(seq)) return;
		counters.received += 1;
		const known = Math.max(cursor, lastEventId ?? 0);
		if (seq <= known) {
			counters.duplicates += 1;
			return;
		}
		if (seq > known + 1) counters.lost += seq - known - 1;
		cursor = seq;
		lastEventId = seq;
		const stamp = stampOf(frame);
		if (stamp !== undefined) {
			timing.latency[stamp.stamp].add(timing.now() - stamp.at);
		}
	};

	// browser: the EventSource reconnects by itself. page: it closed, and
	// feed-stream.ts opens a new one.
	const connect = (by: "first" | "browser" | "page") => {
		if (stopped) return;
		if (by !== "browser") sourceAfter = cursor;
		const path = `/api/deliveries/${target.deliveryId}/events?after=${sourceAfter}&${contractQuery}=${contractVersion.web}`;
		const headers: Record<string, string> = {
			host: `127.0.0.1:${target.port}`,
			cookie: target.cookie,
			accept: "text/event-stream",
		};
		if (by === "browser" && lastEventId !== undefined) {
			headers["last-event-id"] = String(lastEventId);
		}
		const req = request({
			host: target.host,
			port: target.port,
			path,
			headers,
			agent: timing.agent,
			...(target.localAddress === undefined
				? {}
				: { localAddress: target.localAddress }),
		});
		current = req;
		let ended = false;
		const lostStream = () => {
			if (ended) return;
			ended = true;
			open = false;
			openSince = undefined;
			lastHeartbeatAt = undefined;
			if (stopped) return;
			counters.reconnects += 1;
			later(timing.browserRetryMs, () => connect("browser"));
		};
		req.on("response", (res) => {
			answered(res.statusCode ?? 0);
			if (res.statusCode !== 200) {
				const status = String(res.statusCode);
				counters.refused[status] = (counters.refused[status] ?? 0) + 1;
				ended = true;
				res.resume();
				const wait = pageRetryMs(failures);
				failures += 1;
				later(wait, () => connect("page"));
				return;
			}
			failures = 0;
			open = true;
			openSince = timing.now();
			counters.opened += 1;
			res.setEncoding("utf8");
			let buffer = "";
			res.on("data", (chunk: string) => {
				buffer += chunk;
				for (
					let end = buffer.indexOf("\n\n");
					end !== -1;
					end = buffer.indexOf("\n\n")
				) {
					const frame = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					// A leading newline lets "\nid: " match the first line too.
					onFrame(frame.startsWith(":") ? frame : `\n${frame}`);
				}
			});
			res.on("end", lostStream);
			res.on("close", lostStream);
			res.on("error", lostStream);
		});
		req.on("error", () => {
			answered(0);
			counters.networkErrors += 1;
			lostStream();
		});
		req.end();
	};

	return {
		target,
		counters,
		lastSeq: () => cursor,
		isOpen: () => open,
		openedAt: () => openSince,
		start: () =>
			new Promise<number>((resolve) => {
				firstAnswer = resolve;
				connect("first");
			}),
		drop: () => {
			current?.destroy();
		},
		stop: () => {
			stopped = true;
			clearTimeout(retry);
			current?.destroy();
		},
	};
};
