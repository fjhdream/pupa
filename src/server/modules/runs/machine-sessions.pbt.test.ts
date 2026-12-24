import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { newId, type UserId } from "../../../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { at, insertOwner, openWorld } from "../../run-queue-testing.ts";
import type { MachineStateRecord } from "../../store.ts";

interface Machine extends MachineStateRecord {
	revoked: boolean;
}

// Machines, sessions and owners are indexes, so that they repeat. A grace is in
// seconds from now.
interface Step {
	kind:
		| "connect"
		| "disconnect"
		| "report programs"
		| "ask to reconnect"
		| "take the request"
		| "give grace"
		| "end grace"
		| "end this session's grace"
		| "touch"
		| "touch if idle"
		| "revoke";
	machine: number;
	session: number;
	owner: number;
	grace: number;
	graceFromNow: boolean;
}

const step = fc.record<Step>({
	kind: fc.constantFrom<Step["kind"]>(
		"connect",
		"connect",
		"connect",
		"disconnect",
		"disconnect",
		"report programs",
		"report programs",
		"ask to reconnect",
		"take the request",
		"give grace",
		"end grace",
		"end this session's grace",
		"touch",
		"touch if idle",
		"touch if idle",
		"revoke",
	),
	machine: fc.constantFrom(0, 0, 0, 1, 2),
	session: fc.constantFrom(0, 0, 0, 1),
	owner: fc.integer({ min: 0, max: 1 }),
	grace: fc.integer({ min: -1, max: 9 }),
	graceFromNow: fc.boolean(),
});

function steps(...list: Array<[Step["kind"], number, number?]>): Step[] {
	return list.map(([kind, machine, session = 0]) => ({
		kind,
		machine,
		session,
		owner: 0,
		grace: 0,
		graceFromNow: false,
	}));
}

const twoMachinesDropAndReturn = steps(
	["connect", 0],
	["connect", 1],
	["report programs", 0],
	["report programs", 1],
	["disconnect", 0],
	["disconnect", 1],
	["connect", 0],
	["connect", 1],
	["touch if idle", 1],
	["end this session's grace", 0],
	["report programs", 0],
	["report programs", 1],
	["touch if idle", 1],
	["connect", 0, 1],
);
// The first grace ends at 5 seconds, between the last two drops.
const machineDropsAgain = steps(
	["connect", 0],
	["disconnect", 0],
	["connect", 0],
	["disconnect", 0],
	["connect", 0],
	["touch", 0],
	["disconnect", 0],
);
const revokedMachineReturns = steps(
	["ask to reconnect", 0],
	["revoke", 0],
	["take the request", 0],
	["connect", 0],
	["connect", 0, 1],
);

