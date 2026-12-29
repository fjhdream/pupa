import assert from "node:assert/strict";
import { test } from "node:test";
import { newClientMessageId, newId } from "@pupa/contract/ids.ts";
import type { ClientError } from "../../diagnostics/http.ts";
import type { PendingPost } from "./composer-draft.ts";
import { afterFailure, restoredSend, savedSend } from "./send-state.ts";

const image = newId.image();
const post: PendingPost = {
	clientMessageId: newClientMessageId(),
	body: "@claude 核对一遍",
	images: [image],
	reusedImages: [],
	imageOrder: [image],
	thinking: "[]",
};

function refusal(httpStatus: number, message = "不行"): ClientError {
	return { kind: "api", code: "forbidden", message, httpStatus };
}

test("a post without a clear answer stays unconfirmed, and a refused one is let go", () => {
	for (const error of [
		{ kind: "network" } as const,
		refusal(503),
		refusal(408),
	]) {
		const state = afterFailure(error, post, post.imageOrder);
		assert.deepEqual(state, { kind: "uncertain", post, error });
		assert.equal(savedSend(state).pending, post);
	}
	const refused = afterFailure(refusal(403), post, post.imageOrder);
	assert.equal(refused.kind, "rejected");
	assert.equal(savedSend(refused).pending, undefined);
});

test("a refusal names the attachment that caused it, and a reload still knows", () => {
	const state = afterFailure(refusal(409, `${image} 已发送`), post, [image]);
	const saved = savedSend(state);
	assert.equal(saved.pending, undefined);
	assert.deepEqual(saved.rejection, { imageId: image, status: 409 });
	assert.deepEqual(restoredSend(saved, false), {
		kind: "rejected",
		error: null,
		rejection: { imageId: image, status: 409 },
	});
});

test("a saved post is sending until its lookup answers", () => {
	assert.deepEqual(restoredSend({ pending: post }, false), {
		kind: "sending",
		post,
	});
	assert.equal(restoredSend({}, true).kind, "sending");
	assert.equal(restoredSend({}, false).kind, "idle");
});
