import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import type { Member } from "@pupa/contract/events.ts";
import {
	ClientMessageId,
	type DeliveryId,
	ImageId,
	MemberId,
	type UserId,
} from "@pupa/contract/ids.ts";
import {
	AttachmentMediaType,
	attachmentLimits,
	MessageImage,
} from "@pupa/contract/images.ts";
import { Thinking } from "@pupa/contract/thinking.ts";
import { z } from "zod";
import type { BlockedAgents } from "../../agent-readiness.ts";
import type { ClientError } from "../../diagnostics/http.ts";
import { errorText } from "../../error-text.ts";
import { t } from "../../i18n.ts";
import { imageSentences } from "../../images.ts";

export const draftCanSend = ({
	text,
	ready,
	uploading,
	failed,
	sending,
	blocked,
}: {
	text: string;
	ready: number;
	uploading: boolean;
	failed: boolean;
	sending: boolean;
	blocked: boolean;
}) =>
	(blankAsEmpty(text) !== "" || ready > 0) &&
	!uploading &&
	!failed &&
	!sending &&
	!blocked;

export const unsentDrafts = <T extends { key: string }>(
	current: readonly T[],
	sentKeys: ReadonlySet<string>,
) => current.filter((item) => !sentKeys.has(item.key));

export const composerDraftKey = (userId: UserId, deliveryId: DeliveryId) =>
	`pupa:composer-draft:${userId}:${deliveryId}`;

type DraftRead = {
	getItem(key: string): string | null;
};

type DraftWrite = {
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
};

export const readComposerDraft = (
	storage: DraftRead,
	userId: UserId,
	deliveryId: DeliveryId,
): string => {
	try {
		return storage.getItem(composerDraftKey(userId, deliveryId)) ?? "";
	} catch {
		return "";
	}
};

export const writeComposerDraft = (
	storage: DraftWrite,
	userId: UserId,
	deliveryId: DeliveryId,
	text: string,
) => {
	try {
		const key = composerDraftKey(userId, deliveryId);
		// Legacy drafts have no verifiable owner.
		storage.removeItem(`pupa:composer-draft:${deliveryId}`);
		if (text === "") storage.removeItem(key);
		else storage.setItem(key, text);
	} catch {
		// The in-memory draft still works when storage is disabled.
	}
};

// Accessing sessionStorage itself can throw. Resolve it inside the helpers' try blocks.
export const draftStorage: DraftRead & DraftWrite = {
	getItem(key: string) {
		return sessionStorage.getItem(key);
	},
	setItem(key: string, value: string) {
		sessionStorage.setItem(key, value);
	},
	removeItem(key: string) {
		sessionStorage.removeItem(key);
	},
};

const pendingPost = z.object({
	clientMessageId: ClientMessageId,
	body: z.string(),
	images: z.array(ImageId),
	reusedImages: z.array(ImageId),
	imageOrder: z.array(ImageId),
	thinking: z.string(),
});
export type PendingPost = z.infer<typeof pendingPost>;

const draftDetails = z.object({
	files: z
		.array(
			z.union([
				z.object({ image: MessageImage, reused: z.boolean().optional() }),
				z.object({
					name: z.string(),
					mediaType: AttachmentMediaType,
					bytes: z.number(),
				}),
			]),
		)
		.max(attachmentLimits.maxCount),
	overrides: z.array(z.object({ memberId: MemberId, thinking: Thinking })),
	pending: pendingPost.optional(),
	rejection: z
		.object({ imageId: ImageId, status: z.literal([404, 409]) })
		.optional(),
});
export type DraftDetails = z.infer<typeof draftDetails>;

export function attachmentRejection(
	error: ClientError,
	ids: readonly ImageId[],
): DraftDetails["rejection"] {
	const status = error.httpStatus;
	if (error.kind !== "api" || (status !== 404 && status !== 409)) {
		return undefined;
	}
	const imageId = ids.find((id) => error.message.includes(id));
	return imageId && { imageId, status };
}

