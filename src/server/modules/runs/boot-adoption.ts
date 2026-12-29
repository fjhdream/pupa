import type { Rooms } from "../rooms/index.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import { hasRestarted, snapshotContext } from "./run-input.ts";

type Recovery = Rooms["recoveries"][number];

/** Puts the runs that the rooms remember back into the database. */
export async function adoptRecoveredRuns({
	store,
	rooms,
	now,
}: Pick<RunContext, "store" | "rooms" | "now">): Promise<void> {
	async function adopt({ room, run }: Recovery): Promise<void> {
		const state = room.state();
		const shown = state.runs.get(run.id);
		const member = state.members.find(({ id }) => id === run.agentId);
		if (
			shown === undefined ||
			member?.kind !== "agent" ||
			member.agent.host.kind !== "machine"
		) {
			return;
		}
		const updatedAt = isoAt(now());
		await store.insertDurableRun({
			id: run.id,
			deliveryId: room.delivery.id,
			agentId: run.agentId,
			triggerMessageId: run.triggerMessageId,
			hostKind: "machine",
			machineId: member.agent.host.machineId,
			machineName: member.agent.host.machineName,
			runner: member.agent.runner,
			thinking: run.thinking,
			nextBatch: shown.nextBatch,
			stepCount: shown.steps.length,
			fullRestarts: hasRestarted(state, run.id) ? 1 : 0,
			createdAt: shown.queuedAt,
		});
		const durable = await store.durableRun(run.id);
		if (durable === undefined || shown.status.kind !== "waiting") return;
		const { startedAt, since, deadline } = shown.status;
		await store.renewDurableRunLease({
			runId: run.id,
			epoch: durable.leaseEpoch,
			leaseHolder: "adopted",
			leaseExpiresAt: null,
			status: "waiting",
			reranPending: false,
			graceSince: since,
			graceDeadline: deadline,
			updatedAt,
		});
		if (startedAt === null) return;
		await store.updateDurableRunStart({
			runId: run.id,
			epoch: durable.leaseEpoch,
			startedAt,
			seenContext: snapshotContext(state),
			preserveGrace: true,
			updatedAt,
		});
	}

	for (const { machineId, deadline } of rooms.graces) {
		await store.noteMachineGrace(machineId, deadline, isoAt(now()));
	}
	for (const recovery of rooms.recoveries) {
		await adopt(recovery);
	}
	for (const run of await store.unfinishedDurableRuns()) {
		const room = await rooms.activate(run.deliveryId);
		if (
			room === undefined ||
			room.state().runs.get(run.id)?.status.kind === "finished"
		) {
			await store.settleDurableRun({
				runId: run.id,
				updatedAt: isoAt(now()),
			});
		}
	}
}
