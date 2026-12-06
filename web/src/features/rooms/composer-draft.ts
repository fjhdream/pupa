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
	(text.trim() !== "" || ready > 0) &&
	!uploading &&
	!failed &&
	!sending &&
	!blocked;

export const unsentDrafts = <T extends { key: string }>(
	current: readonly T[],
	sentKeys: ReadonlySet<string>,
) => current.filter((item) => !sentKeys.has(item.key));

// A failed send is the same post only when the text, images, and this-send
// thinking all match. A different effort or speed must not reuse the id.
export const sameRetry = (
	last: { body: string; images: readonly string[]; thinking: string },
	next: { body: string; images: readonly string[]; thinking: string },
) =>
	last.body === next.body &&
	last.images.join() === next.images.join() &&
	last.thinking === next.thinking;