export function readDraftDetails(
	storage: DraftRead,
	key: string,
): DraftDetails {
	try {
		const data = storage.getItem(`${key}:details`);
		if (data) return draftDetails.parse(JSON.parse(data));
	} catch {
		// Invalid or unavailable details must not block restoring the text.
	}
	return { files: [], overrides: [] };
}

export function writeDraftDetails(
	storage: DraftWrite,
	key: string,
	details: DraftDetails,
) {
	try {
		if (details.files.length || details.overrides.length || details.pending) {
			storage.setItem(`${key}:details`, JSON.stringify(details));
		} else {
			storage.removeItem(`${key}:details`);
		}
	} catch {
		// Storage may be full. Keep the attachments in memory.
	}
}

// A failed send is the same post only when the text, images, and this-send
// thinking all match. A different effort or speed must not reuse the id.
export const sameRetry = (
	last: {
		body: string;
		images: readonly string[];
		reusedImages?: readonly string[];
		imageOrder?: readonly string[];
		thinking: string;
	},
	next: {
		body: string;
		images: readonly string[];
		reusedImages?: readonly string[];
		imageOrder?: readonly string[];
		thinking: string;
	},
) =>
	last.body === next.body &&
	last.images.join() === next.images.join() &&
	(last.reusedImages ?? []).join() === (next.reusedImages ?? []).join() &&
	(last.imageOrder ?? []).join() === (next.imageOrder ?? []).join() &&
	last.thinking === next.thinking;

export type AttachmentError =
	| "count"
	| { name: string; image: boolean; maxBytes?: number };
export function attachmentErrorText(error: AttachmentError | null) {
	if (!error) return null;
	if (error === "count") return imageSentences.count;
	const name =
		error.name || (error.image ? t("图片", "Image") : t("附件", "Attachment"));
	return error.maxBytes === undefined
		? imageSentences.type(name)
		: imageSentences.sizeWithArtifactsHint(name, error.maxBytes);
}

export function placeholderFor(
	members: readonly Member[],
	blocked: BlockedAgents,
) {
	const agent = members.find(
		(member) => member.kind === "agent" && !blocked.has(member.id),
	);
	if (agent === undefined) return t("写消息…", "Write a message…");
	const prompt = t(`用 @${agent.handle} 交办`, `Ask @${agent.handle}`);
	return prompt.replaceAll(" ", "").length <= 16
		? prompt
		: t("用 @ 交办", "Use @ to assign");
}

export function draftStatus({
	error,
	uncertain,
	unchanged,
	problem,
	rejected,
}: {
	error: ClientError | null;
	uncertain: boolean;
	unchanged: boolean;
	problem: string | null;
	rejected?: { name: string; status: 404 | 409 };
}) {
	if (rejected) {
		return rejected.status === 409
			? t(
					`「${rejected.name}」已发送，请移除后再引用。`,
					`“${rejected.name}” was sent. Remove it, then reuse it.`,
				)
			: t(
					`「${rejected.name}」已失效，请移除后重加。`,
					`“${rejected.name}” expired. Remove it and reattach.`,
				);
	}
	if (error === null && !uncertain) {
		return problem;
	}
	if (uncertain && !unchanged) {
		return (
			problem ??
			t(
				"上次可能已发送，确认后将另发一条。",
				"The last one may have been sent. Confirm to send this as new.",
			)
		);
	}
	if (error === null || (error.kind === "api" && uncertain)) {
		return t("发送未确认，可原样重试。", "Send unconfirmed. Retry unchanged.");
	}
	if (error.kind === "network") {
		return t(
			"已断线，发送未确认，重连后可原样重试。",
			"Disconnected, send unconfirmed. Reconnect to retry unchanged.",
		);
	}
	return error.kind === "api"
		? t(`未发送：${errorText(error)}`, `Not sent. ${errorText(error)}`)
		: t(
				`发送未确认：${errorText(error)}`,
				`Send unconfirmed. ${errorText(error)}`,
			);
}
