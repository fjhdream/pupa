import { blankAsEmpty } from "@pupa/contract/blank-text.ts";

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

export const composerDraftKey = (deliveryId: string) =>
	`pupa:composer-draft:${deliveryId}`;

type DraftRead = {
	getItem(key: string): string | null;
};

type DraftWrite = {
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
};

export const readComposerDraft = (
	storage: DraftRead,
	deliveryId: string,
): string => {
	try {
		return storage.getItem(composerDraftKey(deliveryId)) ?? "";
	} catch {
		return "";
	}
};

export const writeComposerDraft = (
	storage: DraftWrite,
	deliveryId: string,
	text: string,
) => {
	try {
		const key = composerDraftKey(deliveryId);
		if (text === "") storage.removeItem(key);
		else storage.setItem(key, text);
	} catch {}
};

// A failed send is the same post only when the text, images, and this-send
// thinking all match. A different effort or speed must not reuse the id.
export const sameRetry = (
	last: { body: string; images: readonly string[]; thinking: string },
	next: { body: string; images: readonly string[]; thinking: string },
) =>
	last.body === next.body &&
	last.images.join() === next.images.join() &&
	last.thinking === next.thinking;
