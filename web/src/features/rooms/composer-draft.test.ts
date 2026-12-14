import assert from "node:assert/strict";
import { test } from "node:test";
import {
	composerDraftKey,
	draftCanSend,
	readComposerDraft,
	sameRetry,
	unsentDrafts,
	writeComposerDraft,
} from "./composer-draft.ts";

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

const idle = {
	text: "",
	ready: 0,
	uploading: false,
	failed: false,
	sending: false,
	blocked: false,
};

test("invisible-only text cannot send, and a picture still can", () => {
	for (const text of [
		"",
		" ",
		"\n",
		"\t",
		"\u00A0",
		"\u200B",
		"\u200C\u200D\u2060",
	]) {
		assert.equal(draftCanSend({ ...idle, text }), false, text);
	}
	assert.equal(draftCanSend({ ...idle, text: "👨\u200D👩" }), true);
	assert.equal(draftCanSend({ ...idle, text: "hello\u200B" }), true);
	assert.equal(draftCanSend({ ...idle, text: "\u200B", ready: 1 }), true);
});

test("a finished send drops only the attachments it included", () => {
	const kept = unsentDrafts(
		[{ key: "sent" }, { key: "added-while-sending" }],
		new Set(["sent"]),
	);
	assert.deepEqual(kept, [{ key: "added-while-sending" }]);
});

const memory = () => {
	const values = new Map<string, string>();
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
		removeItem: (key: string) => {
			values.delete(key);
		},
	};
};

test("composer text is kept for its delivery and dropped when empty", () => {
	const storage = memory();
	const deliveryId = "dlv_abcdefghijklmnop";
	const key = "pupa:composer-draft:dlv_abcdefghijklmnop";
	assert.equal(composerDraftKey(deliveryId), key);
	assert.equal(readComposerDraft(storage, deliveryId), "");
	writeComposerDraft(storage, deliveryId, "还没发出去");
	assert.equal(storage.getItem(key), "还没发出去");
	assert.equal(readComposerDraft(storage, deliveryId), "还没发出去");
	writeComposerDraft(storage, deliveryId, "");
	assert.equal(storage.getItem(key), null);
	assert.equal(readComposerDraft(storage, deliveryId), "");
});

test("a storage that throws reads as an empty draft", () => {
	const storage = {
		getItem() {
			throw new Error("blocked");
		},
		setItem() {
			throw new Error("blocked");
		},
		removeItem() {
			throw new Error("blocked");
		},
	};
	assert.equal(readComposerDraft(storage, "dlv_abcdefghijklmnop"), "");
	writeComposerDraft(storage, "dlv_abcdefghijklmnop", "还没发出去");
	writeComposerDraft(storage, "dlv_abcdefghijklmnop", "");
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
