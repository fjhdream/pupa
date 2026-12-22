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
const retryId = newId.run();
const triggerMessageId = newId.message();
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
		run: { id: runId, agentId, triggerMessageId },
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

const stopped: EventBody = {
	kind: "run.finished",
	runId,
	outcome: { kind: "cancelled" },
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

test("a yes the run did not use before it ended is a late one", () => {
	const used: EventBody = {
		kind: "command.claimed",
		commandId,
		runId,
		claimId: commandId,
	};
	assert.partialDeepStrictEqual(statusAfter(decided, failed), { late: true });
	assert.partialDeepStrictEqual(statusAfter(decided, used, failed), {
		late: false,
	});
	assert.partialDeepStrictEqual(statusAfter(decided, stopped), { late: false });
});

test("asking for the same command again replaces the open request of the earlier attempt", () => {
	const again = newId.ownerCommand();
	function askedAgain(command: string, message = triggerMessageId) {
		const { commands } = fold([
			...asked,
			failed,
			{
				kind: "run.queued",
				run: { id: retryId, agentId, triggerMessageId: message },
			},
			{
				kind: "command.requested",
				runId: retryId,
				ownerId: by,
				command: { id: again, command, reason: "Open the PR" },
			},
		]);
		assert.equal(commands.get(again)?.status.kind, "waiting");
		return commands.get(commandId)?.status.kind;
	}
	assert.equal(askedAgain("git push"), "withdrawn");
	assert.equal(askedAgain("git push --tags"), "parked");
	assert.equal(askedAgain("git push", newId.message()), "parked");
});

test("stopping the run closes its requests, and nobody can answer them", () => {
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
	assert.equal(
		visibleCommand("rm\u00a0a\u2800b\u034f\ufe0f\u{e0100}"),
		"rm\\u{00a0}a\\u{2800}b\\u{034f}\\u{fe0f}\\u{e0100}",
	);
});
