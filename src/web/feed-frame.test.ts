import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../packages/contract/src/ids.ts";
import { readFeedFrame } from "./feed-frame.ts";

const envelope = {
	deliveryId: newId.delivery(),
	seq: 7,
	at: "2026-11-27T10:00:00.000Z",
};

test("a known event is read whole", () => {
	const frame = readFeedFrame(
		JSON.stringify({ ...envelope, kind: "run.started", runId: newId.run() }),
	);
	assert.equal(frame.kind, "event");
});

test("an event kind from a newer server is skipped but keeps its place", () => {
	assert.deepEqual(
		readFeedFrame(JSON.stringify({ ...envelope, kind: "run.paused" })),
		{ kind: "unrecognized", seq: 7 },
	);
	assert.deepEqual(
		readFeedFrame(
			JSON.stringify({ ...envelope, kind: "run.started", runId: 42 }),
		),
		{ kind: "unrecognized", seq: 7 },
	);
});

test("a frame without a valid envelope is malformed", () => {
	assert.deepEqual(readFeedFrame("not json"), { kind: "malformed" });
	assert.deepEqual(
		readFeedFrame(JSON.stringify({ kind: "run.started", seq: "x" })),
		{ kind: "malformed" },
	);
});
