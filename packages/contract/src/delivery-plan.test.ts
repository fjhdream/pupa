import assert from "node:assert/strict";
import { test } from "node:test";
import {
	blockedDeliverySentence,
	capabilityFor,
	chatAssetStagePath,
	chatAssetWorkspacePath,
	firstBlockedDelivery,
	formatAssetTranscriptRef,
	inlineTextThresholdBytes,
	isChatAssetInboxPath,
	planAttachmentDelivery,
	roomChatAssets,
} from "./delivery-plan.ts";
import {
	AntigravityModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
} from "./events.ts";
import { newId } from "./ids.ts";
import { imageSentences, MessageImage, modalitiesFor } from "./images.ts";
import { PostMessageRequest, PromoteImageRequest } from "./web-api.ts";

const MiB = 1024 * 1024;

const asset = (
	overrides: Partial<MessageImage> & {
		mediaType: MessageImage["mediaType"];
		bytes: number;
	},
) =>
	MessageImage.parse({
		id: newId.image(),
		name: "sample.bin",
		...overrides,
	});

test("capabilityFor covers every runner x model and matches modalitiesFor", () => {
	for (const model of ClaudeModel.options) {
		const cap = capabilityFor("claude-code", model);
		assert.equal(cap.transport, "claude-stream-json");
		assert.deepEqual(cap.nativeModalities, modalitiesFor("claude-code", model));
		assert.equal(cap.maxInlineBytes.pdf, 10 * MiB);
		assert.equal(cap.maxInlineBytes.image, 10 * MiB);
		assert.equal(cap.maxInlineBytes.text, 2 * MiB);
		assert.equal(cap.inlineTextThresholdBytes, inlineTextThresholdBytes);
	}
	for (const model of CodexModel.options) {
		const cap = capabilityFor("codex", model);
		assert.equal(cap.transport, "codex-exec");
		assert.deepEqual(cap.nativeModalities, modalitiesFor("codex", model));
		assert.equal(cap.maxInlineBytes.image, 10 * MiB);
		assert.equal(cap.inlineTextThresholdBytes, 0);
	}
	for (const model of CursorModel.options) {
		const cap = capabilityFor("cursor", model);
		assert.equal(cap.transport, "acp-stdio");
		assert.deepEqual(cap.nativeModalities, modalitiesFor("cursor", model));
		if (model === "composer-2.5") {
			assert.deepEqual(cap.nativeModalities, []);
			assert.equal(cap.inlineTextThresholdBytes, 0);
		} else {
			assert.equal(cap.maxInlineBytes.pdf, 20 * MiB);
			assert.deepEqual(cap.prefersWorkspaceLinkFor, ["pdf"]);
			assert.equal(cap.inlineTextThresholdBytes, inlineTextThresholdBytes);
		}
	}
	for (const model of AntigravityModel.options) {
		const cap = capabilityFor("antigravity", model);
		assert.equal(cap.transport, "acp-stdio");
		assert.deepEqual(cap.nativeModalities, modalitiesFor("antigravity", model));
		assert.equal(cap.maxInlineBytes.pdf, 20 * MiB);
		assert.equal(cap.maxInlineBytes.video, 20 * MiB);
		assert.equal(
			cap.maxInlineBytes.audio,
			model.startsWith("gemini-") ? 20 * MiB : undefined,
		);
	}
});

