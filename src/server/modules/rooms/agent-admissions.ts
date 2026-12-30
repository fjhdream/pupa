import type { Member } from "../../../../packages/contract/src/events.ts";
import type {
	MachineId,
	MemberId,
} from "../../../../packages/contract/src/ids.ts";
import {
	type Admission,
	admissionOf,
	offlinePrograms,
} from "../../../../packages/contract/src/programs.ts";
import type { Version } from "../../../../packages/contract/src/version.ts";
import type { MachineStateRecord } from "../../store.ts";
import type { DurableRunCoordinator } from "../runs/index.ts";
import { machineStanding } from "./agent-readiness.ts";
import type { RoomsStore } from "./store.ts";

export interface AgentAdmissions {
	admissions: Map<MemberId, Admission>;
	contracts: Map<MachineId, Version | undefined>;
}

export async function admissionsAndContractsOf(
	{
		store,
		coordinator,
		wakesSandboxes,
	}: {
		store: Pick<RoomsStore, "machineState">;
		coordinator: Pick<DurableRunCoordinator, "graceWindowMs" | "machineView">;
		wakesSandboxes: boolean;
	},
	members: readonly Member[],
): Promise<AgentAdmissions> {
	const machineStates = new Map<
		MachineId,
		Promise<MachineStateRecord | undefined>
	>();
	const admissions = new Map<MemberId, Admission>();
	const contracts = new Map<MachineId, Version | undefined>();

	for (const member of members) {
		if (member.kind !== "agent" || member.agent.host.kind !== "machine") {
			continue;
		}
		const { machineId, machineName } = member.agent.host;
		const loading =
			machineStates.get(machineId) ?? store.machineState(machineId);
		machineStates.set(machineId, loading);
		const mState = await loading;
		const { runner } = member.agent;
		if (mState === undefined) {
			admissions.set(
				member.id,
				admissionOf(
					machineName,
					runner,
					"revoked",
					offlinePrograms()[runner],
					false,
				),
			);
			contracts.set(machineId, undefined);
			continue;
		}
		const nowMs = Date.now();
		const withinGrace =
			(mState.graceUntil !== null && nowMs < Date.parse(mState.graceUntil)) ||
			(mState.lastSeenAt !== null &&
				nowMs < Date.parse(mState.lastSeenAt) + coordinator.graceWindowMs);
		const { admission, contract } = machineStanding(
			{ machineName, runner },
			mState,
			coordinator.machineView(mState),
			{ withinGrace, wakesSandboxes },
		);
		admissions.set(member.id, admission);
		contracts.set(machineId, contract);
	}
	return { admissions, contracts };
}
