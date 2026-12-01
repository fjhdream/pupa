import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import type { Machine } from "@pupa/contract/web-api.ts";
import { chooseHost, placementOf } from "./agent-host.ts";
import { offersByMode } from "./mode.ts";

const machine = (name: string, online: boolean): Machine => {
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
		createdAt: "2026-11-28T00:00:00.000Z",
	};
};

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
