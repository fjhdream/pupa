import type { SharedContext } from "../../../../packages/contract/src/context.ts";
import type {
	AgentMember,
	Message,
} from "../../../../packages/contract/src/events.ts";
import type { MachineJob } from "../../../../packages/contract/src/machine-api.ts";
import { runPermissions } from "../../../../packages/contract/src/permissions.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import type { Thinking } from "../../../../packages/contract/src/thinking.ts";
import type { DurableRunRecord } from "./rows.ts";

export interface Participants {
	agent: AgentMember;
	trigger: Message;
}

/** Who runs and what they answer. Undefined when the room lacks either. */
export function participantsIn(
	state: RoomState,
	run: Pick<DurableRunRecord, "agentId" | "triggerMessageId">,
): Participants | undefined {
	const agent = state.members.find((member) => member.id === run.agentId);
	const trigger = state.items.find(
		(item) =>
			item.kind === "message" && item.message.id === run.triggerMessageId,
	);
	return agent?.kind === "agent" && trigger?.kind === "message"
		? { agent, trigger: trigger.message }
		: undefined;
}

/** The context as a run sees it, whatever the room changes later. */
export function snapshotContext(state: RoomState): SharedContext {
	return {
		...state.context,
		constraints: [...state.context.constraints],
		decisions: [...state.context.decisions],
		openQuestions: [...state.context.openQuestions],
	};
}

/** True once a run was started again from the beginning. */
export function hasRestarted(state: RoomState, runId: DurableRunRecord["id"]) {
	return (state.runs.get(runId)?.restartSteps?.length ?? 0) > 0;
}

/** What a machine needs to know to start the agent's program. */
export function machineTaskOf(
	config: AgentMember["agent"],
	thinking: Thinking | undefined,
): MachineJob["agent"] {
	switch (config.runner) {
		case "claude-code": {
			const permissions = runPermissions(config);
			return {
				runner: config.runner,
				model: config.model,
				permissions: {
					permissionMode: permissions.permissionMode,
					permissionPrompts: permissions.permissionPrompts,
					allowRead: permissions.allowRead,
					allowDomains: permissions.allowDomains,
					allowEnv: permissions.allowEnv,
				},
				...(thinking?.runner === "claude-code" ? { thinking } : {}),
			};
		}
		case "codex": {
			const permissions = runPermissions(config);
			return {
				runner: config.runner,
				model: config.model,
				permissions: {
					askForApproval: permissions.askForApproval,
					sandbox: permissions.sandbox,
				},
				...(thinking?.runner === "codex" ? { thinking } : {}),
			};
		}
		case "cursor": {
			const permissions = runPermissions(config);
			return {
				runner: config.runner,
				model: config.model,
				permissions: {
					sandbox: permissions.sandbox,
					force: permissions.force,
				},
			};
		}
		case "antigravity": {
			const permissions = runPermissions(config);
			return {
				runner: config.runner,
				model: config.model,
				permissions: {
					mode: permissions.mode,
					dangerouslySkipPermissions: permissions.dangerouslySkipPermissions,
				},
				...(thinking?.runner === "antigravity" ? { thinking } : {}),
			};
		}
		default: {
			const _exhaustive: never = config;
			return _exhaustive;
		}
	}
}
