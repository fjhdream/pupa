import {
	AgentConfig,
	type AgentHost,
	modelsFor,
} from "../../../../packages/contract/src/events.ts";
import {
	type MachineId,
	type MemberId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import {
	loosensAccess,
	runPermissions,
} from "../../../../packages/contract/src/permissions.ts";
import type { Admission } from "../../../../packages/contract/src/programs.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import { concreteThinking } from "../../../../packages/contract/src/thinking.ts";
import type { AddAgentRequest } from "../../../../packages/contract/src/web-api.ts";
import type {
	AgentWorkspace,
	MachineMount,
	SyncMode,
	WorkspaceBacking,
} from "../../../../packages/contract/src/workspaces.ts";
import type { MachineRecord } from "../../store.ts";
import type { Caller } from "./decisions.ts";
import {
	type Accepted,
	type Decision,
	type Rejected,
	reject,
} from "./rejections.ts";

function hostFor(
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

function agentJoined(
	{ handle, displayName }: AddAgentRequest,
	agent: AgentConfig,
): Accepted<MemberId> {
	const id = newId.member();
	return {
		ok: true,
		id,
		events: [
			{
				kind: "member.joined",
				member: { id, kind: "agent", handle, displayName, agent },
			},
		],
	};
}

function notOnServer(): Rejected {
	return reject({
		kind: "admin_only",
		action: "place Codex, Grok CLI, or Antigravity CLI on the server",
	});
}

export function addAgent(
	state: RoomState,
	by: Caller,
	request: AddAgentRequest,
	machineOf: (id: MachineId) => MachineRecord | undefined,
	programOf: (
		id: MachineId,
		runner: AddAgentRequest["runner"],
	) => Admission = () => ({ kind: "ready" }),
	mountsOf: (id: MachineId) => readonly MachineMount[] = () => [],
): Decision<MemberId> {
	const placed = hostFor(by, request, machineOf, programOf);
	if (!placed.ok) return placed;
	const backing: WorkspaceBacking = request.workspace?.backing ?? {
		kind: "remote-desk",
	};
	const syncMode: SyncMode = request.workspace?.syncMode ?? "auto";
	if (backing.kind !== "remote-desk") {
		if (placed.host.kind === "server") {
			return reject({ kind: "server_mount_forbidden" });
		}
		if (placed.host.sandbox === true) {
			return reject({ kind: "sandbox_mount_forbidden" });
		}
	}
	if (
		placed.host.kind === "machine" &&
		backing.kind === "host-mount" &&
		!mountsOf(placed.host.machineId).some(
			(mount) => mount.name === backing.mountName,
		)
	) {
		return reject({ kind: "mount_unavailable", mountName: backing.mountName });
	}
	if (state.members.some((member) => member.handle === request.handle)) {
		return reject({ kind: "handle_taken", handle: request.handle });
	}
	const workspace: AgentWorkspace = {
		id: newId.workspace(),
		backing,
		syncMode,
	};
	if (request.runner === "cursor") {
		const resolved = runPermissions({
			runner: "cursor",
			permissions: request.permissions,
		});
		const agent = AgentConfig.safeParse({
			runner: resolved.runner,
			model: request.model,
			host: placed.host,
			permissions: {
				sandbox: resolved.sandbox,
				force: resolved.force,
			},
			workspace,
		});
		if (!agent.success) {
			return notOnServer();
		}
		if (loosensAccess(resolved) && request.acceptsRisk !== true) {
			return reject({ kind: "risk_unconfirmed" });
		}
		return agentJoined(request, agent.data);
	}
	const thinking = concreteThinking(
		request.runner,
		request.model,
		"thinking" in request ? request.thinking : undefined,
	);
	if (thinking === undefined) return reject({ kind: "thinking_mismatch" });
	const built = (() => {
		switch (request.runner) {
			case "claude-code": {
				if (thinking.runner !== "claude-code") {
					return reject({ kind: "thinking_mismatch" });
				}
				const resolved = runPermissions({
					runner: "claude-code",
					permissions: request.permissions,
				});
				return {
					loosened: loosensAccess(resolved),
					agent: {
						runner: resolved.runner,
						model: request.model,
						host: placed.host,
						permissions: {
							permissionMode: resolved.permissionMode,
							permissionPrompts: resolved.permissionPrompts,
							allowRead: resolved.allowRead,
							allowDomains: resolved.allowDomains,
							allowEnv: resolved.allowEnv,
						},
						thinking,
						workspace,
					},
				};
			}
			case "codex": {
				if (thinking.runner !== "codex") {
					return reject({ kind: "thinking_mismatch" });
				}
				const resolved = runPermissions({
					runner: "codex",
					permissions: request.permissions,
				});
				return {
					loosened: loosensAccess(resolved),
					agent: {
						runner: resolved.runner,
						model: request.model,
						host: placed.host,
						permissions: {
							askForApproval: resolved.askForApproval,
							sandbox: resolved.sandbox,
						},
						thinking,
						workspace,
					},
				};
			}
			case "antigravity": {
				if (thinking.runner !== "antigravity") {
					return reject({ kind: "thinking_mismatch" });
				}
				const resolved = runPermissions({
					runner: "antigravity",
					permissions: request.permissions,
				});
				return {
					loosened: loosensAccess(resolved),
					agent: {
						runner: resolved.runner,
						model: request.model,
						host: placed.host,
						permissions: {
							mode: resolved.mode,
							dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
						},
						thinking,
						workspace,
					},
				};
			}
			default: {
				const _exhaustive: never = request;
				return _exhaustive;
			}
		}
	})();
	if ("ok" in built) return built;
	if (built.loosened && request.acceptsRisk !== true) {
		return reject({ kind: "risk_unconfirmed" });
	}
	const agent = AgentConfig.safeParse(built.agent);
	if (!agent.success) {
		return notOnServer();
	}
	return agentJoined(request, agent.data);
}
