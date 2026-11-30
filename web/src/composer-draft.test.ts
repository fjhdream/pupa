import assert from "node:assert/strict";
import { test } from "node:test";
import { draftCanSend, unsentDrafts } from "./composer-draft.ts";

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
