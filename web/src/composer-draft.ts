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
