import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventBody, TimelineEvent } from "@pupa/contract/events.ts";
import { type DeliveryId, newId } from "@pupa/contract/ids.ts";
import {
	emptyRoom,
	latestEdition,
	type RoomState,
	reduceRoom,
} from "@pupa/contract/room.ts";
import { formatReviewLabel, reviewOf } from "./review.ts";

function applyEvents(
	deliveryId: DeliveryId,
	bodies: readonly EventBody[],
): RoomState {
	let state = emptyRoom;
	let seq = 1;
	for (const body of bodies) {
		const event: TimelineEvent = {
			deliveryId,
			seq,
			at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
			...body,
		};
		state = reduceRoom(state, event);
		seq += 1;
	}
	return state;
}

test("reviewOf preserves legacy file-acceptance derivation without edition events", () => {
	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const a1 = newId.artifact();
	const a2 = newId.artifact();

	assert.equal(reviewOf(emptyRoom), "working");

	const published = applyEvents(deliveryId, [
		{
			kind: "artifact.published",
			artifact: {
				id: a1,
				lineageKey: "spec.md",
				name: "spec.md",
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "file",
					mediaType: "text/markdown",
					bytes: 32,
					sha256: "a".repeat(64),
				},
				createdBy: memberId,
				runId: null,
				workspaceId: null,
			},
		},
	]);
	assert.equal(reviewOf(published), "review");

	const accepted = reduceRoom(published, {
		deliveryId,
		seq: 2,
		at: "2026-01-01T00:00:02.000Z",
		kind: "artifact.accepted",
		artifactId: a1,
		lineageKey: "spec.md",
		acceptedBy: memberId,
		strategy: "manual",
	});
	assert.equal(reviewOf(accepted), "final");
	assert.equal(
		formatReviewLabel(reviewOf(accepted), latestEdition(accepted)?.number),
		"已定稿",
	);

	const v2 = reduceRoom(accepted, {
		deliveryId,
		seq: 3,
		at: "2026-01-01T00:00:03.000Z",
		kind: "artifact.published",
		artifact: {
			id: a2,
			lineageKey: "spec.md",
			name: "spec.md",
			version: 2,
			parentArtifactId: a1,
			source: {
				kind: "file",
				mediaType: "text/markdown",
				bytes: 64,
				sha256: "b".repeat(64),
			},
			createdBy: memberId,
			runId: null,
			workspaceId: null,
		},
	});
	assert.equal(reviewOf(v2), "review");
});

test("reviewOf and formatReviewLabel track edition lifecycle across zero-file finalization and reopen", () => {
	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const edition1 = newId.edition();
	const edition2 = newId.edition();
	const msgId = newId.message();
	const prId = newId.artifact();

	const reviewed = applyEvents(deliveryId, [
		{
			kind: "delivery.review_requested",
			requestedBy: memberId,
			summary: "结论已达成",
		},
	]);
	assert.equal(reviewOf(reviewed), "review");
	assert.equal(formatReviewLabel(reviewOf(reviewed)), "待确认");

	const finalized1 = reduceRoom(reviewed, {
		deliveryId,
		seq: 2,
		at: "2026-01-01T00:00:02.000Z",
		kind: "edition.finalized",
		edition: {
			id: edition1,
			number: 1,
			summary: "零文件结项",
			artifactIds: [],
			basedOnEditionId: null,
		},
		finalizedBy: memberId,
		strategy: "manual",
	});
	assert.equal(reviewOf(finalized1), "final");
	assert.equal(
		formatReviewLabel(reviewOf(finalized1), latestEdition(finalized1)?.number),
		"已定稿 · 第 1 版",
	);

	const afterFollowupMessage = reduceRoom(finalized1, {
		deliveryId,
		seq: 3,
		at: "2026-01-01T00:00:03.000Z",
		kind: "message.posted",
		message: {
			id: msgId,
			authorId: memberId,
			body: "收到，辛苦了",
			mentions: [],
		},
	});
	assert.equal(reviewOf(afterFollowupMessage), "final");

	const reopened = reduceRoom(afterFollowupMessage, {
		deliveryId,
		seq: 4,
		at: "2026-01-01T00:00:04.000Z",
		kind: "delivery.reopened",
		reopenedBy: memberId,
		fromEditionId: edition1,
		reason: "补充 PR 链接",
	});
	assert.equal(reviewOf(reopened), "review");
	assert.equal(
		formatReviewLabel(reviewOf(reopened), latestEdition(reopened)?.number),
		"待确认",
	);

	const withPr = reduceRoom(reopened, {
		deliveryId,
		seq: 5,
		at: "2026-01-01T00:00:05.000Z",
		kind: "artifact.published",
		artifact: {
			id: prId,
			lineageKey: "code/pr-418",
			name: "PR #418",
			version: 1,
			parentArtifactId: null,
			source: {
				kind: "code-ref",
				provider: "github",
				repo: "org/pupa",
				ref: "fix/lease",
				prNumber: 418,
				url: "https://github.com/org/pupa/pull/418",
			},
			createdBy: memberId,
			runId: null,
			workspaceId: null,
		},
	});
	assert.equal(reviewOf(withPr), "review");

	const finalized2 = reduceRoom(withPr, {
		deliveryId,
		seq: 6,
		at: "2026-01-01T00:00:06.000Z",
		kind: "edition.finalized",
		edition: {
			id: edition2,
			number: 2,
			summary: "补齐 PR 与验证",
			artifactIds: [prId],
			basedOnEditionId: edition1,
		},
		finalizedBy: memberId,
		strategy: "manual",
	});
	assert.equal(reviewOf(finalized2), "final");
	assert.equal(
		formatReviewLabel(reviewOf(finalized2), latestEdition(finalized2)?.number),
		"已定稿 · 第 2 版",
	);
});
