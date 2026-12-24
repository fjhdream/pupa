import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	ContextPatch,
	SharedContext,
} from "../../../../packages/contract/src/context.ts";
import { machineName, openGateway, running } from "../../gateway-testing.ts";

const start: ContextPatch[] = [
	{ op: "set-list", field: "constraints", value: ["A", "B"] },
	{ op: "set-list", field: "decisions", value: [] },
	{ op: "set", field: "focus", value: "Write the draft" },
];

interface Row {
	agent: ContextPatch;
	person?: ContextPatch;
	after: Pick<SharedContext, "constraints" | "decisions" | "focus">;
}

const replaces: ContextPatch = {
	op: "replace",
	field: "constraints",
	index: 0,
	value: "Z",
};
const advances: ContextPatch = { op: "advance-focus", focus: "Publish" };
const unchanged: Row["after"] = {
	constraints: ["A", "B"],
	decisions: [],
	focus: "Write the draft",
};
const rows: Row[] = [
	{ agent: replaces, after: { ...unchanged, constraints: ["Z", "B"] } },
	{
		agent: replaces,
		person: { op: "remove", field: "constraints", index: 0 },
		after: { ...unchanged, constraints: ["B"] },
	},
	{
		agent: replaces,
		person: { op: "set", field: "focus", value: "Review" },
		after: { ...unchanged, constraints: ["Z", "B"], focus: "Review" },
	},
	{
		agent: advances,
		after: {
			...unchanged,
			decisions: ["Write the draft"],
			focus: "Publish",
		},
	},
	{
		agent: advances,
		person: { op: "set", field: "focus", value: "Review" },
		after: { ...unchanged, focus: "Review" },
	},
	{
		agent: advances,
		person: { op: "set-list", field: "decisions", value: ["Use Postgres"] },
		after: { ...unchanged, decisions: ["Use Postgres"] },
	},
];

test("an agent changes the agreement only where nobody else did while it worked", async (t) => {
	let current: Row | undefined;
	let isTold = false;
	const gateway = await openGateway(t, {
		serverRunner: async ({ prompt }) => ({ reply: await work(prompt) }),
	});
	const { rooms, coordinator, deliveryId, queueRun, ending } = gateway;
	const { machineId, sessions } = await gateway.stage({
		...running,
		status: "finished",
	});

	async function edit(patches: ContextPatch[]) {
		await rooms.withRoom(deliveryId, async (room) => {
			const author = room.state().members.find(({ kind }) => kind === "human");
			assert.ok(author);
			await room.append([
				{ kind: "context.patched", authorId: author.id, patches },
			]);
		});
	}

	async function work(told: string) {
		assert.ok(current);
		isTold = told.includes(unchanged.focus);
		if (current.person !== undefined) await edit([current.person]);
		const patches = JSON.stringify({ patches: [current.agent] });
		return `Done.\n\n\`\`\`pupa-context\n${patches}\n\`\`\``;
	}

	async function runOnMachine() {
		const runId = await queueRun(machineId);
		const pulled = await coordinator.pullMachineJobs(machineId, machineName, {
			connectionId: sessions.first,
			freeSlots: 1,
			waitMs: 0,
		});
		const job = pulled?.jobs[0];
		assert.equal(job?.runId, runId);
		await coordinator.finishMachineRun(machineId, runId, {
			kind: "replied",
			reply: await work(job.prompt),
			epoch: job.epoch,
		});
		return runId;
	}

	for (const host of ["server", "machine"] as const) {
		for (const row of rows) {
			const { agent, person, after } = row;
			await edit(start);
			current = row;
			isTold = false;
			const runId =
				host === "server" ? await queueRun("server") : await runOnMachine();
			const story = await ending(runId);
			const context = await rooms.withRoom(
				deliveryId,
				async (room) => room.state().context,
			);
			const { constraints, decisions, focus } = context ?? {};
			assert.deepEqual(
				{
					host,
					agent,
					person,
					isTold,
					end: story.at(-1),
					constraints,
					decisions,
					focus,
				},
				{ host, agent, person, isTold: true, end: "succeeded", ...after },
			);
		}
	}
});
