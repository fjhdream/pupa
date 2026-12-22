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
	const continued = new Set([...runs.values()].map((run) => run.continues));
	for (const command of commands.values()) {
		const { id, runId, status } = command;
		const { holding, open, answered, owed } = asks.get(runId) ?? noAsks;
		if (awaitsOwner(command)) {
			asks.set(runId, {
				holding: holding || status.kind === "waiting",
				open: [...open, command],
				answered,
				owed,
			});
		} else if (status.kind === "decided") {
			const { by, allowed, late } = status;
			const waits =
				allowed &&
				late &&
				command.claim === undefined &&
				!continued.has(id) &&
				isOffline(command.agentId);
			const shown = visibleCommand(command.command);
			asks.set(runId, {
				holding,
				open,
				answered: [...answered, { id, by, allowed, command: shown }],
				owed: waits ? [...owed, id] : owed,
			});
		}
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
