import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { applyLanguage } from "../../i18n.ts";
import {
	attachmentErrorText,
	composerDraftKey,
	draftCanSend,
	placeholderFor,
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

const user = newId.user();
const delivery = newId.delivery();

test("drafts are isolated by account and delivery, even when cleared", () => {
	const storage = memory();
	const otherUser = newId.user();
	const otherDelivery = newId.delivery();
	const legacy = `pupa:composer-draft:${delivery}`;
	storage.setItem(legacy, "归属不明");
	assert.equal(readComposerDraft(storage, user, delivery), "");
	writeComposerDraft(storage, user, delivery, "还没发出去");
	assert.equal(storage.getItem(legacy), null);
	assert.equal(readComposerDraft(storage, otherUser, delivery), "");
	assert.equal(readComposerDraft(storage, user, otherDelivery), "");
	writeComposerDraft(storage, otherUser, delivery, "另一位");
	writeComposerDraft(storage, user, otherDelivery, "另一份");
	assert.equal(readComposerDraft(storage, user, delivery), "还没发出去");
	writeComposerDraft(storage, user, delivery, "");
	assert.equal(storage.getItem(composerDraftKey(user, delivery)), null);
	assert.equal(readComposerDraft(storage, otherUser, delivery), "另一位");
	assert.equal(readComposerDraft(storage, user, otherDelivery), "另一份");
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
	assert.equal(readComposerDraft(storage, user, delivery), "");
	writeComposerDraft(storage, user, delivery, "还没发出去");
	writeComposerDraft(storage, user, delivery, "");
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

test("changing language preserves the filename in attachment errors", (t) => {
	t.after(() => applyLanguage("zh-CN", []));
	const issue = { name: "关闭.png", image: true, maxBytes: 1024 * 1024 };
	assert.match(attachmentErrorText(issue) ?? "", /「关闭.png」超过 1 MB/);
	applyLanguage("en", []);
	assert.match(attachmentErrorText(issue) ?? "", /“关闭.png” exceeds the 1 MB/);
	assert.equal(placeholderFor([], new Map()), "Write a message…");
});
