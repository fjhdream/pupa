import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventBody } from "./events.ts";
import { TimelineEvent } from "./events.ts";
import { newId } from "./ids.ts";
import { visibleCommand } from "./owner-commands.ts";
import { emptyRoom, reduceRoom } from "./room.ts";

const deliveryId = newId.delivery();
const agentId = newId.member();
const by = newId.member();
const runId = newId.run();
const commandId = newId.ownerCommand();

function fold(bodies: readonly EventBody[]) {
	return bodies
		.map((body, index) =>
			TimelineEvent.parse({
				deliveryId,
				seq: index + 1,
				at: new Date(index * 1_000).toISOString(),
				...body,
			}),
		)
		.reduce(reduceRoom, emptyRoom);
}

const asked: readonly EventBody[] = [
	{
		kind: "run.queued",
		run: { id: runId, agentId, triggerMessageId: newId.message() },
	},
	{ kind: "run.started", runId },
	{
		kind: "command.requested",
		runId,
		ownerId: by,
		command: { id: commandId, command: "git push", reason: "Open the PR" },
	},
];
const decided: EventBody = {
	kind: "command.decided",
	commandId,
	by,
	allowed: true,
};
const failed: EventBody = {
	kind: "run.finished",
	runId,
	outcome: { kind: "failed", failure: { reason: "no-reply" } },
};

function statusAfter(...events: readonly EventBody[]) {
	return fold([...asked, ...events]).commands.get(commandId)?.status;
}

test("an answer while the run stands still is not a late one", () => {
	assert.deepEqual(statusAfter(), { kind: "waiting" });
	assert.partialDeepStrictEqual(statusAfter(decided), {
		allowed: true,
		late: false,
	});
});

test("a request outlives the hold and the run, and a later answer is late", () => {
	const parked: EventBody = { kind: "command.parked", commandId };
	assert.deepEqual(statusAfter(parked), { kind: "parked" });
	assert.deepEqual(statusAfter(failed), { kind: "parked" });
	assert.partialDeepStrictEqual(statusAfter(parked, decided), { late: true });
	assert.partialDeepStrictEqual(statusAfter(failed, decided), { late: true });
});

test("stopping the run closes its requests, and nobody can answer them", () => {
	const stopped: EventBody = {
		kind: "run.finished",
		runId,
		outcome: { kind: "cancelled" },
	};
	assert.deepEqual(statusAfter(stopped), { kind: "withdrawn" });
	assert.deepEqual(statusAfter(stopped, decided), { kind: "withdrawn" });
});

test("the first answer and the first claim stand", () => {
	const refused: EventBody = { ...decided, allowed: false };
	assert.partialDeepStrictEqual(statusAfter(refused, decided), {
		allowed: false,
	});
	const claims = [newId.ownerCommand(), newId.ownerCommand()].map(
		(claimId): EventBody => ({
			kind: "command.claimed",
			commandId,
			runId,
			claimId,
		}),
	);
	const claim = fold([...asked, decided, ...claims]).commands.get(commandId);
	assert.equal(
		claim?.claim?.claimId,
		claims[0]?.kind === "command.claimed" ? claims[0].claimId : undefined,
	);
});

test("a command shows the characters that hide or reorder text", () => {
	assert.equal(
		visibleCommand("git push\n\torigin 中文"),
		"git push\n\torigin 中文",
	);
	assert.equal(
		visibleCommand("echo \u202egnp\u200b\u001b[2K\u3164"),
		"echo \\u{202e}gnp\\u{200b}\\u{001b}[2K\\u{3164}",
	);
});