test("PBT: a machine's session, grace and requests change only for that machine and its current session", async (t) => {
	const { store } = await openWorld(t);
	const programs = readyReport();

	async function insertMachines(owners: UserId[]) {
		const machines: Machine[] = [];
		for (const ownerId of owners) {
			const id = newId.machine();
			const record = { id, ownerId, name: "Box", createdAt: at(-60) };
			await store.insertMachine(record, `hash_${id}`);
			machines.push({
				...record,
				lastSeenAt: null,
				connectionId: null,
				contractVersion: null,
				programs: null,
				mounts: [],
				graceUntil: null,
				hurry: false,
				revoked: false,
			});
		}
		return machines;
	}

	async function take(
		{ kind, grace, graceFromNow }: Step,
		box: Machine,
		connectionId: NonNullable<Machine["connectionId"]>,
		ownerId: UserId,
		second: number,
	): Promise<[unknown, unknown]> {
		const { id } = box;
		const now = at(second);
		const previous = box.connectionId;
		const isCurrent = previous === connectionId;
		switch (kind) {
			case "connect": {
				const answer = await store.heartbeatMachine({
					register: true,
					id,
					connectionId,
					contractVersion: "2.0",
					at: now,
				});
				if (box.revoked) return [answer, null];
				box.connectionId = connectionId;
				box.contractVersion = "2.0";
				box.programs = null;
				box.lastSeenAt = now;
				return [
					answer,
					{
						replaced: false,
						previousConnectionId: isCurrent ? null : previous,
						hurry: box.hurry,
					},
				];
			}
			case "disconnect": {
				const answer = await store.disconnectMachineSession({
					id,
					connectionId,
					at: now,
					graceMs: 5_000,
					anchorAtDisconnect: graceFromNow,
				});
				if (!isCurrent) return [answer, undefined];
				if (box.graceUntil === null || box.graceUntil <= now) {
					const from = graceFromNow ? now : (box.lastSeenAt ?? now);
					box.graceUntil = new Date(Date.parse(from) + 5_000).toISOString();
				}
				box.connectionId = null;
				box.programs = null;
				return [answer, { graceUntil: box.graceUntil }];
			}
			case "report programs": {
				const answer = await store.heartbeatMachine({
					id,
					connectionId,
					programs,
					at: now,
				});
				if (box.revoked) return [answer, null];
				const told = { previousConnectionId: null, hurry: false };
				if (previous === null) {
					return [answer, { ...told, replaced: false, expired: true }];
				}
				if (!isCurrent) return [answer, { ...told, replaced: true }];
				box.programs = programs;
				box.lastSeenAt = now;
				return [answer, { ...told, replaced: false, hurry: box.hurry }];
			}
			case "ask to reconnect":
				await store.requestMachineReconnect(id);
				box.hurry = !box.revoked;
				return [undefined, undefined];
			case "take the request": {
				const asked = box.hurry;
				box.hurry = false;
				return [await store.takeMachineReconnect(id), asked];
			}
			case "give grace":
				await store.noteMachineGrace(id, at(second + grace), now);
				if (previous === null && grace > 0) box.graceUntil = at(second + grace);
				return [undefined, undefined];
			case "end grace":
				await store.clearMachineGrace(id);
				box.graceUntil = null;
				return [undefined, undefined];
			case "end this session's grace":
				await store.clearMachineGrace(id, connectionId);
				if (isCurrent) box.graceUntil = null;
				return [undefined, undefined];
			case "touch":
				await store.touchMachine(id, now);
				box.lastSeenAt = now;
				return [undefined, undefined];
			case "touch if idle": {
				const answer = await store.touchIdleMachine({
					id,
					connectionId,
					at: now,
					staleSyncBefore: now,
				});
				const idle = isCurrent && box.programs !== null;
				if (idle) {
					box.lastSeenAt = now;
					box.graceUntil = null;
				}
				return [answer, idle];
			}
			case "revoke": {
				const answer = await store.revokeMachine(id, ownerId, now);
				const revokes = !box.revoked && box.ownerId === ownerId;
				if (revokes) {
					box.revoked = true;
					box.connectionId = null;
					box.hurry = false;
				}
				return [answer, revokes];
			}
			default: {
				const exhaustive: never = kind;
				throw new Error(`Unhandled step: ${String(exhaustive)}`);
			}
		}
	}

	await fc.assert(
		fc.asyncProperty(
			fc.array(step, { minLength: 1, maxLength: 20, size: "max" }),
			async (steps) => {
				const [ana, bo] = [await insertOwner(store), await insertOwner(store)];
				const machines = await insertMachines([ana, ana, bo]);
				const sessions = [newId.machineConnection(), newId.machineConnection()];
				function visibleTo(owner: UserId) {
					return machines.filter(
						({ revoked, ownerId }) => !revoked && ownerId === owner,
					);
				}
				for (const [second, step] of steps.entries()) {
					const box = machines[step.machine];
					const session = sessions[step.session];
					assert.ok(box && session);
					const owner = step.owner === 0 ? ana : bo;
					const [answer, expected] = await take(
						step,
						box,
						session,
						owner,
						second,
					);
					assert.deepEqual(answer, expected, step.kind);
					for (const owner of [ana, bo]) {
						assert.deepEqual(
							await store.machineStatesOf(owner),
							visibleTo(owner).map(({ revoked, ...state }) => state),
						);
					}
				}
				for (const owner of [ana, bo]) {
					assert.deepEqual(
						(await store.machinesOf(owner)).map(({ id }) => id),
						visibleTo(owner).map(({ id }) => id),
					);
				}
				const seen = await store.machineLastSeen();
				assert.deepEqual(
					machines.map(({ id }) => seen.get(id) ?? null),
					machines.map(({ revoked, lastSeenAt }) =>
						revoked ? null : lastSeenAt,
					),
				);
			},
		),
		pbtOptions("runs.store.machine-sessions", {
			runs: 40,
			examples: [
				[twoMachinesDropAndReturn],
				[machineDropsAgain],
				[revokedMachineReturns],
			],
		}),
	);
});
