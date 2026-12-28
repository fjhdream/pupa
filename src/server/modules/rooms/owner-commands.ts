import type {
	AgentMember,
	EventBody,
	HumanMember,
} from "../../../../packages/contract/src/events.ts";
import type {
	MemberId,
	OwnerCommandId,
	RunId,
	UserId,
} from "../../../../packages/contract/src/ids.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import type { MachineCommandAnswer } from "../../../../packages/contract/src/machine-api.ts";
import {
	awaitsOwner,
	type OwnerCommand,
	ownerCommandLimits,
	type RoomCommand,
	sameCommand,
} from "../../../../packages/contract/src/owner-commands.ts";
import type { RoomState, Run } from "../../../../packages/contract/src/room.ts";
import {
	compareVersions,
	type Version,
	version,
} from "../../../../packages/contract/src/version.ts";
import { ownerToolName, ownerToolServer } from "../../../runtime/owner-tool.ts";

const askingSince = version("2.6.0");

// A cloud sandbox has no owner sitting at it, and an older machine program
// has no tool to ask with.
export function mayAskOwner(agent: AgentMember, contract: Version): boolean {
	const { host } = agent.agent;
	return (
		host.kind === "machine" &&
		!("sandbox" in host) &&
		compareVersions(contract, askingSince) >= 0
	);
}

// The late yes this run was started for, until a run has used it.
export function unusedYes(
	state: RoomState,
	run: Pick<Run, "continues"> | undefined,
): RoomCommand | undefined {
	const command =
		run?.continues === undefined
			? undefined
			: state.commands.get(run.continues);
	return command?.claim === undefined ? command : undefined;
}

function owesRun({ status, claim }: RoomCommand): boolean {
	return (
		status.kind === "decided" &&
		status.allowed &&
		status.late &&
		claim === undefined
	);
}

// What a retry of this run may use: the yes it was started for, or one it asked
// for and did not live to use.
export function yesForRetry(
	state: RoomState,
	run: Run,
): RoomCommand | undefined {
	return (
		unusedYes(state, run) ??
		[...state.commands.values()].find(
			(command) => command.runId === run.id && owesRun(command),
		)
	);
}

export interface AskDecision {
	readonly answer: MachineCommandAnswer["answer"];
	readonly events: EventBody[];
}

