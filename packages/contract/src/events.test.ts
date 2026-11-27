import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentConfig, EventBody, handleFromName } from "./events.ts";
import { newId } from "./ids.ts";
import { MachineJob } from "./machine-api.ts";
import {
	defaultClaudePermissions,
	defaultCodexPermissions,
	defaultCursorPermissions,
	runPermissions,
} from "./permissions.ts";
import { AddAgentRequest } from "./web-api.ts";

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

test("two agents saved without permissions do not share one allow list", () => {
	const saved = () =>
		AgentConfig.parse({
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		});
	const first = saved();
	const second = saved();
	assert.equal(first.runner, "claude-code");
	assert.equal(second.runner, "claude-code");
	if (first.runner !== "claude-code" || second.runner !== "claude-code") return;
	first.permissions.allowRead.push("/tmp/only-the-first");
	assert.deepEqual(second.permissions.allowRead, []);
});

test("an agent saved before permissions existed still runs with today's flags", () => {
	const parsed = EventBody.parse({
		kind: "member.joined",
		member: {
			id: newId.member(),
			kind: "agent",
			handle: "claude",
			displayName: "Claude",
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				host: { kind: "server" },
			},
		},
	});
	assert.equal(parsed.kind, "member.joined");
	if (parsed.kind !== "member.joined" || parsed.member.kind !== "agent") return;
	assert.deepEqual(parsed.member.agent.permissions, defaultClaudePermissions);
	assert.deepEqual(runPermissions(parsed.member.agent), {
		runner: "claude-code",
		...defaultClaudePermissions,
	});

	const codex = EventBody.parse({
		kind: "member.joined",
		member: {
			id: newId.member(),
			kind: "agent",
			handle: "codex",
			displayName: "Codex",
			agent: {
				runner: "codex",
				model: "gpt-6.2-sol",
				host: {
					kind: "machine",
					machineId: newId.machine(),
					machineName: "laptop",
				},
			},
		},
	});
	assert.equal(codex.kind, "member.joined");
	if (codex.kind !== "member.joined" || codex.member.kind !== "agent") return;
	assert.deepEqual(codex.member.agent.permissions, defaultCodexPermissions);

	const cursor = EventBody.parse({
		kind: "member.joined",
		member: {
			id: newId.member(),
			kind: "agent",
			handle: "cursor",
			displayName: "Cursor",
			agent: {
				runner: "cursor",
				model: "grok-4.7",
				host: {
					kind: "machine",
					machineId: newId.machine(),
					machineName: "laptop",
				},
			},
		},
	});
	assert.equal(cursor.kind, "member.joined");
	if (cursor.kind !== "member.joined" || cursor.member.kind !== "agent") return;
	assert.deepEqual(cursor.member.agent.permissions, defaultCursorPermissions);

	const job = MachineJob.parse({
		runId: newId.run(),
		prompt: "hello",
		systemPrompt: "",
		workspaceDir: "/work",
		agent: { runner: "claude-code", model: "claude-haiku-5-5" },
	});
	assert.equal(job.agent.runner, "claude-code");
	if (job.agent.runner !== "claude-code") return;
	assert.deepEqual(job.agent.permissions, defaultClaudePermissions);
});

test("approval prompts that the group cannot answer are not a permission value", () => {
	assert.equal(
		AddAgentRequest.safeParse({
			handle: "claude",
			displayName: "Claude",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: {
				permissionMode: "auto",
				permissionPrompts: "host",
			},
		}).success,
		false,
	);
	assert.equal(
		AddAgentRequest.safeParse({
			handle: "codex",
			displayName: "Codex",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: {
				kind: "machine",
				machineId: newId.machine(),
				acceptsRoomCommands: true,
			},
			permissions: { askForApproval: "on-request", sandbox: "read-only" },
		}).success,
		false,
	);
});
