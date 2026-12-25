import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	type Admission,
	admissionOf,
	blocksImageMention,
	blocksMention,
	checkingPrograms,
	offlinePrograms,
	programsFromReport,
	readyReport,
} from "../../../../packages/contract/src/programs.ts";
import {
	contractVersion,
	versionOf,
} from "../../../../packages/contract/src/version.ts";
import type { MachineStateRecord } from "../../store.ts";
import {
	machineStanding,
	readinessOf,
	sandboxUnavailableHint,
} from "./agent-readiness.ts";

const agent = { machineName: "云端沙箱", runner: "claude-code" } as const;
const offline = { online: false, programs: offlinePrograms() };
const contract = String(contractVersion.machine);

function machineState(
	changes: Partial<MachineStateRecord> = {},
): MachineStateRecord {
	return {
		id: newId.machine(),
		ownerId: newId.user(),
		name: agent.machineName,
		createdAt: "2026-12-18T00:00:00.000Z",
		lastSeenAt: null,
		connectionId: null,
		contractVersion: null,
		programs: null,
		mounts: [],
		graceUntil: null,
		hurry: false,
		...changes,
	};
}

test("a sandbox agent the server can wake is preparing until its program first connects, then asleep", () => {
	const wakes = { withinGrace: false, wakesSandboxes: true };
	const preparing = machineStanding(
		agent,
		machineState({ sandbox: true }),
		offline,
		wakes,
	);
	assert.deepEqual(preparing, {
		admission: { kind: "ready", resting: "preparing" },
		contract: versionOf(contract),
	});
	const asleep = machineStanding(
		agent,
		machineState({ sandbox: true, lastSeenAt: "2026-12-18T00:01:00.000Z" }),
		offline,
		wakes,
	);
	assert.deepEqual(asleep.admission, { kind: "ready", resting: "asleep" });
	assert.equal(blocksMention(asleep.admission), false);
	assert.equal(blocksImageMention(asleep.admission), false);
});

test("a server that cannot wake sandboxes blocks an offline sandbox agent and says why", () => {
	const { admission, contract: held } = machineStanding(
		agent,
		machineState({ sandbox: true, lastSeenAt: "2026-12-18T00:01:00.000Z" }),
		offline,
		{ withinGrace: true, wakesSandboxes: false },
	);
	assert.deepEqual(admission, {
		kind: "offline",
		...agent,
		hint: sandboxUnavailableHint,
	});
	assert.equal(blocksMention(admission), true);
	assert.equal(held, undefined);
});

test("a connected sandbox machine is held to what its program reports, like any machine", () => {
	const state = machineState({ sandbox: true, contractVersion: contract });
	const online = {
		online: true,
		programs: programsFromReport(readyReport(), contract),
	};
	const standing = machineStanding(agent, state, online, {
		withinGrace: false,
		wakesSandboxes: true,
	});
	assert.equal(standing.admission.kind, "ready");
	assert.equal(
		standing.admission.kind === "ready" && standing.admission.resting,
		undefined,
	);
	assert.deepEqual(standing.contract, versionOf(contract));
});

test("a connected sandbox machine the server can wake is preparing until it reports its programs", () => {
	const connected = { online: true, programs: checkingPrograms() };
	const seen = {
		contractVersion: contract,
		lastSeenAt: "2026-12-18T00:01:00.000Z",
	};
	const wakes = { withinGrace: false, wakesSandboxes: true };
	assert.deepEqual(
		machineStanding(
			agent,
			machineState({ ...seen, sandbox: true }),
			connected,
			wakes,
		),
		{
			admission: { kind: "ready", resting: "preparing" },
			contract: versionOf(contract),
		},
	);

	const own = machineStanding(agent, machineState(seen), connected, wakes);
	assert.equal(own.admission.kind, "checking");
	assert.equal(blocksMention(own.admission), true);
});

test("a member's own offline machine is offline whether or not the server wakes sandboxes", () => {
	for (const wakesSandboxes of [true, false]) {
		const standing = machineStanding(agent, machineState(), offline, {
			withinGrace: true,
			wakesSandboxes,
		});
		assert.deepEqual(standing, {
			admission: admissionOf(
				agent.machineName,
				agent.runner,
				"offline",
				offline.programs[agent.runner],
				true,
			),
			contract: undefined,
		});
	}
});

test("readiness lists resting agents apart from blocked ones, and omits resting when none rest", () => {
	const restingId = newId.member();
	const blockedId = newId.member();
	const readyId = newId.member();
	const blocked: Admission = {
		kind: "offline",
		...agent,
		hint: sandboxUnavailableHint,
	};
	assert.deepEqual(
		readinessOf(
			new Map<typeof restingId, Admission>([
				[restingId, { kind: "ready", resting: "asleep" }],
				[blockedId, blocked],
				[readyId, { kind: "ready" }],
			]),
		),
		{
			blocked: [
				{ memberId: blockedId, state: "offline", ...agent, hint: blocked.hint },
			],
			resting: [{ memberId: restingId, state: "asleep" }],
		},
	);
	assert.deepEqual(
		readinessOf(new Map([[readyId, { kind: "ready" } as const]])),
		{ blocked: [] },
	);
});