function answerKnown(
	known: RoomCommand,
	held: boolean,
): MachineCommandAnswer["answer"] {
	const { status } = known;
	switch (status.kind) {
		case "waiting":
			return held ? "waiting" : "parked";
		case "parked":
			return "parked";
		case "withdrawn":
			return "refused";
		case "decided":
			if (!status.allowed) return "refused";
			// A late yes belongs to the run it starts. Allowing the first request
			// as well would run the command twice.
			return status.late ? "parked" : "allowed";
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
}

function claimed(
	command: RoomCommand,
	runId: RunId,
	claimId: OwnerCommandId,
): EventBody {
	return { kind: "command.claimed", commandId: command.id, runId, claimId };
}

// The owner turned on auto-approve for this computer, so the server says yes
// for them and the run uses it at once. The room still shows who allowed what.
function allowedForOwner(
	commandId: OwnerCommandId,
	runId: RunId,
	ownerId: MemberId,
): EventBody[] {
	return [
		{
			kind: "command.decided",
			commandId,
			by: ownerId,
			allowed: true,
			auto: true,
		},
		{ kind: "command.claimed", commandId, runId, claimId: commandId },
	];
}

export function askOwner(
	state: RoomState,
	runId: RunId,
	command: OwnerCommand,
	ownerId: MemberId | undefined,
	{
		nowMs,
		holdMs,
		autoApprove = false,
	}: { nowMs: number; holdMs: number; autoApprove?: boolean },
): AskDecision {
	const refused: AskDecision = { answer: "refused", events: [] };
	const known = state.commands.get(command.id);
	if (known !== undefined) {
		// The owner's answer is for the text the room showed under this id.
		if (known.runId !== runId || !sameCommand(known, command)) return refused;
		// Turned on while the run stood still for this request.
		if (
			autoApprove &&
			ownerId !== undefined &&
			known.ownerId === ownerId &&
			known.status.kind === "waiting"
		) {
			return {
				answer: "allowed",
				events: allowedForOwner(known.id, runId, ownerId),
			};
		}
		const held = nowMs - Date.parse(known.requestedAt) < holdMs;
		const answer = answerKnown(known, held);
		if (known.status.kind === "waiting" && answer === "parked") {
			return {
				answer,
				events: [{ kind: "command.parked", commandId: known.id }],
			};
		}
		return {
			answer,
			events:
				answer === "allowed" && known.claim === undefined
					? [claimed(known, runId, known.id)]
					: [],
		};
	}
	const run = state.runs.get(runId);
	const yes =
		run?.continues === undefined
			? undefined
			: state.commands.get(run.continues);
	if (yes !== undefined && sameCommand(yes, command)) {
		if (yes.claim === undefined) {
			return {
				answer: "allowed",
				events: [claimed(yes, runId, command.id)],
			};
		}
		if (yes.claim.runId === runId && yes.claim.claimId === command.id) {
			return { answer: "allowed", events: [] };
		}
	}
	const asked = [...state.commands.values()].filter(
		(other) => other.runId === runId,
	);
	if (ownerId === undefined || asked.length >= ownerCommandLimits.perRun) {
		return refused;
	}
	const requested: EventBody = {
		kind: "command.requested",
		runId,
		ownerId,
		command,
	};
	if (autoApprove) {
		return {
			answer: "allowed",
			events: [requested, ...allowedForOwner(command.id, runId, ownerId)],
		};
	}
	// The owner already let one hold pass, so this run does not wait again.
	return asked.some((other) => other.status.kind === "parked")
		? {
				answer: "parked",
				events: [requested, { kind: "command.parked", commandId: command.id }],
			}
		: { answer: "waiting", events: [requested] };
}

export type CommandDecision =
	| { ok: true; events: EventBody[] }
	| { ok: false; reason: "forbidden" | "not_found" | "closed" | "revoked" };

// `machineOwner` is who owns the computer now, or undefined once its
// credential was revoked.
export function decideCommand(
	state: RoomState,
	actor: HumanMember,
	commandId: OwnerCommandId,
	allowed: boolean,
	machineOwner: UserId | undefined,
): CommandDecision {
	const command = state.commands.get(commandId);
	if (command === undefined) return { ok: false, reason: "not_found" };
	const owns =
		machineOwner === undefined
			? command.ownerId === actor.id
			: machineOwner === actor.userId;
	if (!owns) return { ok: false, reason: "forbidden" };
	if (command.status.kind === "decided" && command.status.allowed === allowed) {
		return { ok: true, events: [] };
	}
	if (!awaitsOwner(command)) return { ok: false, reason: "closed" };
	if (allowed && machineOwner === undefined) {
		return { ok: false, reason: "revoked" };
	}
	return {
		ok: true,
		events: [{ kind: "command.decided", commandId, by: actor.id, allowed }],
	};
}

// The one run a late yes starts. It works the way the asking run worked.
export function continuingRun(
	state: RoomState,
	commandId: OwnerCommandId,
): EventBody[] {
	const command = state.commands.get(commandId);
	const asked =
		command === undefined ? undefined : state.runs.get(command.runId);
	if (
		command === undefined ||
		asked === undefined ||
		!owesRun(command) ||
		[...state.runs.values()].some((run) => run.continues === commandId)
	) {
		return [];
	}
	return [
		{
			kind: "run.queued",
			run: {
				id: newId.run(),
				agentId: asked.agentId,
				triggerMessageId: asked.triggerMessageId,
				continues: commandId,
				...(asked.hop === undefined ? {} : { hop: asked.hop }),
				...(asked.sync === undefined ? {} : { sync: asked.sync }),
				...(asked.thinking === undefined ? {} : { thinking: asked.thinking }),
			},
		},
	];
}

// Whether the run that asked can still use the yes itself.
export function isWithItsRun(
	state: RoomState,
	commandId: OwnerCommandId,
): boolean {
	const command = state.commands.get(commandId);
	return (
		command?.status.kind === "decided" &&
		!command.status.late &&
		command.claim === undefined &&
		state.runs.get(command.runId)?.status.kind !== "finished"
	);
}

// What a continuing run reads after its request.
export function continuingGuidance(
	state: RoomState,
	run: Pick<Run, "continues"> | undefined,
): string[] {
	const yes = unusedYes(state, run);
	if (yes?.status.kind !== "decided") return [];
	const { by } = yes.status;
	const owner = state.members.find((member) => member.id === by);
	return [
		[
			`You asked for a command in an earlier run on this request, and that run ended without an answer. Since then ${owner?.displayName ?? "The owner"} (@${owner?.handle ?? "unknown"}), who owns this computer, has allowed it. The command is allowed once, and only exactly as written here:`,
			JSON.stringify({
				command: yes.command,
				reason: yes.reason,
				...(yes.cwd === undefined ? {} : { cwd: yes.cwd }),
			}),
			`First call the ${ownerToolName} tool of the ${ownerToolServer} server with exactly these arguments. Changed text counts as a new request that has to be answered again. Then finish the original request.`,
		].join("\n"),
	];
}
