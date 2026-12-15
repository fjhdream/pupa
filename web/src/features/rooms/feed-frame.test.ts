import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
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

test("an event kind from a newer server is skipped, keeps its place, and preserves eventKind", () => {
	assert.deepEqual(
		readFeedFrame(JSON.stringify({ ...envelope, kind: "run.paused" })),
		{ kind: "unrecognized", seq: 7, eventKind: "run.paused" },
	);
	assert.deepEqual(
		readFeedFrame(
			JSON.stringify({ ...envelope, kind: "run.started", runId: 42 }),
		),
		{ kind: "unrecognized", seq: 7, eventKind: "run.started" },
	);
	assert.deepEqual(readFeedFrame(JSON.stringify({ ...envelope, kind: 123 })), {
		kind: "unrecognized",
		seq: 7,
	});
});

test("a frame without a valid envelope is malformed with byteLength and scrubbed capped snippet", () => {
	assert.deepEqual(readFeedFrame("not json"), {
		kind: "malformed",
		byteLength: 8,
		snippet: "not json",
	});
	const badEnvelope = JSON.stringify({ kind: "run.started", seq: "x" });
	assert.deepEqual(readFeedFrame(badEnvelope), {
		kind: "malformed",
		byteLength: Buffer.byteLength(badEnvelope, "utf8"),
		snippet: badEnvelope,
	});

	const secretPayload = `Bearer secret_token_12345678 pmt_abcdefghijklmnopqrstuvwxyz12345678901234567 ${"x".repeat(240)}`;
	const frame = readFeedFrame(secretPayload);
	assert.equal(frame.kind, "malformed");
	if (frame.kind === "malformed") {
		assert.equal(frame.byteLength, Buffer.byteLength(secretPayload, "utf8"));
		assert.ok(frame.snippet.length <= 160);
		assert.ok(!frame.snippet.includes("secret_token_12345678"));
		assert.ok(!frame.snippet.includes("pmt_abcdefghijklmnopqrstuvwxyz"));
	}
});

test("a message reference keeps the author and identity without storing its body", () => {
	const id = newId.message();
	const authorId = newId.member();
	const ref = { ...envelope, kind: "message.ref", id, authorId };
	const frame = readFeedFrame(
		JSON.stringify({ ...ref, body: "must not be kept" }),
	);
	assert.deepEqual(frame, {
		kind: "event",
		event: {
			...envelope,
			kind: "message.posted",
			message: { id, authorId, pageSeq: 7, body: "", mentions: [] },
		},
	});
	assert.deepEqual(readFeedFrame(JSON.stringify({ ...ref, id: "invalid" })), {
		kind: "unrecognized",
		seq: 7,
		eventKind: ref.kind,
	});
});

test("step references preserve batches and tool identity without retaining text", () => {
	const runId = newId.run();
	const ref = { ...envelope, kind: "step.ref", runId, batch: 4 };
	for (const step of [
		{ kind: "note", text: "discard this note" },
		{
			kind: "tool",
			tool: "Read",
			callId: "a",
			summary: "discard this summary",
		},
	]) {
		const frame = readFeedFrame(JSON.stringify({ ...ref, step }));
		assert.deepEqual(frame, {
			kind: "event",
			event: {
				...ref,
				kind: "run.progress",
				step:
					step.kind === "note"
						? { kind: "note", text: "", pageSeq: 7 }
						: {
								kind: "tool",
								tool: "Read",
								callId: "a",
								summary: "",
								pageSeq: 7,
							},
			},
		});
	}
	assert.deepEqual(
		readFeedFrame(
			JSON.stringify({ ...ref, step: { kind: "tool", tool: "Read" } }),
		),
		{ kind: "unrecognized", seq: 7, eventKind: ref.kind },
	);
});
