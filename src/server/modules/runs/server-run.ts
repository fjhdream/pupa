import type { SharedContext } from "../../../../packages/contract/src/context.ts";
import { roomChatAssets } from "../../../../packages/contract/src/delivery-plan.ts";
import { imagesOf } from "../../../../packages/contract/src/images.ts";
import { runPermissions } from "../../../../packages/contract/src/permissions.ts";
import type { RoomState, Run } from "../../../../packages/contract/src/room.ts";
import type { Delivery } from "../../../../packages/contract/src/web-api.ts";
import { workspaceSyncFailurePrefix } from "../../../../packages/contract/src/workspaces.ts";
import { allowedEnvOf, runAgreedChecks } from "../../../runtime/checks.ts";
import { hidingWorkspace, type Runners } from "../../../runtime/runner.ts";
import { runnerFailureOf } from "../../../runtime/runner-failure.ts";
import { removeStagedImages } from "../../../runtime/staged-images.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	executionWorkspace,
	parseSyncDirective,
} from "../../../runtime/workspace.ts";
import {
	type ObjectStore,
	prepareServerRunAttachments,
} from "../images/index.ts";
import { agreedChecks, type RunEnd } from "../rooms/index.ts";
import {
	classifyWorkspaceSyncError,
	ensureWorkspaceRecord,
	formatSyncError,
	publishOutboxAndPushServerWorkspace,
	pullServerWorkspace,
	serverWorkspaceRoot,
	WorkspaceSyncAbortedError,
	withServerWorkspaceLock,
} from "../workspaces/index.ts";
import type { Holds } from "./holds.ts";
import { buildRunPrompt } from "./prompt.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext } from "./run-context.ts";
import {
	type Participants,
	participantsIn,
	snapshotContext,
} from "./run-input.ts";
import type { RecordSteps } from "./run-steps.ts";
import {
	aborted,
	agentFailed,
	failedWith,
	missingParticipant,
	type RunTransitions,
} from "./run-transitions.ts";
import { renewServerLease, serverLeaseTtlMs } from "./server-lease.ts";
import { createStepWriter, type StepWriter } from "./step-writer.ts";

/** How long a stopped agent may take to exit before others use its files. */
const exitGraceMs = 2_000;

type WorkspaceRecord = Awaited<ReturnType<typeof ensureWorkspaceRecord>>;

interface Desk {
	workspace: WorkspaceRecord;
	executionWs: ExecutionWorkspace;
	/** What the message asks for, whatever the workspace does by itself. */
	sync: Run["sync"];
}

interface ReadyDesk extends Desk {
	pullBeforeRun: boolean;
	pushAfterRun: boolean;
}

interface Attempt {
	run: DurableRunRecord;
	signal: AbortSignal;
	/** Throws once the run is over or no longer belongs to this server. */
	assertActive(): Promise<void>;
	/** Files staged for the agent, to remove when the attempt ends. */
	stagedDir?: string;
}

interface Started {
	delivery: Delivery;
	state: RoomState;
	found: Participants | undefined;
	seen: SharedContext;
}

interface TurnEnd {
	end: RunEnd;
	/** True when the files went both ways, so an older sync error is over. */
	isSynced: boolean;
}

function whenAborted(signal: AbortSignal): Promise<undefined> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve(undefined);
		} else {
			signal.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		}
	});
}

async function waitAtMost(work: Promise<unknown>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeUp = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
		timer.unref();
	});
	await Promise.race([work, timeUp]);
	clearTimeout(timer);
}

