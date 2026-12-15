import assert from "node:assert/strict";
import test from "node:test";
import { Handle } from "@pupa/contract/events.ts";
import { agentHandle } from "./agent-handle.ts";

test("中文名称建议未占用的提及名，保留手填和清空的值", () => {
	const members = ["agent", "agent-2"].map((handle) => ({
		handle: Handle.parse(handle),
	}));
	assert.equal(agentHandle("校对", null, []), "agent");
	assert.equal(Handle.parse(agentHandle("校对", null, members)), "agent-3");
	assert.equal(agentHandle("小林的 Codex", null, members), "codex");
	assert.equal(agentHandle("  ", null, members), "");
	assert.equal(agentHandle("改稿", "editor", members), "editor");
	assert.equal(agentHandle("改稿", "", members), "");
});
