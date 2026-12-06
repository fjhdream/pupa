import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunStep } from "../../../../packages/contract/src/events.ts";
import {
	addAgent,
	createDelivery,
	finishedRuns,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
} from "../../testing.ts";

test("a run stores its first 2000 steps on the server, then one note, and still replies", async (t) => {
	const steps = Array.from(
		{ length: 2005 },
		(_, index): RunStep => ({ kind: "note", text: `Step ${index}` }),
	);
	let emitted = () => {};
	const allEmitted = new Promise<void>((resolve) => {
		emitted = resolve;
	});
	const pupa = await startPupa({
		runner: async (_request, emit) => {
			for (const step of steps) emit(step);
			emitted();
			return { reply: "Done after many steps." };
		},
	});
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	await addAgent(ana.client, delivery.id, "claude");

	await say(ana.client, delivery.id, "@claude take many steps");
	await allEmitted;
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	const shown = events.flatMap((event) =>
		event.kind === "run.progress" ? [event.step] : [],
	);
	assert.equal(shown.length, 2001);
	assert.deepEqual(shown.slice(0, 2000), steps.slice(0, 2000));
	assert.match(
		shown[2000]?.kind === "note" ? shown[2000].text : "",
		/not shown/,
	);
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
});
