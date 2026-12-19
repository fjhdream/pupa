import {
	type AgentHost,
	modelsFor,
} from "../../../../packages/contract/src/events.ts";
import {
	type MachineId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import type { Admission } from "../../../../packages/contract/src/programs.ts";
import type { AddAgentRequest } from "../../../../packages/contract/src/web-api.ts";
import type { MachineRecord } from "../../store.ts";
import type { Caller, Rejected, Rejection } from "./decisions.ts";

function reject(rejection: Rejection): Rejected {
	return { ok: false, rejection };
}

export function hostFor(
	by: Caller,
	request: AddAgentRequest,
	machineOf: (id: MachineId) => MachineRecord | undefined,
	programOf: (id: MachineId, runner: AddAgentRequest["runner"]) => Admission,
): { ok: true; host: AgentHost } | Rejected {
	const { host: placement, runner, model } = request;
	switch (placement.kind) {
		case "server":
			return by.mayRunServerAgents
				? { ok: true, host: { kind: "server" } }
				: reject({
						kind: "admin_only",
						action: "add an agent that runs on the server",
					});
		case "machine": {
			const machine = machineOf(placement.machineId);
			if (machine?.ownerId !== by.member.userId || machine.sandbox === true) {
				return reject({ kind: "machine_unavailable" });
			}
			const admission = programOf(machine.id, runner);
			if (admission.kind !== "ready") {
				return reject({ kind: "program_not_ready", hint: admission.hint });
			}
			if (!modelsFor(runner, admission.models).includes(model)) {
				if (!admission.models) return reject({ kind: "invalid_model" });
				const hint = "所选机器已不提供这个模型。请重新选择模型。";
				return reject({ kind: "program_not_ready", hint });
			}
			const { id: machineId, name: machineName } = machine;
			return { ok: true, host: { kind: "machine", machineId, machineName } };
		}
		case "sandbox":
			if (by.wakesSandboxes === false) {
				return reject({ kind: "sandboxes_unavailable" });
			}
			return by.mayRunSandboxAgents === true
				? {
						ok: true,
						host: {
							kind: "machine",
							machineId: newId.machine(),
							machineName: "云端沙箱",
							sandbox: true,
						},
					}
				: reject({
						kind: "admin_only",
						action: "add an agent that runs in a cloud sandbox",
					});
		default: {
			const _exhaustive: never = placement;
			return _exhaustive;
		}
	}
}
