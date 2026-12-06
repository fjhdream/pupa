import assert from "node:assert/strict";
import { test } from "node:test";
import { draftCanSend, sameRetry, unsentDrafts } from "./composer-draft.ts";

const open = {
	text: "看这张",
	ready: 1,
	uploading: false,
	failed: false,
	sending: false,
	blocked: false,
};

test("a failed attachment keeps the draft from sending", () => {
	assert.equal(draftCanSend(open), true);
	assert.equal(draftCanSend({ ...open, failed: true }), false);
	assert.equal(draftCanSend({ ...open, text: "", failed: true }), false);
	assert.equal(draftCanSend({ ...open, failed: false, ready: 0 }), true);
});

test("a finished send drops only the attachments it included", () => {
	const kept = unsentDrafts(
		[{ key: "sent" }, { key: "added-while-sending" }],
		new Set(["sent"]),
	);
	assert.deepEqual(kept, [{ key: "added-while-sending" }]);
});

test("a retry with a different this-send effort is a new message", () => {
	const first = {
		body: "@claude 看一下",
		images: [] as string[],
		thinking: '[{"effort":"high"}]',
	};
	assert.equal(sameRetry(first, { ...first }), true);
	assert.equal(
		sameRetry(first, { ...first, thinking: '[{"effort":"xhigh"}]' }),
		false,
	);
	assert.equal(sameRetry(first, { ...first, images: ["img_a"] }), false);
});
