import type { RunOutcome, TimelineEvent } from "./events.ts";
import type { OwnerCommandId, RunId } from "./ids.ts";
import {
	awaitsOwner,
	type OwnerCommandStatus,
	type RoomCommand,
	sameCommand,
} from "./owner-commands.ts";
import type { RoomState } from "./room-types.ts";

export type CommandEvent = Extract<
	TimelineEvent,
	{ kind: `command.${string}` }
>;

type Commands = RoomState["commands"];

export function isCommandEvent(event: TimelineEvent): event is CommandEvent {
	return event.kind.startsWith("command.");
}

function mapCommands(
	commands: Commands,
	change: (command: RoomCommand) => RoomCommand,
): Map<OwnerCommandId, RoomCommand> {
	return new Map(
		[...commands].map(([id, command]) => [id, change(command)] as const),
	);
}

function withCommand(
	commands: Commands,
	commandId: OwnerCommandId,
	change: (command: RoomCommand) => RoomCommand,
): Commands {
	return mapCommands(commands, (command) =>
		command.id === commandId ? change(command) : command,
	);
}

// A run that ends can no longer wait or use a yes. Its open requests stay
// answerable, except when a person stopped the run.
function statusAfterRun(
	command: RoomCommand,
	outcome: RunOutcome,
): OwnerCommandStatus {
	const { status, claim } = command;
	const stopped = outcome.kind === "cancelled";
	if (awaitsOwner(command)) return { kind: stopped ? "withdrawn" : "parked" };
	return status.kind === "decided" &&
		status.allowed &&
		!stopped &&
		claim === undefined
		? { ...status, late: true }
		: status;
}

export function commandsAfterRun(
	commands: Commands,
	runId: RunId,
	outcome: RunOutcome,
): Commands {
	return mapCommands(commands, (command) =>
		command.runId === runId
			? { ...command, status: statusAfterRun(command, outcome) }
			: command,
	);
}

function requestCommand(
	{ commands, runs }: RoomState,
	event: Extract<CommandEvent, { kind: "command.requested" }>,
): Commands {
	const run = runs.get(event.runId);
	if (run === undefined || commands.has(event.command.id)) {
		return commands;
	}
	// The same command asked for again takes the place of the open request
	// an earlier attempt left behind.
	return mapCommands(commands, (command) =>
		command.status.kind === "parked" &&
		command.agentId === run.agentId &&
		runs.get(command.runId)?.triggerMessageId === run.triggerMessageId &&
		sameCommand(command, event.command)
			? { ...command, status: { kind: "withdrawn" } }
			: command,
	).set(event.command.id, {
		...event.command,
		runId: run.id,
		agentId: run.agentId,
		ownerId: event.ownerId,
		requestedAt: event.at,
		status: { kind: "waiting" },
	});
}

export function reduceCommands(
	state: RoomState,
	event: CommandEvent,
): Commands {
	switch (event.kind) {
		case "command.requested":
			return requestCommand(state, event);
		case "command.parked":
			return withCommand(state.commands, event.commandId, (command) =>
				command.status.kind === "waiting"
					? { ...command, status: { kind: "parked" } }
					: command,
			);
		case "command.decided":
			return withCommand(state.commands, event.commandId, (command) =>
				awaitsOwner(command)
					? {
							...command,
							status: {
								kind: "decided",
								allowed: event.allowed,
								by: event.by,
								at: event.at,
								late: command.status.kind === "parked",
								...(event.auto === true ? { auto: true as const } : {}),
							},
						}
					: command,
			);
		case "command.claimed":
			return withCommand(state.commands, event.commandId, (command) =>
				command.claim === undefined
					? {
							...command,
							claim: { runId: event.runId, claimId: event.claimId },
						}
					: command,
			);
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
}
