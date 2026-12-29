import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunFailure } from "@pupa/contract/events.ts";
import { newId } from "@pupa/contract/ids.ts";
import type { Run, TimelineItem } from "@pupa/contract/room.ts";
import { feedEntries } from "../runs/index.ts";
import { offersReconnect } from "./recoverable.ts";

const agentId = newId.member();
const messageId = newId.message();
const at = "2026-12-29T00:00:00.000Z";

function run(status: Run["status"]): Run {
	return {
		id: newId.run(),
		agentId,
		triggerMessageId: messageId,
		queuedAt: at,
		steps: [],
		nextBatch: 0,
		status,
	};
}

function failed(failure: RunFailure) {
	return run({
		kind: "finished",
		startedAt: null,
		finishedAt: at,
		outcome: { kind: "failed", failure },
	});
}

function entriesOf(runs: readonly Run[], recovery?: "timeout" | "revoked") {
	const items: TimelineItem[] = runs.map(({ id }, index) => ({
		kind: "run",
		runId: id,
		at,
		seq: index + 1,
	}));
	const first = runs[0];
	if (recovery !== undefined && first !== undefined) {
		items.push({
			kind: "recovery",
			seq: 10,
			at,
			cause: recovery,
			runIds: [first.id],
			machineId: newId.machine(),
			machineName: "测试机",
		});
	}
	return feedEntries(items, new Map(runs.map((item) => [item.id, item])));
}

const offline = { reason: "machine-offline", machineName: "测试机" } as const;

test("the page asks for its machines while a row can reconnect one", () => {
	assert.equal(offersReconnect(entriesOf([failed(offline)])), true);
	assert.equal(offersReconnect(entriesOf([failed(offline)], "timeout")), true);
});

test("the page stops asking once no row can reconnect a machine", () => {
	assert.equal(offersReconnect([]), false);
	assert.equal(
		offersReconnect(
			entriesOf([failed({ reason: "agent", detail: "没有结果。" })]),
		),
		false,
	);
	assert.equal(
		offersReconnect(
			entriesOf(
				[failed({ reason: "machine-revoked", machineName: "测试机" })],
				"revoked",
			),
		),
		false,
	);
	assert.equal(
		offersReconnect(
			entriesOf([failed(offline), run({ kind: "queued" })], "timeout"),
		),
		false,
	);
});
