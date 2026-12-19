import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "./ids.ts";
import { AddAgentRequest, AgentReadinessList } from "./web-api.ts";

const agent = {
	handle: "sandy",
	displayName: "Sandy",
	host: { kind: "sandbox" },
};

test("only a Claude Code agent may be placed in a cloud sandbox", () => {
	const claude = AddAgentRequest.parse({
		...agent,
		runner: "claude-code",
		model: "claude-haiku-5-5",
	});
	assert.deepEqual(claude.host, { kind: "sandbox" });
	assert.equal(
		AddAgentRequest.parse({ ...agent, model: "claude-haiku-5-5" }).runner,
		"claude-code",
	);
	const codex = { ...agent, runner: "codex", model: "gpt-6.3-astra" };
	assert.equal(AddAgentRequest.safeParse(codex).success, false);
	assert.equal(
		AddAgentRequest.safeParse({
			...codex,
			host: {
				kind: "machine",
				machineId: newId.machine(),
				acceptsRoomCommands: true,
			},
		}).success,
		true,
	);
});

test("a resting state this page does not know reads as asleep", () => {
	const memberId = newId.member();
	const list = AgentReadinessList.parse({
		blocked: [],
		resting: [{ memberId, state: "hibernating" }],
	});
	assert.deepEqual(list.resting, [{ memberId, state: "asleep" }]);
	assert.equal(AgentReadinessList.parse({ blocked: [] }).resting, undefined);
});
