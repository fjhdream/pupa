import assert from "node:assert/strict";
import { test } from "node:test";
import { AddAgentRequest } from "./api.ts";
import { AgentConfig, handleFromName } from "./events.ts";
import { newId } from "./ids.ts";

test("derives a handle from a display name", () => {
	assert.equal(handleFromName("Claude"), "claude");
	assert.equal(handleFromName("Ana Lima"), "ana-lima");
	assert.equal(handleFromName("  Build Bot 2! "), "build-bot-2");
});

test("finds no handle in a name without latin letters or digits", () => {
	assert.equal(handleFromName("小助手"), null);
	assert.equal(handleFromName(""), null);
});

test("keeps the derived handle within 32 characters", () => {
	assert.equal(handleFromName("a".repeat(40))?.length, 32);
});

test("an agent config accepts codex and cursor only on a machine", () => {
	const machine = {
		kind: "machine" as const,
		machineId: newId.machine(),
		machineName: "laptop",
	};
	assert.equal(
		AgentConfig.safeParse({
			runner: "codex",
			model: "gpt-6.2-sol",
			host: machine,
		}).success,
		true,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "cursor",
			model: "grok-4.7",
			host: machine,
		}).success,
		true,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "codex",
			model: "gpt-6.2-sol",
			host: { kind: "server" },
		}).success,
		false,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "cursor",
			model: "not-a-model",
			host: machine,
		}).success,
		false,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		}).success,
		true,
	);
});

test("adding an agent still accepts a claude payload without a runner", () => {
	const machineId = newId.machine();
	const legacy = AddAgentRequest.safeParse({
		handle: "claude",
		displayName: "Claude",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
	});
	assert.equal(legacy.success, true);
	if (!legacy.success) return;
	assert.equal(legacy.data.runner, "claude-code");

	assert.equal(
		AddAgentRequest.safeParse({
			handle: "codex",
			displayName: "Codex",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: { kind: "server" },
		}).success,
		false,
	);
	const placed = AddAgentRequest.safeParse({
		handle: "cursor",
		displayName: "Cursor",
		runner: "cursor",
		model: "composer-2.5",
		host: {
			kind: "machine",
			machineId,
			acceptsRoomCommands: true,
		},
	});
	assert.equal(placed.success, true);
});
