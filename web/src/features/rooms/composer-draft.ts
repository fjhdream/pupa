import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import type { DeliveryId, UserId } from "@pupa/contract/ids.ts";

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
	} catch {}
};

// A failed send is the same post only when the text, images, and this-send
// thinking all match. A different effort or speed must not reuse the id.
export const sameRetry = (
	last: {
		body: string;
		images: readonly string[];
		reusedImages?: readonly string[];
		thinking: string;
	},
	next: {
		body: string;
		images: readonly string[];
		reusedImages?: readonly string[];
		thinking: string;
	},
) =>
	last.body === next.body &&
	last.images.join() === next.images.join() &&
	(last.reusedImages ?? []).join() === (next.reusedImages ?? []).join() &&
	last.thinking === next.thinking;
