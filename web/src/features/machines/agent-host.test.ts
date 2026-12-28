import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { AddAgentRequest, type Machine } from "@pupa/contract/web-api.ts";
import { MountName } from "@pupa/contract/workspaces.ts";
import {
	chooseHost,
	machineLabel,
	placementOf,
	resolveWorkspaceBacking,
} from "./agent-host.ts";

const machine = (
	name: string,
	online: boolean,
	mounts: Machine["mounts"] = [],
): Machine => {
	const offline = { state: "offline" } as const;
	return {
		id: newId.machine(),
		name,
		online,
		programs: {
			"claude-code": offline,
			codex: offline,
			cursor: offline,
			antigravity: offline,
		},
		mounts,
		createdAt: "2026-11-28T00:00:00.000Z",
		autoApprove: false,
	};
};

test("duplicate machine names get stable, distinct labels", () => {
	const a = machine("校对", true);
	const b = machine("校对", true);
	assert.equal(machineLabel(a, [a]), a.name);
	assert.notEqual(machineLabel(a, [a, b]), machineLabel(b, [a, b]));
	assert.equal(machineLabel(a, [a, b]), machineLabel(a, [b, a]));
});

test("a machine is placed only once its owner consents to that machine", () => {
	const laptop = machine("laptop", true);
	const desktop = machine("desktop", true);
	const host = { kind: "machine", machine: laptop } as const;
	assert.equal(placementOf(host, null), null);
	assert.equal(placementOf(host, desktop.id), null);
	assert.deepEqual(placementOf(host, laptop.id), {
		kind: "machine",
		machineId: laptop.id,
		acceptsRoomCommands: true,
	});
	assert.deepEqual(placementOf({ kind: "server" }, null), {
		kind: "server",
	});
});

test("a cloud sandbox is offered only with the right, and needs no machine consent", () => {
	const asleep = machine("asleep", false);
	const awake = machine("awake", true);
	const allowed = { canUseServer: false, canUseSandbox: true };
	assert.deepEqual(
		chooseHost({ picked: "sandbox", ...allowed, machines: [] }),
		{
			kind: "sandbox",
		},
	);
	assert.deepEqual(
		chooseHost({ picked: null, ...allowed, machines: [asleep] }),
		{ kind: "sandbox" },
	);
	assert.deepEqual(
		chooseHost({ picked: null, ...allowed, machines: [asleep, awake] }),
		{ kind: "machine", machine: awake },
	);
	// A lost permission must never move an explicit choice to another host.
	assert.equal(
		chooseHost({ picked: "sandbox", canUseServer: true, machines: [awake] }),
		null,
	);
	assert.equal(
		chooseHost({ picked: "sandbox", canUseServer: false, machines: [asleep] }),
		null,
	);
	const host = placementOf({ kind: "sandbox" }, null);
	assert.deepEqual(host, { kind: "sandbox" });
	const request = AddAgentRequest.parse({
		handle: "sandy",
		displayName: "Sandy",
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host,
	});
	assert.deepEqual(request.host, { kind: "sandbox" });
	assert.equal(
		resolveWorkspaceBacking({ kind: "sandbox" }, MountName.parse("docs")),
		null,
	);
	assert.deepEqual(resolveWorkspaceBacking({ kind: "sandbox" }, null), {
		kind: "remote-desk",
	});
});

test("without the server an agent goes on the picked machine, else the first one online", () => {
	const asleep = machine("asleep", false);
	const awake = machine("awake", true);
	const machines = [asleep, awake];
	assert.equal(
		chooseHost({ picked: "server", canUseServer: false, machines }),
		null,
	);
	assert.equal(
		chooseHost({ picked: asleep.id, canUseServer: true, machines: [awake] }),
		null,
	);
	assert.equal(
		chooseHost({ picked: asleep.id, canUseServer: false, machines: [awake] }),
		null,
	);
	assert.deepEqual(
		chooseHost({ picked: null, canUseServer: false, machines }),
		{ kind: "machine", machine: awake },
	);
	assert.deepEqual(
		chooseHost({ picked: asleep.id, canUseServer: false, machines }),
		{ kind: "machine", machine: asleep },
	);
	assert.equal(
		chooseHost({ picked: null, canUseServer: false, machines: [] }),
		null,
	);
	assert.deepEqual(chooseHost({ picked: null, canUseServer: true, machines }), {
		kind: "server",
	});
});

test("resolves workspace backing safely across server and machine mounts", () => {
	const docs = MountName.parse("docs");
	const repo = MountName.parse("repo");
	const laptop = machine("laptop", true, [{ name: docs, label: "产品文档" }]);
	assert.equal(resolveWorkspaceBacking({ kind: "server" }, docs), null);
	assert.deepEqual(resolveWorkspaceBacking({ kind: "server" }, null), {
		kind: "remote-desk",
	});
	assert.deepEqual(
		resolveWorkspaceBacking({ kind: "machine", machine: laptop }, null),
		{ kind: "remote-desk" },
	);
	assert.deepEqual(
		resolveWorkspaceBacking({ kind: "machine", machine: laptop }, docs),
		{ kind: "host-mount", mountName: docs },
	);
	assert.equal(
		resolveWorkspaceBacking({ kind: "machine", machine: laptop }, repo),
		null,
	);
});
