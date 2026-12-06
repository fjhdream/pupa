import { readFileSync } from "node:fs";
import { z } from "zod";

const durations = z.record(z.string(), z.number().nonnegative());
export const ciTestDurations = z
	.object({ server: durations, e2e: durations })
	.parse(
		JSON.parse(
			readFileSync(
				new URL("./ci-test-durations.json", import.meta.url),
				"utf8",
			),
		),
	);

export const balancedShard = (
	files: readonly string[],
	seconds: Readonly<Record<string, number>>,
	shard: string,
): string[] => {
	const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
	const index = Number(match?.[1]);
	const count = Number(match?.[2]);
	if (
		!Number.isSafeInteger(index) ||
		!Number.isSafeInteger(count) ||
		index > count ||
		count > files.length ||
		new Set(files).size !== files.length
	) {
		throw new Error(`Invalid test shard ${shard} for ${files.length} files.`);
	}
	// shortcut: new files use one second until CI timings are refreshed; none are omitted.
	const weight = (file: string) => seconds[file] ?? 1;
	const ordered = [...files].sort(
		(a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0),
	);
	const groups = Array.from({ length: count }, () => ({
		seconds: 0,
		files: [] as string[],
	}));
	for (const file of ordered) {
		const group = groups.reduce((a, b) =>
			a.seconds < b.seconds ||
			(a.seconds === b.seconds && a.files.length <= b.files.length)
				? a
				: b,
		);
		group.files.push(file);
		group.seconds += weight(file);
	}
	const selected = groups[index - 1]?.files;
	if (!selected?.length) throw new Error(`Test shard ${shard} has no files.`);
	return selected.sort();
};
