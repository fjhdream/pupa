import assert from "node:assert/strict";
import { test } from "node:test";
import { CpuProfile, summarizeProfile } from "./profile.ts";

const frame = (functionName: string, url = "", lineNumber = 0) => ({
	functionName,
	url,
	lineNumber,
});

test("self time is the sum of a function's samples, as a share of busy time", () => {
	const profile = CpuProfile.parse({
		nodes: [
			{ id: 1, callFrame: frame("(root)") },
			{ id: 2, callFrame: frame("(idle)") },
			{
				id: 3,
				callFrame: frame("render", "http://x/src/Timeline.tsx?t=1", 133),
			},
			{
				id: 4,
				callFrame: frame("render", "http://x/src/Timeline.tsx?t=1", 133),
			},
			{ id: 5, callFrame: frame("", "http://x/src/App.tsx", 9) },
		],
		samples: [2, 3, 4, 5, 3],
		timeDeltas: [6000, 1000, 2000, 1000, 0],
	});

	const summary = summarizeProfile(profile, 10);

	assert.equal(summary.sampledMs, 10);
	assert.equal(summary.idleMs, 6);
	assert.deepEqual(summary.rows, [
		{ name: "render", where: "Timeline.tsx:134", ms: 3, share: 0.75 },
		{ name: "(anonymous)", where: "App.tsx:10", ms: 1, share: 0.25 },
	]);
});

test("the summary keeps only the top rows", () => {
	const profile = CpuProfile.parse({
		nodes: [
			{ id: 1, callFrame: frame("a") },
			{ id: 2, callFrame: frame("b") },
		],
		samples: [1, 2],
		timeDeltas: [1000, 3000],
	});

	assert.deepEqual(
		summarizeProfile(profile, 1).rows.map((row) => row.name),
		["b"],
	);
});
