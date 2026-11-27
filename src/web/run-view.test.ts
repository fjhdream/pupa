import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunStep } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import type { Run, RunStatus } from "../../packages/contract/src/room.ts";
import { elapsedMs, failedToolCount, pairSteps } from "./run-view.ts";

const steps: RunStep[] = [
	{ kind: "note", text: "先看看目录。" },
	{ kind: "tool", callId: "a", tool: "Bash", summary: "ls" },
	{ kind: "tool", callId: "b", tool: "Read", summary: "package.json" },
	{ kind: "tool-result", callId: "b", ok: false },
	{ kind: "tool-result", callId: "a", ok: true },
	{ kind: "tool", callId: "c", tool: "Edit", summary: "src/main.ts" },
];

const shape = (runOver: boolean) =>
	pairSteps(steps, runOver).map((view) =>
		view.kind === "note" ? `note ${view.text}` : `${view.tool} ${view.state}`,
	);

test("merges each tool call with its result by call id, in call order", () => {
	assert.deepEqual(shape(false), [
		"note 先看看目录。",
		"Bash succeeded",
		"Read failed",
		"Edit running",
	]);
});

test("marks a tool call that never got a result as interrupted once the run is over", () => {
	assert.deepEqual(shape(true).at(-1), "Edit interrupted");
});

test("ignores a result whose call never arrived", () => {
	assert.deepEqual(
		pairSteps([{ kind: "tool-result", callId: "x", ok: true }], false),
		[],
	);
});

const run = (status: RunStatus): Run => ({
	id: newId.run(),
	agentId: newId.member(),
	triggerMessageId: newId.message(),
	queuedAt: "2026-11-24T10:00:00.000Z",
	steps: [],
	status,
});

test("counts elapsed time from the start, to now while running and to the end once finished", () => {
	const now = Date.parse("2026-11-24T10:00:30.000Z");
	assert.equal(elapsedMs(run({ kind: "queued" }), now), 0);
	assert.equal(
		elapsedMs(
			run({ kind: "running", startedAt: "2026-11-24T10:00:05.000Z" }),
			now,
		),
		25_000,
	);
	assert.equal(
		elapsedMs(
			run({
				kind: "finished",
				startedAt: "2026-11-24T10:00:05.000Z",
				finishedAt: "2026-11-24T10:00:17.000Z",
				outcome: { kind: "cancelled" },
			}),
			now,
		),
		12_000,
	);
	assert.equal(
		elapsedMs(
			run({
				kind: "finished",
				startedAt: null,
				finishedAt: "2026-11-24T10:00:17.000Z",
				outcome: { kind: "cancelled" },
			}),
			now,
		),
		0,
	);
});

test("counts the tool calls that failed, not the ones still open", () => {
	assert.equal(failedToolCount(pairSteps(steps, true)), 1);
	assert.equal(failedToolCount(pairSteps(steps.slice(0, 2), true)), 0);
});
