import type { SharedContext } from "../../../../packages/contract/src/context.ts";
import type { AgentMember } from "../../../../packages/contract/src/events.ts";
import {
	type MachineConnectionId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import {
	imagesOf,
	machineAttachmentBlock,
} from "../../../../packages/contract/src/images.ts";
import {
	inlineJobArtifactsLimit,
	type MachineJob,
	type MachineJobWorkspace,
} from "../../../../packages/contract/src/machine-api.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import type { Version } from "../../../../packages/contract/src/version.ts";
import type { Delivery } from "../../../../packages/contract/src/web-api.ts";
import { machineJobAssetFields, type ObjectStore } from "../images/index.ts";
import { mayAskOwner } from "../rooms/index.ts";
import {
	ensureWorkspaceRecord,
	resolveJobArtifactsWithUrls,
} from "../workspaces/index.ts";
import { buildRunPrompt } from "./prompt.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import {
	hasRestarted,
	machineTaskOf,
	type Participants,
	participantsIn,
	snapshotContext,
} from "./run-input.ts";

/** What became of a claimed run when its job was put together. */
export type StartedJob =
	| { kind: "ready"; job: MachineJob }
	/** The room had already ended the run. */
	| { kind: "finished" }
	| { kind: "missing" }
	| { kind: "unsupported"; detail: string }
	/** The claim is no longer this connection's. */
	| { kind: "fenced" }
	/** The run already started over once, and does so only once. */
	| { kind: "restarted" };

interface JobSession {
	connectionId: MachineConnectionId;
	contract: Version;
	machineName: string;
}

export interface MachineJobs {
	/** Why this machine cannot take the files of the run's message. */
	attachmentBlock(
		run: DurableRunRecord,
		contract: Version,
		machineName: string,
	): Promise<string | undefined>;
	/** How long the job will be as text. Undefined when there is no job. */
	sizeOf(run: DurableRunRecord, contract: Version): Promise<number | undefined>;
	start(claimed: DurableRunRecord, session: JobSession): Promise<StartedJob>;
}