/** Runs an agent on this server, from its claimed run to the run's end. */
export function createServerRuns(
	context: RunContext,
	{
		objectStore,
		runners,
		dataDir,
		workspacesInUse,
		transitions,
		recordSteps,
	}: {
		objectStore: ObjectStore;
		runners: Runners;
		dataDir: string;
		workspacesInUse: Holds<WorkspaceRecord["id"]>;
		transitions: RunTransitions;
		recordSteps: RecordSteps;
	},
): (run: DurableRunRecord, controller: AbortController) => Promise<void> {
	const { store, rooms, log, now } = context;

	async function deskOf(run: DurableRunRecord): Promise<Desk | undefined> {
		function find(state: RoomState) {
			const found = participantsIn(state, run);
			return found && { ...found, sync: state.runs.get(run.id)?.sync };
		}
		const found =
			(await rooms.withRoom(run.deliveryId, async (room) =>
				find(room.state()),
			)) ??
			// This server's copy of the room may be older than the run. A
			// transaction brings it up to date.
			(await rooms.withRoom(run.deliveryId, (room) =>
				room.transaction(async () => find(room.state())),
			));
		if (found === undefined) return undefined;
		const workspace = await ensureWorkspaceRecord({
			store,
			deliveryId: run.deliveryId,
			agent: found.agent,
			nowIso: isoAt(now()),
		});
		return {
			workspace,
			executionWs: executionWorkspace({
				id: workspace.id,
				rootPath: serverWorkspaceRoot(dataDir, workspace.id),
			}),
			sync: found.sync,
		};
	}

	async function prepareDesk(
		{ signal, assertActive }: Attempt,
		{ workspace: known, executionWs, sync }: Desk,
	): Promise<ReadyDesk> {
		const workspace = (await store.workspace(known.id)) ?? known;
		const isAuto = workspace.syncMode === "auto";
		const pullBeforeRun = sync?.pull ?? isAuto;
		const pushAfterRun = sync?.push ?? isAuto;
		if (pullBeforeRun) {
			await pullServerWorkspace({
				store,
				objectStore,
				workspace,
				executionWs,
				keepUnsent: pushAfterRun,
				signal,
				assertActive,
			});
		} else {
			ensureExecutionWorkspace(executionWs);
		}
		return { workspace, executionWs, sync, pullBeforeRun, pushAfterRun };
	}

	/** Marks the run as started, in the database and in its room. */
	async function start({ run, signal }: Attempt): Promise<Started | undefined> {
		return rooms.withRoom(run.deliveryId, (room) =>
			room.transaction(async () => {
				if (signal.aborted) return undefined;
				const startedAt = isoAt(now());
				const state = room.state();
				if (state.runs.get(run.id)?.status.kind === "finished") {
					await store.settleDurableRun({
						runId: run.id,
						epoch: run.leaseEpoch,
						updatedAt: startedAt,
					});
					return undefined;
				}
				const seen = snapshotContext(state);
				const isStarted = await store.updateDurableRunStart({
					runId: run.id,
					epoch: run.leaseEpoch,
					startedAt,
					seenContext: seen,
					updatedAt: startedAt,
				});
				if (!isStarted) return undefined;
				await renewServerLease(context, run).catch(() => undefined);
				await room.append([{ kind: "run.started", runId: run.id }]);
				return {
					delivery: room.delivery,
					state,
					found: participantsIn(state, run),
					seen,
				};
			}),
		);
	}

	async function publish(
		{ run, signal, assertActive }: Attempt,
		{ workspace, executionWs, pullBeforeRun, pushAfterRun }: ReadyDesk,
		reply: string,
	): Promise<boolean> {
		const { directive } = parseSyncDirective(reply);
		const doPublish = directive?.publishOutbox ?? pushAfterRun;
		const doPush = directive?.pushDesk ?? pushAfterRun;
		if (doPublish || doPush) {
			await publishOutboxAndPushServerWorkspace({
				store,
				objectStore,
				append: (events) =>
					rooms.withRoom(run.deliveryId, (room) => room.append(events)),
				inTransaction: (work) =>
					rooms.withRoom(run.deliveryId, (room) =>
						room.transaction(() => work((events) => room.append(events))),
					),
				signal,
				assertActive,
				workspace,
				executionWs,
				agentId: run.agentId,
				runId: run.id,
				publishOutbox: doPublish,
				pushDesk: doPush,
				forceCommit: directive?.pushDesk === true,
				nowIso: isoAt(now()),
			});
		}
		if (
			directive?.pullDesk === true ||
			directive?.pullArtifacts !== undefined
		) {
			await assertActive();
			await pullServerWorkspace({
				store,
				objectStore,
				workspace: (await store.workspace(workspace.id)) ?? workspace,
				executionWs,
				pullDesk: directive.pullDesk === true,
				pullArtifacts: directive.pullArtifacts ?? false,
				signal,
				assertActive,
			});
		}
		return pullBeforeRun && doPublish && doPush;
	}

	/** The agent answers, the agreed checks run, and the files are published. */
	async function takeTurn(
		attempt: Attempt,
		desk: ReadyDesk,
		{ delivery, state, seen }: Started,
		{ agent, trigger }: Participants,
		emit: StepWriter["emit"],
	): Promise<TurnEnd> {
		const { run, signal } = attempt;
		const { executionWs } = desk;
		let replied: Extract<RunEnd, { kind: "replied" }> | undefined;
		try {
			const permissions = runPermissions(agent.agent);
			const model =
				agent.agent.runner === "claude-code"
					? agent.agent.model
					: "claude-haiku-5-5";
			const attached = imagesOf(trigger);
			const staged = await prepareServerRunAttachments({
				store,
				objectStore,
				deliveryId: run.deliveryId,
				executionWs,
				model,
				trigger: attached,
				history: roomChatAssets(
					state,
					new Set(attached.map((item) => item.id)),
				),
				signal,
			});
			attempt.stagedDir = staged?.dir;
			const { reply } = await hidingWorkspace(runners["claude-code"])(
				{
					...buildRunPrompt({
						delivery,
						state: { ...state, context: seen },
						agent,
						trigger,
					}),
					workspace: executionWs,
					model,
					signal,
					permissions,
					...(run.thinking?.runner === agent.agent.runner
						? { thinking: run.thinking }
						: {}),
					...(staged === undefined ? {} : { images: staged.images }),
				},
				emit,
			);
			if (signal.aborted) return { end: aborted, isSynced: false };
			// The checks judge the workspace the agent left behind. Publishing
			// moves a deliverable out of the outbox, so a check that reads one has
			// to run before that. The agreements come from the room as it is now:
			// a person can take one back while the agent works, and then the
			// command does not run.
			const toRun = await rooms.withRoom(run.deliveryId, async (room) =>
				agreedChecks(room.state()).map(({ id, command }) => ({ id, command })),
			);
			const checks = await runAgreedChecks({
				checks: toRun ?? [],
				workspace: executionWs,
				allowEnv: allowedEnvOf(permissions),
				signal,
			});
			replied = {
				kind: "replied",
				reply,
				...(checks.length === 0 ? {} : { checks }),
			};
			const isSynced = await publish(attempt, desk, reply);
			return { end: replied, isSynced };
		} catch (error) {
			return { end: endOf(error, signal, replied), isSynced: false };
		}
	}

	function endOf(
		error: unknown,
		signal: AbortSignal,
		replied?: Extract<RunEnd, { kind: "replied" }>,
	): RunEnd {
		if (signal.aborted || error instanceof WorkspaceSyncAbortedError) {
			return aborted;
		}
		if (replied !== undefined) {
			return { ...replied, syncError: formatSyncError(error) };
		}
		const syncFailure = classifyWorkspaceSyncError(error);
		return syncFailure === undefined || syncFailure.superseded
			? failedWith(runnerFailureOf(error))
			: agentFailed(`${workspaceSyncFailurePrefix}${syncFailure.message}`);
	}

	async function runAtDesk(
		attempt: Attempt,
		desk: Desk | undefined,
		deskError: unknown,
	): Promise<void> {
		const { run, signal } = attempt;
		const epoch = run.leaseEpoch;
		let ready: ReadyDesk | undefined;
		let notReady = deskError;
		if (desk !== undefined) {
			try {
				ready = await prepareDesk(attempt, desk);
			} catch (error) {
				notReady = error;
			}
		}
		const started = signal.aborted ? undefined : await start(attempt);
		if (started === undefined || signal.aborted) {
			await transitions.settleIfCancelled(run.id);
			return;
		}
		log.info("run.started", { deliveryId: run.deliveryId, runId: run.id });
		if (notReady !== undefined) {
			await transitions.settle(run, endOf(notReady, signal), { epoch });
			return;
		}
		if (started.found === undefined || ready === undefined) {
			await transitions.settle(run, missingParticipant, { epoch });
			return;
		}

		const writer = createStepWriter(async (steps) => {
			await recordSteps(run, { epoch, steps });
			await renewServerLease(context, run).catch(() => undefined);
		}, signal);
		const turn = takeTurn(attempt, ready, started, started.found, writer.emit);
		const taken = await Promise.race([turn, whenAborted(signal)]);
		try {
			const writeError = await writer.close();
			const { end, isSynced }: TurnEnd =
				taken === undefined
					? { end: aborted, isSynced: false }
					: writeError !== undefined && !signal.aborted
						? { end: failedWith(runnerFailureOf(writeError)), isSynced: false }
						: taken;
			await transitions.settle(run, end, {
				epoch,
				clearWorkspaceSyncError: isSynced,
			});
		} finally {
			// The files stay locked while a stopped agent may still write to them.
			if (taken === undefined) await waitAtMost(turn, exitGraceMs);
		}
	}

	async function work(attempt: Attempt): Promise<void> {
		const { run, signal } = attempt;
		const latest = await store.durableRun(run.id);
		if (latest === undefined || latest.status === "finished") return;
		if (latest.cancelRequested) {
			await transitions.settle(run, aborted, { epoch: run.leaseEpoch });
			return;
		}
		let desk: Desk | undefined;
		let deskError: unknown;
		if (!signal.aborted) {
			try {
				desk = await deskOf(run);
			} catch (error) {
				deskError = error;
			}
		}
		if (desk === undefined) {
			await runAtDesk(attempt, undefined, deskError);
			return;
		}
		const release = workspacesInUse.hold(desk.workspace.id);
		try {
			await withServerWorkspaceLock(desk.executionWs.rootPath, () =>
				runAtDesk(attempt, desk, undefined),
			);
		} finally {
			release();
		}
	}

	return async function runOnServer(run, controller) {
		const { signal } = controller;
		const attempt: Attempt = {
			run,
			signal,
			assertActive: async () => {
				if (signal.aborted) throw new WorkspaceSyncAbortedError();
				const live = await store.durableRun(run.id);
				if (
					live === undefined ||
					live.status === "finished" ||
					live.cancelRequested ||
					live.leaseEpoch !== run.leaseEpoch
				) {
					controller.abort();
					throw new WorkspaceSyncAbortedError();
				}
			},
		};
		const renewing = setInterval(
			() => {
				renewServerLease(context, run).then(
					(renewed) => {
						if (renewed === undefined || renewed.cancelRequested) {
							controller.abort();
						}
					},
					// The next beat tries again. A lease that runs out ends the run.
					() => undefined,
				);
			},
			Math.max(200, Math.floor(serverLeaseTtlMs / 3)),
		);
		renewing.unref();
		try {
			await work(attempt);
		} finally {
			removeStagedImages(attempt.stagedDir);
			clearInterval(renewing);
		}
	};
}
