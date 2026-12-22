import type { MemberId, OwnerCommandId, RunId } from "@pupa/contract/ids.ts";
import {
	awaitsOwner,
	type RoomCommand,
	visibleCommand,
} from "@pupa/contract/owner-commands.ts";
import type { Run } from "@pupa/contract/room.ts";
import type { UnpushedWork } from "@pupa/contract/workspaces.ts";
import { t } from "../../i18n.ts";

export interface AnsweredAsk {
	readonly id: OwnerCommandId;
	readonly by: MemberId;
	readonly allowed: boolean;
	readonly command: string;
}

export interface RunAsks {
	// The run stands still, so its request takes the place of its row.
	readonly holding: boolean;
	readonly open: readonly RoomCommand[];
	readonly answered: readonly AnsweredAsk[];
	// Allowed too late for this run, and its computer is not there to start the next.
	readonly owed: readonly OwnerCommandId[];
}

export const noAsks: RunAsks = {
	holding: false,
	open: [],
	answered: [],
	owed: [],
};

export function asksByRun(
	commands: ReadonlyMap<OwnerCommandId, RoomCommand>,
	runs: ReadonlyMap<RunId, Run>,
	isOffline: (agentId: MemberId) => boolean,
): ReadonlyMap<RunId, RunAsks> {
	const asks = new Map<RunId, RunAsks>();
	if (commands.size === 0) return asks;
	const continued = new Set([...runs.values()].map((run) => run.continues));
	for (const command of commands.values()) {
		const { status } = command;
		if (status.kind === "withdrawn") continue;
		const before = asks.get(command.runId) ?? noAsks;
		if (awaitsOwner(command)) {
			asks.set(command.runId, {
				...before,
				holding: before.holding || status.kind === "waiting",
				open: [...before.open, command],
			});
			continue;
		}
		if (status.kind !== "decided") continue;
		const owed =
			status.allowed &&
			status.late &&
			command.claim === undefined &&
			!continued.has(command.id) &&
			isOffline(command.agentId);
		asks.set(command.runId, {
			...before,
			answered: [
				...before.answered,
				{
					id: command.id,
					by: status.by,
					allowed: status.allowed,
					command: visibleCommand(command.command),
				},
			],
			owed: owed ? [...before.owed, command.id] : before.owed,
		});
	}
	return asks;
}

// The machine program stops counting here.
const unpushedCap = 1_000;

export function unpushedLabel(work: UnpushedWork | undefined): string | null {
	if (work === undefined || work.length === 0) return null;
	const total = work.reduce((sum, { commits }) => sum + commits, 0);
	const count = work.some(({ commits }) => commits >= unpushedCap)
		? `${unpushedCap}+`
		: total;
	return t(
		`${count} 个提交没推送`,
		`${count} ${count === 1 ? "commit" : "commits"} not pushed`,
	);
}