test("planAttachmentDelivery routes inline, large-text staged, Grok native-link, history, and blocks", () => {
	const smallTxt = asset({
		name: "small.txt",
		mediaType: "text/plain",
		bytes: inlineTextThresholdBytes,
	});
	const largeTxt = asset({
		name: "large.md",
		mediaType: "text/markdown",
		bytes: inlineTextThresholdBytes + 1,
	});
	const pdf10 = asset({
		name: "spec.pdf",
		mediaType: "application/pdf",
		bytes: 10 * MiB,
	});
	const pdf15 = asset({
		name: "big.pdf",
		mediaType: "application/pdf",
		bytes: 15 * MiB,
	});
	const mp3 = asset({
		name: "voice.mp3",
		mediaType: "audio/mpeg",
		bytes: 512,
	});
	const older = asset({
		name: "old.png",
		mediaType: "image/png",
		bytes: 128,
	});

	// Claude: 32 KiB text stays inline, >32 KiB stages to inbox/chat-assets, 10 MiB PDF inline, history staged
	const claudePlan = planAttachmentDelivery({
		runner: "claude-code",
		model: "claude-sonnet-5-5",
		trigger: [smallTxt, largeTxt, pdf10],
		history: [pdf10, older, older],
	});
	assert.deepEqual(
		claudePlan.nativeInline.map((d) => d.attachment.id),
		[smallTxt.id, pdf10.id],
	);
	assert.equal(claudePlan.nativeLink.length, 0);
	assert.equal(claudePlan.blocked.length, 0);
	assert.deepEqual(
		claudePlan.workspaceStaged.map((d) => [d.attachment.id, d.reason]),
		[
			[largeTxt.id, "large-text"],
			[older.id, "history"],
		],
	);

	// Claude blocks 15 MiB PDF with 10 MiB runner cap
	const claudeCapBlock = firstBlockedDelivery({
		runner: "claude-code",
		model: "claude-opus-5-5",
		trigger: [pdf15],
	});
	assert.ok(claudeCapBlock);
	assert.equal(claudeCapBlock.reason, "over-inline-cap");
	assert.equal(claudeCapBlock.modality, "pdf");
	assert.equal(claudeCapBlock.maxBytes, 10 * MiB);
	assert.equal(
		blockedDeliverySentence("Claude", claudeCapBlock),
		imageSentences.overRunnerCap("Claude", "pdf", 10 * MiB),
	);
	assert.ok(
		blockedDeliverySentence("Claude", claudeCapBlock).includes("交付文件"),
	);

	// Grok routes 15 MiB PDF as native-link (zero base64 over stdio)
	const grokPlan = planAttachmentDelivery({
		runner: "cursor",
		model: "grok-4.7",
		trigger: [pdf15, largeTxt],
	});
	assert.equal(grokPlan.blocked.length, 0);
	assert.equal(grokPlan.nativeLink.length, 1);
	assert.equal(grokPlan.nativeLink[0]?.attachment.id, pdf15.id);
	assert.equal(
		grokPlan.nativeLink[0]?.workspacePath,
		chatAssetWorkspacePath(pdf15),
	);
	assert.equal(grokPlan.workspaceStaged.length, 1);
	assert.equal(grokPlan.workspaceStaged[0]?.reason, "large-text");

	// Antigravity Gemini accepts 15 MiB PDF and MP3 inline; AGY Claude blocks MP3
	const agyGemini = planAttachmentDelivery({
		runner: "antigravity",
		model: "gemini-4-hydrogen",
		trigger: [pdf15, mp3],
	});
	assert.equal(agyGemini.blocked.length, 0);
	assert.equal(agyGemini.nativeInline.length, 2);

	const agyClaudeBlock = firstBlockedDelivery({
		runner: "antigravity",
		model: "claude-sonnet-5-5",
		trigger: [mp3],
	});
	assert.ok(agyClaudeBlock);
	assert.equal(agyClaudeBlock.reason, "unsupported-modality");
	assert.equal(agyClaudeBlock.modality, "audio");
	assert.equal(
		blockedDeliverySentence("AGY", agyClaudeBlock),
		imageSentences.modality("AGY", "audio"),
	);

	// Composer blocks images with model sentence
	const composerBlock = firstBlockedDelivery({
		runner: "cursor",
		model: "composer-2.5",
		trigger: [older],
	});
	assert.ok(composerBlock);
	assert.equal(
		blockedDeliverySentence("Composer", composerBlock),
		imageSentences.model("Composer"),
	);
});

