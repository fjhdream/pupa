import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { initialFeed, type RoomFeed, staleFeed } from "./feed-apply.ts";
import { streamFeed } from "./feed-stream.ts";

class FakeEventSource {
	static readonly CLOSED = 2;
	static opened: FakeEventSource[] = [];
	readyState = 0;
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((message: { data: string }) => void) | null = null;
	readonly url: string;
	constructor(url: string) {
		this.url = url;
		FakeEventSource.opened.push(this);
	}
	history: ((message: { data: string }) => void) | undefined;
	addEventListener(_: string, listener: (message: { data: string }) => void) {
		this.history = listener;
	}
	close() {
		this.readyState = FakeEventSource.CLOSED;
	}
}

const real = {
	EventSource: globalThis.EventSource,
	requestAnimationFrame: globalThis.requestAnimationFrame,
	cancelAnimationFrame: globalThis.cancelAnimationFrame,
};

beforeEach(() => {
	FakeEventSource.opened = [];
	Object.assign(globalThis, {
		EventSource: FakeEventSource,
		requestAnimationFrame: (run: () => void) => {
			run();
			return 0;
		},
		cancelAnimationFrame: () => {},
	});
});

afterEach(() => {
	Object.assign(globalThis, real);
});

function opened(from: RoomFeed) {
	const id = newId.delivery();
	const feeds: RoomFeed[] = [];
	const stop = streamFeed(id, from, {
		publish: (feed) => feeds.push(feed),
		confirmAccount: () => {},
	});
	const source = FakeEventSource.opened[0];
	assert.ok(source);
	return { id, source, stop, latest: () => feeds.at(-1) };
}

test("a room opened again counts its own failures, not those of the stream before", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 60_000 });
	const { source, stop, latest } = opened({
		...initialFeed,
		connection: "reconnecting",
		consecutiveFailures: 5,
		stalledSinceMs: 1_000,
	});
	assert.equal(latest()?.connection, "connecting");
	assert.equal(latest()?.stalledSinceMs, null);

	source.onerror?.();
	assert.equal(latest()?.connection, "reconnecting");
	assert.equal(latest()?.stalledSinceMs, 60_000);
	assert.equal(latest()?.consecutiveFailures, 1);

	t.mock.timers.tick(5_000);
	source.onerror?.();
	assert.equal(latest()?.stalledSinceMs, 60_000);
	assert.equal(latest()?.consecutiveFailures, 2);

	source.onopen?.();
	assert.equal(latest()?.connection, "live");
	assert.equal(latest()?.stalledSinceMs, null);
	assert.equal(latest()?.consecutiveFailures, 0);
	stop();
});

test("a closed stream resumes after the last event it read", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const { id, source, stop, latest } = opened(initialFeed);
	source.onopen?.();
	source.onmessage?.({
		data: JSON.stringify({
			kind: "from.a.newer.server",
			seq: 7,
			at: "2026-12-29T00:00:00.000Z",
			deliveryId: id,
		}),
	});
	assert.equal(latest()?.stale, true);
	assert.deepEqual(latest()?.unrecognizedKinds, ["from.a.newer.server"]);

	source.close();
	source.onerror?.();
	t.mock.timers.tick(500);
	const resumed = FakeEventSource.opened[1];
	assert.match(resumed?.url ?? "", /[?&]after=7&/);
	stop();
	assert.equal(resumed?.readyState, FakeEventSource.CLOSED);
});

test("a room shows its history only once all of it has arrived", () => {
	const { id, source, stop, latest } = opened(initialFeed);
	function message(seq: number) {
		source.onmessage?.({
			data: JSON.stringify({
				kind: "delivery.review_requested",
				requestedBy: newId.member(),
				seq,
				at: "2026-12-29T00:00:00.000Z",
				deliveryId: id,
			}),
		});
	}
	source.onopen?.();
	source.history?.({ data: "2" });
	message(1);
	assert.equal(latest()?.connection, "live");
	assert.equal(latest()?.state.lastSeq, 0);
	message(2);
	assert.equal(latest()?.state.lastSeq, 2);
	stop();
});

test("a stale feed names each unknown event kind once", () => {
	const once = staleFeed(initialFeed, "a");
	assert.equal(staleFeed(once, "a"), once);
	assert.equal(staleFeed(once, undefined), once);
	assert.deepEqual(staleFeed(once, "b").unrecognizedKinds, ["a", "b"]);
});