export function createMachineJobs(
	{ store, rooms, now }: RunContext,
	objectStore: ObjectStore,
): MachineJobs {
	async function workspaceFor(
		run: DurableRunRecord,
		state: RoomState,
		agent: AgentMember,
		isPreview: boolean,
	): Promise<MachineJobWorkspace> {
		const { deliveryId } = run;
		const workspace = isPreview
			? await store.workspaceByMember(deliveryId, agent.id)
			: await ensureWorkspaceRecord({
					store,
					deliveryId,
					agent,
					nowIso: isoAt(now()),
				});
		const configured = agent.agent.workspace;
		const syncMode = workspace?.syncMode ?? configured?.syncMode ?? "auto";
		const sync = state.runs.get(run.id)?.sync;
		const artifacts = await store.latestRoomArtifacts(deliveryId);
		return {
			id: workspace?.id ?? configured?.id ?? newId.workspace(),
			backing: workspace?.backing ??
				configured?.backing ?? { kind: "remote-desk" },
			syncMode,
			pullBeforeRun: sync?.pull ?? syncMode === "auto",
			pushAfterRun: sync?.push ?? syncMode === "auto",
			remoteRevision: workspace?.remoteRevision ?? 0,
			artifacts: await resolveJobArtifactsWithUrls(
				objectStore,
				artifacts.slice(0, inlineJobArtifactsLimit),
			),
		};
	}

	async function jobFor(
		run: DurableRunRecord,
		room: { delivery: Delivery; state: RoomState },
		{ agent, trigger }: Participants,
		contract: Version,
		{ isPreview, epoch }: { isPreview: boolean; epoch: number },
	): Promise<{ job: MachineJob; seen: SharedContext }> {
		const { delivery, state } = room;
		const seen =
			run.startedAt === null && run.seenContext !== undefined
				? run.seenContext
				: snapshotContext(state);
		const assets = await machineJobAssetFields({
			store,
			objectStore,
			deliveryId: run.deliveryId,
			state,
			attached: imagesOf(trigger),
			contract,
		});
		const prompt = buildRunPrompt({
			delivery,
			state: { ...state, context: seen },
			agent,
			trigger,
			run: state.runs.get(run.id),
			historyAssets: assets.historyImages ?? [],
		});
		const job: MachineJob = {
			runId: run.id,
			...prompt,
			workspace: await workspaceFor(run, state, agent, isPreview),
			agent: machineTaskOf(agent.agent, run.thinking),
			epoch,
			...(mayAskOwner(agent, contract) ? { ownerCommands: true } : {}),
			...assets,
		};
		return { job, seen };
	}

	function blockFor(
		{ agent, trigger }: Participants,
		contract: Version,
		machineName: string,
	): string | undefined {
		return machineAttachmentBlock(
			contract,
			agent.agent.runner,
			imagesOf(trigger),
			machineName,
		);
	}

	/** Stores the job with the claimed run and tells the room, together. */
	async function buildMachineJobForRun(
		run: DurableRunRecord,
		{ connectionId, contract, machineName }: JobSession,
	): Promise<StartedJob> {
		const isRerun = run.startedAt !== null;
		const started = await rooms.withRoom(run.deliveryId, (room) =>
			room.transaction(async (): Promise<StartedJob> => {
				const state = room.state();
				const shown = state.runs.get(run.id)?.status.kind;
				if (shown === "finished") {
					await store.settleDurableRun({
						runId: run.id,
						epoch: run.leaseEpoch,
						updatedAt: isoAt(now()),
					});
					return { kind: "finished" };
				}
				const found = participantsIn(state, run);
				if (found === undefined) return { kind: "missing" };
				const detail = blockFor(found, contract, machineName);
				if (detail !== undefined) return { kind: "unsupported", detail };
				const { job, seen } = await jobFor(
					run,
					{ delivery: room.delivery, state },
					found,
					contract,
					{ isPreview: false, epoch: run.leaseEpoch },
				);
				const startedAt = isoAt(now());
				const isStarted = await store.updateDurableRunStart({
					runId: run.id,
					epoch: run.leaseEpoch,
					connectionId,
					startedAt,
					seenContext: seen,
					overwriteSeenContext: isRerun,
					preserveGrace: isRerun,
					job,
					updatedAt: startedAt,
				});
				if (!isStarted) return { kind: "fenced" };
				if (isRerun) {
					return run.fullRestarts > 0 || hasRestarted(state, run.id)
						? { kind: "restarted" }
						: { kind: "ready", job };
				}
				if (shown !== "waiting") {
					await room.append([{ kind: "run.started", runId: run.id }]);
					return { kind: "ready", job };
				}
				const waitedMs =
					run.graceSince === null ? 0 : now() - Date.parse(run.graceSince);
				await room.append([
					{ kind: "run.recovering", runId: run.id },
					{
						kind: "run.resumed",
						runId: run.id,
						interruptedMs: Math.max(0, waitedMs),
						reran: false,
					},
				]);
				return { kind: "ready", job };
			}),
		);
		return started ?? { kind: "missing" };
	}

	return {
		attachmentBlock: (run, contract, machineName) =>
			rooms.withRoom(run.deliveryId, async (room) => {
				const found = participantsIn(room.state(), run);
				return found === undefined
					? undefined
					: blockFor(found, contract, machineName);
			}),
		sizeOf: (run, contract) =>
			rooms.withRoom(run.deliveryId, async (room) => {
				const state = room.state();
				const found = participantsIn(state, run);
				if (
					found === undefined ||
					state.runs.get(run.id)?.status.kind === "finished"
				) {
					return undefined;
				}
				const { job } = await jobFor(
					run,
					{ delivery: room.delivery, state },
					found,
					contract,
					{ isPreview: true, epoch: run.leaseEpoch + 1 },
				);
				return JSON.stringify(job).length;
			}),
		start: buildMachineJobForRun,
	};
}
