import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import type { Machine } from "@pupa/contract/web-api.ts";
import { MountName } from "@pupa/contract/workspaces.ts";
import { offersByMode } from "../../mode.ts";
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
	};
};

test("duplicate machine names get stable, distinct labels", () => {
	const a = machine("校对", true);
	const b = machine("校对", true);
	assert.equal(machineLabel(a, [a]), a.name);
	assert.notEqual(machineLabel(a, [a, b]), machineLabel(b, [a, b]));
	assert.equal(machineLabel(a, [a, b]), machineLabel(a, [b, a]));
});

test("in local mode an agent goes on this computer without asking for consent", () => {
	const here = machine("this-mac", true);
	assert.deepEqual(
		placementOf({ kind: "machine", machine: here }, offersByMode.local, null),
		{ kind: "machine", machineId: here.id, acceptsRoomCommands: true },
	);
});

test("in shared mode a machine is placed only once its owner consents to that machine", () => {
	const laptop = machine("laptop", true);
	const desktop = machine("desktop", true);
	const host = { kind: "machine", machine: laptop } as const;
	assert.equal(placementOf(host, offersByMode.shared, null), null);
	assert.equal(placementOf(host, offersByMode.shared, desktop.id), null);
	assert.deepEqual(placementOf(host, offersByMode.shared, laptop.id), {
		kind: "machine",
		machineId: laptop.id,
		acceptsRoomCommands: true,
	});
	assert.deepEqual(placementOf({ kind: "server" }, offersByMode.shared, null), {
		kind: "server",
	});
});

test("without the server an agent goes on the picked machine, else the first one online", () => {
	const asleep = machine("asleep", false);
	const awake = machine("awake", true);
	const machines = [asleep, awake];
	assert.deepEqual(
		chooseHost({ picked: "server", canUseServer: false, machines }),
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
	assert.deepEqual(resolveWorkspaceBacking({ kind: "server" }, docs), {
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
	assert.deepEqual(
		resolveWorkspaceBacking({ kind: "machine", machine: laptop }, repo),
		{ kind: "remote-desk" },
	);
});
