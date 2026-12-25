import type { RunnerKind } from "../../../../packages/contract/src/events.ts";
import type { MemberId } from "../../../../packages/contract/src/ids.ts";
import {
	type Admission,
	admissionOf,
	blocksMention,
} from "../../../../packages/contract/src/programs.ts";
import {
	contractVersion,
	type Version,
	versionOf,
} from "../../../../packages/contract/src/version.ts";
import type {
	AgentReadinessList,
	MachinePrograms,
} from "../../../../packages/contract/src/web-api.ts";
import type { MachineStateRecord } from "../../store.ts";

export const sandboxUnavailableHint =
	"服务器暂时无法启动云端沙箱，请联系服务器管理员。";

export interface MachineStanding {
	admission: Admission;
	contract: Version | undefined;
}

export function machineStanding(
	{ machineName, runner }: { machineName: string; runner: RunnerKind },
	state: MachineStateRecord,
	view: { online: boolean; programs: MachinePrograms },
	{
		withinGrace,
		wakesSandboxes,
	}: { withinGrace: boolean; wakesSandboxes: boolean },
): MachineStanding {
	const status = view.programs[runner];
	if (view.online) {
		const unreported =
			state.sandbox === true && wakesSandboxes && status.state === "checking";
		return {
			admission: admissionOf(
				machineName,
				runner,
				unreported ? "preparing" : "online",
				status,
			),
			contract:
				state.contractVersion === null
					? undefined
					: versionOf(state.contractVersion),
		};
	}
	if (state.sandbox !== true) {
		return {
			admission: admissionOf(
				machineName,
				runner,
				"offline",
				status,
				withinGrace,
			),
			contract: undefined,
		};
	}
	if (!wakesSandboxes) {
		return {
			admission: {
				kind: "offline",
				machineName,
				runner,
				hint: sandboxUnavailableHint,
			},
			contract: undefined,
		};
	}
	const resting = state.lastSeenAt === null ? "preparing" : "asleep";
	return {
		admission: admissionOf(machineName, runner, resting, status),
		contract: versionOf(contractVersion.machine),
	};
}

export function readinessOf(
	admissions: ReadonlyMap<MemberId, Admission>,
): AgentReadinessList {
	const blocked: AgentReadinessList["blocked"] = [];
	const resting: NonNullable<AgentReadinessList["resting"]> = [];
	for (const [memberId, admission] of admissions) {
		if (blocksMention(admission)) {
			blocked.push({
				memberId,
				state: admission.kind,
				machineName: admission.machineName,
				runner: admission.runner,
				...(admission.problem === undefined
					? {}
					: { problem: admission.problem }),
				hint: admission.hint,
			});
		} else if (admission.kind === "ready" && admission.resting !== undefined) {
			resting.push({ memberId, state: admission.resting });
		}
	}
	return resting.length === 0 ? { blocked } : { blocked, resting };
}
