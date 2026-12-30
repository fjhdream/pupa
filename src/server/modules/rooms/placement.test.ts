import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle } from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import {
	type AddAgentRequest,
	Email,
} from "../../../../packages/contract/src/web-api.ts";
import { MountName } from "../../../../packages/contract/src/workspaces.ts";
import type { MachineRecord } from "../../store.ts";
import { foundDelivery } from "./decisions.ts";
import { addAgent } from "./placement.ts";

const anaUser = {
	id: newId.user(),
	email: Email.parse("ana@example.com"),
	displayName: "Ana",
	mayRunServerAgents: false,
};

function foundedRoom() {
	const founded = foundDelivery(anaUser);
	assert.ok(founded.ok);
	const deliveryId = newId.delivery();
	const state = founded.events.reduce(
		(current: RoomState, body) =>
			reduceRoom(current, {
				deliveryId,
				seq: current.lastSeq + 1,
				at: new Date().toISOString(),
				...body,
			}),
		emptyRoom,
	);
	const ana = state.members[0];
	assert.ok(ana?.kind === "human");
	return { state, ana };
}

const { state: room, ana } = foundedRoom();

function claude(
	host: AddAgentRequest["host"],
	backing?: NonNullable<AddAgentRequest["workspace"]>["backing"],
): AddAgentRequest {
	return {
		handle: Handle.parse("cloud"),
		displayName: "Cloud",
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host,
		...(backing === undefined
			? {}
			: { workspace: { backing, syncMode: "auto" } }),
	};
}

test("an admin of a server that wakes sandboxes adds an agent in a cloud sandbox", () => {
	const decision = addAgent(
		room,
		{ member: ana, mayRunServerAgents: false, mayRunSandboxAgents: true },
		claude({ kind: "sandbox" }),
		() => undefined,
	);
	assert.ok(decision.ok);
	const joined = decision.events[0];
	assert.ok(joined?.kind === "member.joined" && joined.member.kind === "agent");
	const { host, workspace } = joined.member.agent;
	assert.ok(host.kind === "machine");
	assert.deepEqual(host, {
		kind: "machine",
		machineId: host.machineId,
		machineName: "云端沙箱",
		sandbox: true,
	});
	assert.deepEqual(workspace?.backing, { kind: "remote-desk" });
});

test("a caller who may not run sandbox agents cannot place one", () => {
	for (const mayRunSandboxAgents of [false, undefined]) {
		assert.deepEqual(
			addAgent(
				room,
				{ member: ana, mayRunServerAgents: true, mayRunSandboxAgents },
				claude({ kind: "sandbox" }),
				() => undefined,
			),
			{
				ok: false,
				rejection: {
					kind: "admin_only",
					action: "add an agent that runs in a cloud sandbox",
				},
			},
		);
	}
});

test("a server that cannot wake sandboxes refuses a sandbox agent to everyone for that reason", () => {
	for (const mayRunSandboxAgents of [true, false]) {
		assert.deepEqual(
			addAgent(
				room,
				{
					member: ana,
					mayRunServerAgents: true,
					mayRunSandboxAgents,
					wakesSandboxes: false,
				},
				claude({ kind: "sandbox" }),
				() => undefined,
			),
			{ ok: false, rejection: { kind: "sandboxes_unavailable" } },
		);
	}
});

test("a sandbox machine takes no second agent through machine placement", () => {
	const sandboxMachine: MachineRecord = {
		id: newId.machine(),
		ownerId: anaUser.id,
		name: "云端沙箱",
		createdAt: new Date().toISOString(),
		sandbox: true,
	};
	assert.deepEqual(
		addAgent(
			room,
			{ member: ana, mayRunServerAgents: true, mayRunSandboxAgents: true },
			claude({
				kind: "machine",
				machineId: sandboxMachine.id,
				acceptsRoomCommands: true,
			}),
			(id) => (id === sandboxMachine.id ? sandboxMachine : undefined),
			() => ({ kind: "ready" }),
		),
		{ ok: false, rejection: { kind: "machine_unavailable" } },
	);
});

test("a sandbox agent works only in the remote desk", () => {
	const mountName = MountName.parse("project-a");
	assert.deepEqual(
		addAgent(
			room,
			{ member: ana, mayRunServerAgents: false, mayRunSandboxAgents: true },
			claude({ kind: "sandbox" }, { kind: "host-mount", mountName }),
			() => undefined,
			() => ({ kind: "ready" }),
			() => [{ name: mountName, label: "Project A" }],
		),
		{ ok: false, rejection: { kind: "sandbox_mount_forbidden" } },
	);
});