test("chatAssetStagePath sanitizes unsafe names and formatAssetTranscriptRef formats metadata", () => {
	const id = newId.image();
	const traversal = chatAssetStagePath({
		id,
		name: "../secret/../../a\\b\n.pdf",
	});
	assert.ok(traversal.startsWith(`chat-assets/${id}-`));
	assert.equal(traversal.includes(".."), false);
	assert.equal(traversal.split("/").length, 2);
	assert.equal(isChatAssetInboxPath(traversal), true);
	assert.equal(isChatAssetInboxPath("deliverable.pdf"), false);

	const longName = `${"中".repeat(150)}.pdf`;
	const truncated = chatAssetStagePath({ id, name: longName });
	const segment = truncated.slice("chat-assets/".length);
	assert.ok(Buffer.byteLength(segment, "utf8") <= 180);
	assert.ok(segment.endsWith(".pdf"));

	// 80 CJK characters + ".txt" is 244 UTF-8 bytes before prepending the ID
	// (265 bytes total), which would fail with ENAMETOOLONG on 255-byte filesystems.
	const cjk80 = `${"中".repeat(80)}.txt`;
	const cjkSegment = chatAssetStagePath({ id, name: cjk80 }).slice(
		"chat-assets/".length,
	);
	assert.ok(Buffer.byteLength(cjkSegment, "utf8") <= 180);
	assert.ok(cjkSegment.endsWith(".txt"));

	const emojiName = `${"🎉".repeat(60)}.mp4`;
	const emojiSegment = chatAssetStagePath({ id, name: emojiName }).slice(
		"chat-assets/".length,
	);
	assert.ok(Buffer.byteLength(emojiSegment, "utf8") <= 180);
	assert.ok(emojiSegment.endsWith(".mp4"));
	assert.equal(emojiSegment.includes("\uFFFD"), false);

	const emptyName = chatAssetStagePath({ id, name: " / \\ ... \n " });
	assert.equal(emptyName, `chat-assets/${id}-file`);

	const ref = formatAssetTranscriptRef({
		id,
		name: "spec.pdf",
		mediaType: "application/pdf",
		bytes: 12345,
	});
	assert.equal(
		ref,
		`[asset:${id} spec.pdf, application/pdf, 12345 bytes -> inbox/chat-assets/${id}-spec.pdf]`,
	);
	const inlineRef = formatAssetTranscriptRef(
		{
			id,
			name: "spec.pdf",
			mediaType: "application/pdf",
			bytes: 12345,
		},
		{ inline: true },
	);
	assert.equal(
		inlineRef,
		`[asset:${id} spec.pdf, application/pdf, 12345 bytes (attached natively)]`,
	);
});

test("PostMessageRequest validates reusedImages and PromoteImageRequest defaults cleanly", () => {
	const a = newId.image();
	const b = newId.image();
	assert.equal(
		PostMessageRequest.safeParse({ body: "", reusedImages: [a] }).success,
		true,
	);
	assert.equal(
		PostMessageRequest.safeParse({
			body: "hi",
			images: Array.from({ length: 6 }, () => newId.image()),
			reusedImages: Array.from({ length: 5 }, () => newId.image()),
		}).success,
		false,
	);
	assert.equal(
		PostMessageRequest.safeParse({
			body: "hi",
			images: [a],
			reusedImages: [b],
		}).success,
		true,
	);
	assert.deepEqual(PromoteImageRequest.parse(undefined), {});
	assert.deepEqual(PromoteImageRequest.parse({ name: "  spec.pdf " }), {
		name: "spec.pdf",
	});
});

test("roomChatAssets collects unique recent attachments excluding trigger ids", () => {
	const img1 = asset({ name: "one.png", mediaType: "image/png", bytes: 10 });
	const img2 = asset({
		name: "two.pdf",
		mediaType: "application/pdf",
		bytes: 20,
	});
	const img3 = asset({ name: "three.txt", mediaType: "text/plain", bytes: 30 });
	const authorId = newId.member();
	const collected = roomChatAssets(
		{
			items: [
				{
					kind: "message",
					seq: 1,
					at: "2026-01-01T00:00:00.000Z",
					message: {
						id: newId.message(),
						authorId,
						body: "m1",
						mentions: [],
						images: [img1, img2],
					},
				},
				{
					kind: "message",
					seq: 2,
					at: "2026-01-01T00:01:00.000Z",
					message: {
						id: newId.message(),
						authorId,
						body: "m2",
						mentions: [],
						images: [img2, img3],
					},
				},
			],
		},
		new Set([img3.id]),
	);
	assert.deepEqual(
		collected.map((item) => item.id),
		[img2.id, img1.id],
	);
});
