import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventBody } from "@pupa/contract/events.ts";
import { newId } from "@pupa/contract/ids.ts";
import { emptyRoom, reduceRoom } from "@pupa/contract/room.ts";
import { asksByRun, noAsks, unpushedLabel } from "./owner-asks.ts";
import { groupSummary } from "./run-group.ts";

const deliveryId = newId.delivery();
const agentId = newId.member();
const ownerId = newId.member();
const triggerMessageId = newId.message();
const runId = newId.run();
const commandId = newId.ownerCommand();

const asked: readonly EventBody[] = [
	{ kind: "run.queued", run: { id: runId, agentId, triggerMessageId } },
	{ kind: "run.started", runId },
	{
		kind: "command.requested",
		runId,
		ownerId,
		command: {
			id: commandId,
			command: "git push\u200b",
			reason: "推送分支要连 GitHub。",
		},
	},
];
const parked: EventBody = { kind: "command.parked", commandId };
const finished: EventBody = {
	kind: "run.finished",
	runId,
	outcome: { kind: "succeeded", replyMessageId: newId.message() },
};

function decided(allowed: boolean): EventBody {
	return { kind: "command.decided", commandId, by: ownerId, allowed };
}

function roomAfter(events: readonly EventBody[]) {
	return [...asked, ...events]
		.map((body, index) => ({
			deliveryId,
			seq: index + 1,
			at: new Date(index * 1_000).toISOString(),
			...body,
		}))
		.reduce(reduceRoom, emptyRoom);
}

function asksAfter(events: readonly EventBody[], offline = false) {
	const { commands, runs } = roomAfter(events);
	return asksByRun(commands, runs, () => offline).get(runId) ?? noAsks;
}

test("a request takes the place of its run only while the run stands still", () => {
	assert.equal(asksAfter([]).holding, true);
	for (const events of [[parked], [parked, finished], [finished]]) {
		const asks = asksAfter(events);
		assert.equal(asks.holding, false);
		assert.deepEqual(
			asks.open.map(({ id }) => id),
			[commandId],
		);
	}
});

test("stopping the run takes its request away", () => {
	assert.deepEqual(
		asksAfter([
			{ kind: "run.finished", runId, outcome: { kind: "cancelled" } },
		]),
		noAsks,
	);
});

test("an answer closes the request and stays on the run, with hidden characters shown", () => {
	for (const allowed of [true, false]) {
		const asks = asksAfter([decided(allowed)], true);
		assert.deepEqual(asks.open, []);
		assert.deepEqual(asks.owed, []);
		assert.deepEqual(asks.answered, [
			{
				id: commandId,
				by: ownerId,
				allowed,
				auto: false,
				command: "git push\\u{200b}",
			},
		]);
	}
});

test("an answer the owner's auto-approve gave reads as automatic", () => {
	const auto: EventBody = {
		kind: "command.decided",
		commandId,
		by: ownerId,
		allowed: true,
		auto: true,
	};
	assert.partialDeepStrictEqual(asksAfter([auto], true).answered, [
		{ id: commandId, allowed: true, auto: true },
	]);
});

test("only a late yes on an offline computer still waits, until its run is there", () => {
	const late = [parked, finished, decided(true)];
	assert.deepEqual(asksAfter(late, true).owed, [commandId]);
	assert.deepEqual(asksAfter(late, false).owed, []);
	assert.deepEqual(
		asksAfter([parked, finished, decided(false)], true).owed,
		[],
	);
	const continued: EventBody = {
		kind: "run.queued",
		run: {
			id: newId.run(),
			agentId,
			triggerMessageId,
			continues: commandId,
		},
	};
	assert.deepEqual(asksAfter([...late, continued], true).owed, []);
});

test("a collapsed group still says that commits were not pushed", () => {
	const { runs } = roomAfter([
		{
			...finished,
			unpushed: [
				{ path: "pupa", branch: "feat/a", commits: 2 },
				{ path: "docs", branch: "main", commits: 1 },
			],
		},
	]);
	assert.match(groupSummary([...runs.values()], true), /3 个提交没推送$/);
	assert.doesNotMatch(
		groupSummary([...roomAfter([finished]).runs.values()], true),
		/没推送/,
	);
});

test("a count the computer stopped at reads as 1000 or more, alone and in a sum", () => {
	const capped = { path: "pupa", branch: "feat/a", commits: 1_000 };
	const small = { path: "docs", branch: "main", commits: 2 };
	assert.equal(unpushedLabel([capped]), "1000+ 个提交没推送");
	assert.equal(unpushedLabel([small, capped]), "1000+ 个提交没推送");
	assert.equal(
		unpushedLabel([
			{ ...small, commits: 600 },
			{ ...capped, commits: 600 },
		]),
		"1200 个提交没推送",
	);
});
