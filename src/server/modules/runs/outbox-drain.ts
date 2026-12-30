import { z } from "zod";
import { runnerOrder } from "../../../../packages/contract/src/events.ts";
import {
	MachineId,
	MemberId,
	MessageId,
	RunId,
} from "../../../../packages/contract/src/ids.ts";
import { Thinking } from "../../../../packages/contract/src/thinking.ts";
import { MessageSyncOverride } from "../../../../packages/contract/src/workspaces.ts";
import type { OutboxRecord } from "../../store.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import type { RunTransitions } from "./run-transitions.ts";

const claimMs = 10_000;
const itemsPerClaim = 32;

const RunQueuedPayload = z.object({
	run: z.object({
		id: RunId,
		agentId: MemberId,
		triggerMessageId: MessageId,
		thinking: Thinking.optional(),
		sync: MessageSyncOverride.optional(),
	}),
	queuedSeq: z.number().int().nonnegative().optional(),
	hostKind: z.enum(["server", "machine"]),
	machineId: MachineId.nullable(),
	machineName: z.string().nullable(),
	runner: z.enum(runnerOrder),
});

const RoomEventsPayload = z.object({
	fromSeq: z.number().int().positive(),
	toSeq: z.number().int().positive(),
});

/**
 * Delivers everything the outbox holds, in the order it was written. Rejects
 * only when the outbox cannot be read.
 */
export function createOutboxDrain(
	{ store, eventStream, log, stopping, now }: RunContext,
	transitions: RunTransitions,
): () => Promise<void> {
	async function announceEvents(item: OutboxRecord): Promise<boolean> {
		const payload = RoomEventsPayload.safeParse(item.payload);
		if (!payload.success) return false;
		await eventStream.notifyDeliverySeq(item.deliveryId, payload.data.toSeq);
		return true;
	}

	async function queueRun(item: OutboxRecord): Promise<boolean> {
		const payload = RunQueuedPayload.safeParse(item.payload);
		if (!payload.success) return false;
		const { run, queuedSeq, ...host } = payload.data;
		await store.insertDurableRun({
			id: run.id,
			deliveryId: item.deliveryId,
			agentId: run.agentId,
			triggerMessageId: run.triggerMessageId,
			thinking: run.thinking,
			queuedSeq: queuedSeq ?? item.eventSeq ?? undefined,
			...host,
			createdAt: item.createdAt,
		});
		const queued = await store.durableRun(run.id);
		if (queued?.status === "queued" && queued.hostKind === "machine") {
			await transitions.placeQueued(queued, now());
		}
		await store.completeOutbox(item.id, isoAt(now()));
		await eventStream.publishControl({
			kind: "run.wakeup",
			hostKind: host.hostKind,
			machineId: host.machineId,
		});
		return true;
	}

	async function deliver(item: OutboxRecord): Promise<void> {
		if (item.topic === "run.queued") {
			if (await queueRun(item)) return;
		} else if (await announceEvents(item)) {
			await store.completeOutbox(item.id, isoAt(now()));
			return;
		}
		// Nothing will ever read it, so it must not come back.
		log.error("coordinator.outbox_item_unreadable", {
			deliveryId: item.deliveryId,
			topic: item.topic,
		});
		await store.completeOutbox(item.id, isoAt(now()));
	}

	return async function drain() {
		while (!stopping.aborted) {
			const atMs = now();
			const items = await store.claimOutbox(
				eventStream.nodeId,
				isoAt(atMs),
				isoAt(atMs + claimMs),
				itemsPerClaim,
			);
			if (items.length === 0) break;
			for (const item of items) {
				if (stopping.aborted) break;
				try {
					await deliver(item);
				} catch (error) {
					// It comes back once its claim ends. The items after it must not
					// wait for that, and neither must whoever waits for this drain:
					// the item may belong to a delivery they know nothing of.
					log.error("coordinator.outbox_item_failed", {
						deliveryId: item.deliveryId,
						topic: item.topic,
						error,
					});
				}
			}
		}
	};
}
