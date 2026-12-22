import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import type { FeedEntry } from "../runs/index.ts";
import { timelineWindow } from "./timeline-window.ts";

const entries: FeedEntry[] = Array.from({ length: 1000 }, (_, seq) => ({
	kind: "joined",
	seq,
	at: "",
	memberId: newId.member(),
}));
const heights = new Map(
	entries.map(({ seq }) => [String(seq), seq % 2 ? 100 : 40]),
);

test("small feeds stay whole, long feeds open at the end", () => {
	const view = { heights, top: null, height: 400, focused: null };
	const small = entries.slice(0, 16);
	assert.deepEqual(
		timelineWindow(small, view).rows.map((row) => row.entry),
		small,
	);
	const { rows, after } = timelineWindow(entries, view);
	assert.equal(rows.at(-1)?.entry, entries.at(-1));
	assert.equal(after, 0);
	assert.ok(rows.length < 40);
});

test("scrolling in either direction preserves variable row positions and reaches every entry", () => {
	const seen = new Set<FeedEntry>();
	for (const direction of [1, -1]) {
		seen.clear();
		for (let i = 0; i < 70000; i += 400) {
			const top = direction === 1 ? i : 69600 - i;
			const { rows, after } = timelineWindow(entries, {
				heights,
				top,
				height: 400,
				focused: null,
			});
			assert.ok(rows.length < 40);
			let y = 0;
			for (const { entry, before } of rows) {
				y += before;
				assert.equal(y, Math.floor(entry.seq / 2) * 140 + (entry.seq % 2) * 40);
				if (y < top + 400 && y + (entry.seq % 2 ? 100 : 40) > top)
					seen.add(entry);
				y += entry.seq % 2 ? 100 : 40;
			}
			assert.equal(y + after, 70000);
		}
		assert.equal(seen.size, entries.length);
	}
});

test("active runs and focused controls stay mounted outside the window", () => {
	const messageId = newId.message();
	const group: FeedEntry = {
		kind: "group",
		seq: 0,
		messageId,
		runs: [
			{
				reply: null,
				run: {
					id: newId.run(),
					agentId: newId.member(),
					triggerMessageId: messageId,
					queuedAt: "",
					steps: [],
					nextBatch: 0,
					status: { kind: "queued" },
				},
			},
		],
	};
	const { rows } = timelineWindow([group, ...entries], {
		heights,
		top: null,
		height: 400,
		focused: "4",
	});
	assert.equal(rows[0]?.entry, group);
	assert.equal(rows[1]?.entry, entries[4]);
	assert.ok(rows.length < 40);
});
