import type { FeedEntry } from "../runs/index.ts";

export type TimelineView = {
	top: number | null;
	height: number;
	focused: string | null;
	heights: ReadonlyMap<string, number>;
};

// A group and its trigger can share a sequence number.
const rowKey = (entry: FeedEntry) =>
	entry.kind === "group" ? entry.messageId : String(entry.seq);

export const overscan = 400;

export const timelineWindow = (
	entries: readonly FeedEntry[],
	view: TimelineView,
) => {
	const size = (entry: FeedEntry) => view.heights.get(rowKey(entry)) ?? 72;
	const top =
		view.top ??
		entries.reduce((sum, entry) => sum + size(entry), 0) - view.height;
	const rows: { entry: FeedEntry; key: string; before: number }[] = [];
	let y = 0;
	let gap = 0;
	for (const entry of entries) {
		const key = rowKey(entry);
		const height = size(entry);
		if (
			entries.length <= 32 ||
			(y + height > top - overscan && y < top + view.height + overscan) ||
			key === view.focused ||
			(entry.kind === "group" &&
				entry.runs.some(({ run }) => run.status.kind !== "finished"))
		) {
			rows.push({ entry, key, before: gap });
			gap = 0;
		} else {
			gap += height;
		}
		y += height;
	}
	return { rows, after: gap };
};
