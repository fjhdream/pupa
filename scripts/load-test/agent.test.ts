import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunStep } from "../../packages/contract/src/events.ts";
import { executionWorkspace } from "../../src/runtime/workspace.ts";
import { createFakeAgent } from "./agent.ts";

const run = async (prompt: string) => {
	const steps: RunStep[] = [];
	let finished: boolean | undefined;
	const agent = createFakeAgent({
		now: () => 1000,
		defaults: () => ({ steps: 1, every: 1 }),
		started: () => {},
		stepped: () => {},
		finished: (replied) => {
			finished = replied;
		},
	});
	const { reply } = await agent(
		{
			prompt,
			systemPrompt: "",
			workspace: executionWorkspace({ rootPath: "/tmp" }),
			model: "claude-haiku-5-5",
			signal: new AbortController().signal,
		},
		(step) => steps.push(step),
	);
	return { steps, reply, finished };
};

test("the burst's steps carry their own stamp", async () => {
	const { steps, reply, finished } = await run(
		"Recent messages:\n@p0: hello\n\nRequest to act on:\n@p0: @agent0 steps=3 every=1 burst",
	);
	assert.deepEqual(
		steps.map((step) => (step.kind === "note" ? step.text : "")),
		["bt=1000;", "bt=1000;", "bt=1000;"],
	);
	assert.equal(reply, "rt=1000; done");
	assert.equal(finished, true);
});

test("an earlier burst in the room does not mark a later run", async () => {
	const { steps } = await run(
		"Recent messages:\n@p0: @agent0 steps=3 every=1 burst\n\nRequest to act on:\n@p1: @agent0 steps=2 every=1",
	);
	assert.deepEqual(
		steps.map((step) => (step.kind === "note" ? step.text : "")),
		["st=1000;", "st=1000;"],
	);
});
