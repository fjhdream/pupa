import type { EventBody } from "../../../../packages/contract/src/events.ts";
import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import type { RoomState, Run } from "../../../../packages/contract/src/room.ts";
import { runFailed } from "./run-end.ts";

export interface RecoveredRun {
	id: Run["id"];
	agentId: Run["agentId"];
	triggerMessageId: Run["triggerMessageId"];
	thinking?: Run["thinking"];
}

export interface RecoveryPlan {
	events: EventBody[];
	adopt: RecoveredRun[];
	grace: Array<{ machineId: MachineId; deadline: string }>;
}

// A restart has no live socket. Machine runs still inside the grace that
// started at the last heartbeat are kept. Anything else is finished here.
// A second call does not extend a deadline that was already stored.
export function planRecovery(
	state: RoomState,
	seenAt: (machineId: MachineId) => string | undefined,
	nowMs: number,
	graceMs: number,
): RecoveryPlan {
	const events: EventBody[] = [];
	const adopt: RecoveredRun[] = [];
	const grace: RecoveryPlan["grace"] = [];
	const noted = new Set<MachineId>();
	for (const run of state.runs.values()) {
		if (run.status.kind === "finished") continue;
		const member = state.members.find(
			(candidate) => candidate.id === run.agentId,
		);
		const host =
			member?.kind === "agent" && member.agent.host.kind === "machine"
				? member.agent.host
				: undefined;
		if (host === undefined) {
			events.push(runFailed(run, { reason: "server-restarted" }));
			continue;
		}
		const seen = seenAt(host.machineId);
		const deadlineMs =
			run.status.kind === "waiting"
				? Date.parse(run.status.deadline)
				: seen === undefined
					? undefined
					: Date.parse(seen) + graceMs;
		if (deadlineMs === undefined) {
			events.push(runFailed(run, { reason: "server-restarted" }));
			continue;
		}
		if (nowMs >= deadlineMs) {
			events.push(
				runFailed(
					run,
					run.status.kind === "queued"
						? { reason: "machine-offline", machineName: host.machineName }
						: { reason: "machine-disconnected", machineName: host.machineName },
				),
			);
			continue;
		}
		const deadline = new Date(deadlineMs).toISOString();
		if (run.status.kind !== "waiting") {
			events.push({
				kind: "run.waiting",
				runId: run.id,
				since: seen ?? new Date(nowMs).toISOString(),
				deadline,
			});
		}
		adopt.push({
			id: run.id,
			agentId: run.agentId,
			triggerMessageId: run.triggerMessageId,
			...(run.thinking === undefined ? {} : { thinking: run.thinking }),
		});
		if (!noted.has(host.machineId)) {
			noted.add(host.machineId);
			grace.push({ machineId: host.machineId, deadline });
		}
	}
	return { events, adopt, grace };
}
