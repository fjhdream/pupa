import assert from "node:assert/strict";
import { test } from "node:test";
import {
	chatAssetWorkspacePath,
	roomChatAssets,
} from "../../../../packages/contract/src/delivery-plan.ts";
import {
	type AgentMember,
	type EventBody,
	Handle,
	type HumanMember,
	type Message,
} from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../../../packages/contract/src/images.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	emptyRoom,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import type { Delivery } from "../../../../packages/contract/src/web-api.ts";
import { buildRunPrompt } from "./prompt.ts";

const ana: HumanMember = {
	kind: "human",
	id: newId.member(),
	userId: newId.user(),
	handle: Handle.parse("ana"),
	displayName: "Ana",
	role: "owner",
};

const claude: AgentMember = {
	kind: "agent",
	id: newId.member(),
	handle: Handle.parse("claude"),
	displayName: "Claude",
	agent: {
		runner: "claude-code",
		model: "claude-sonnet-5-5",
		host: { kind: "server" },
		permissions: defaultClaudePermissions,
	},
};

const delivery: Delivery = {
	id: newId.delivery(),
	title: "多附件上限测试",
	brief: "",
	ownerId: ana.id,
	createdAt: "2026-04-01T00:00:00.000Z",
};

const fold = (bodies: EventBody[]) => {
	let state = emptyRoom;
	let seq = 0;
	const events: EventBody[] = [
		{ kind: "member.joined", member: ana },
		{ kind: "member.joined", member: claude },
		...bodies,
	];
	for (const body of events) {
		seq += 1;
		state = reduceRoom(state, {
			deliveryId: delivery.id,
			seq,
			at: "2026-04-01T00:00:00.000Z",
			...body,
		});
	}
	return state;
};

test("buildRunPrompt aligns transcript attachment refs with the 100-asset staging cap", () => {
	const batches: MessageImage[][] = [];
	const events: EventBody[] = [];
	// 11 historical messages x 10 distinct PDFs = 110 historical attachments
	for (let m = 0; m < 11; m += 1) {
		const batch: MessageImage[] = [];
		for (let i = 0; i < 10; i += 1) {
			batch.push({
				id: newId.image(),
				name: `doc-${m}-${i}.pdf`,
				mediaType: "application/pdf",
				bytes: 128,
			});
		}
		batches.push(batch);
		events.push({
			kind: "message.posted",
			message: {
				id: newId.message(),
				authorId: ana.id,
				body: `batch ${m}`,
				mentions: [],
				images: batch,
			},
		});
	}
	const trigger: Message = {
		id: newId.message(),
		authorId: ana.id,
		body: "@claude 汇总所有文档",
		mentions: [claude.id],
	};
	events.push({ kind: "message.posted", message: trigger });

	const state = fold(events);
	const stagedHistory = roomChatAssets(state, new Set());
	assert.equal(stagedHistory.length, 100);
	const stagedIds = new Set(stagedHistory.map((item) => item.id));

	const { prompt } = buildRunPrompt({
		delivery,
		state,
		agent: claude,
		trigger,
	});

	// Oldest batch (m = 0, 10 attachments) was omitted by the 100-asset staging cap:
	// prompt must explicitly mark them not staged rather than emitting nonexistent paths.
	for (const omitted of batches[0] ?? []) {
		assert.equal(stagedIds.has(omitted.id), false);
		assert.ok(
			prompt.includes(
				`[asset:${omitted.id} ${omitted.name}, application/pdf, 128 bytes (not staged in workspace)]`,
			),
		);
		assert.equal(prompt.includes(chatAssetWorkspacePath(omitted)), false);
	}

	// Newest 100 attachments (batches 1..10) are staged and emit workspace paths.
	for (const batch of batches.slice(1)) {
		for (const staged of batch) {
			assert.equal(stagedIds.has(staged.id), true);
			assert.ok(prompt.includes(`-> ${chatAssetWorkspacePath(staged)}`));
		}
	}

	// Explicit empty historyAssets (e.g. legacy < 2.2.0 machine) marks all historical
	// attachments as not staged in workspace.
	const legacyPrompt = buildRunPrompt({
		delivery,
		state,
		agent: claude,
		trigger,
		historyAssets: [],
	}).prompt;
	for (const batch of batches) {
		for (const att of batch) {
			assert.equal(legacyPrompt.includes(chatAssetWorkspacePath(att)), false);
			assert.ok(legacyPrompt.includes(`asset:${att.id}`));
			assert.ok(legacyPrompt.includes("(not staged in workspace)"));
		}
	}
});
