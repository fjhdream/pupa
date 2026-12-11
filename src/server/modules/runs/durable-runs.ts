import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { SharedContext } from "../../../../packages/contract/src/context.ts";
import {
	type AgentMember,
	type EventBody,
	type Message,
	type RunFailure,
	type RunnerKind,
	type RunStep,
	runnerOrder,
} from "../../../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	type ImageId,
	type MachineConnectionId,
	MachineId,
	MemberId,
	MessageId,
	newId,
	RunId,
	type WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import {
	imageSentences,
	imagesOf,
	imagesSince,
} from "../../../../packages/contract/src/images.ts";
import {
	inlineJobArtifactsLimit,
	type MachineEvent,
	type MachineHeartbeatRequest,
	type MachineHeartbeatResponse,
	type MachineJob,
	type MachineJobWorkspace,
	type MachineProgramsReport,
	type MachinePullRequest,
	type MachinePullResponse,
	type MachineResultRequest,
	type MachineStepsRequest,
	type MachineSyncTask,
} from "../../../../packages/contract/src/machine-api.ts";
import { runPermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	type Admission,
	admissionOf,
	checkingPrograms,
	offlinePrograms,
	programsFromReport,
} from "../../../../packages/contract/src/programs.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import { Thinking } from "../../../../packages/contract/src/thinking.ts";
import {
	compareVersions,
	unversioned,
	type Version,
	version,
	versionOf,
} from "../../../../packages/contract/src/version.ts";
import type { MachinePrograms } from "../../../../packages/contract/src/web-api.ts";
import { MessageSyncOverride } from "../../../../packages/contract/src/workspaces.ts";
import type { Logger } from "../../../runtime/log.ts";
import { hidingWorkspace, type Runners } from "../../../runtime/runner.ts";
import {
	RunnerFailedError,
	runnerFailureOf,
} from "../../../runtime/runner-failure.ts";
import {
	removeStagedImages,
	stageImageFiles,
} from "../../../runtime/staged-images.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	executionWorkspace,
	parseSyncDirective,
} from "../../../runtime/workspace.ts";
import type { ControlSignal, EventStream } from "../../event-stream.ts";
import type { MachineStateRecord, WorkspaceSyncRecord } from "../../store.ts";
import type { ObjectStore } from "../images/index.ts";
import type { Rooms } from "../rooms/index.ts";
import { finishRun, type RunEnd } from "../rooms/index.ts";
import {
	artifactRowToJobInput,
	ensureWorkspaceRecord,
	publishOutboxAndPushServerWorkspace,
	pullServerWorkspace,
	serverWorkspaceRoot,
	WorkspaceSyncAbortedError,
	withServerWorkspaceLock,
} from "../workspaces/index.ts";
import { disconnectGraceMs, type MachineConnection } from "./machines.ts";
import { buildRunPrompt } from "./prompt.ts";
import type { DurableRunExpiryGuard, DurableRunRecord } from "./rows.ts";
import type { RunsStore } from "./store.ts";

const maxStepsPerRun = 2000;

const stepsCut: RunStep = {
	kind: "note",
	text: `This run took more than ${maxStepsPerRun} steps. Further steps are not shown.`,
};

const imagesAt = version(imagesSince);

const OutboxRunQueuedPayload = z.object({
	run: z.object({
		id: RunId,
		agentId: MemberId,
		triggerMessageId: MessageId,
		thinking: Thinking.optional(),
		sync: MessageSyncOverride.optional(),
	}),
	queuedSeq: z.number().int().nonnegative().optional(),
	hostKind: z.enum(["server", "machine"]),
	machineId: MachineId.nullable(),
	machineName: z.string().nullable(),
	runner: z.enum(runnerOrder),
});

const OutboxRoomEventsPayload = z.object({
	fromSeq: z.number().int().positive(),
	toSeq: z.number().int().positive(),
});

const whenAborted = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

const taskOf = (
	config: AgentMember["agent"],
	thinking: Thinking | undefined,
): MachineJob["agent"] => {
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
};

const participantsIn = (
	state: RoomState,
	agentId: MemberId,
	triggerMessageId: MessageId,
): { agent: AgentMember; trigger: Message } | undefined => {
	const agent = state.members.find((member) => member.id === agentId);
	const trigger = state.items.find(
		(item) => item.kind === "message" && item.message.id === triggerMessageId,
	);
	return agent?.kind === "agent" && trigger?.kind === "message"
		? { agent, trigger: trigger.message }
		: undefined;
};

const snapshotContext = (state: RoomState): SharedContext => ({
	...state.context,
	constraints: [...state.context.constraints],
	decisions: [...state.context.decisions],
	openQuestions: [...state.context.openQuestions],
});

export type CoordinatorRole = "all" | "control" | "worker";

export type DurableRunCoordinator = {
	readonly machineLeaseTtlMs: number;
	readonly graceWindowMs: number;
	ready(): Promise<void>;
	kickOutbox(): void;
	drainOutboxOnce(): Promise<number>;
	reconcileOnce(): Promise<void>;
	cancelRun(deliveryId: DeliveryId, runId: RunId): Promise<void>;
	machineView(machine: MachineStateRecord): {
		online: boolean;
		programs: MachinePrograms;
	};
	isMachineOnline(machineId: MachineId): Promise<boolean>;
	isMachineMentionable(machineId: MachineId): Promise<boolean>;
	machineContract(machineId: MachineId): Promise<Version | undefined>;
	machineAdmission(
		machineId: MachineId,
		machineName: string,
		runner: RunnerKind,
	): Promise<Admission>;
	heartbeatMachine(
		machineId: MachineId,
		body: MachineHeartbeatRequest,
	): Promise<
		(MachineHeartbeatResponse & { sessionExpired?: true }) | undefined
	>;
	pullMachineJobs(
		machineId: MachineId,
		machineName: string,
		body: MachinePullRequest,
		options?: { signal?: AbortSignal; serverClosing?: AbortSignal },
	): Promise<MachinePullResponse | undefined>;
	recordMachineSteps(
		machineId: MachineId,
		runId: RunId,
		body: MachineStepsRequest,
		contract?: Version,
	): Promise<boolean>;
	finishMachineRun(
		machineId: MachineId,
		runId: RunId,
		body: MachineResultRequest,
		contract?: Version,
	): Promise<boolean>;
	revokeMachine(machineId: MachineId): Promise<void>;
	markMachineStopped(machineId: MachineId): Promise<void>;
	connectLegacyStream(
		machineId: MachineId,
		machineName: string,
		connectionId: MachineConnectionId,
		connection: MachineConnection,
		contract: Version,
	): Promise<() => Promise<void>>;
	touchLegacyStream(
		machineId: MachineId,
		connectionId: MachineConnectionId,
	): Promise<void>;
	claimLegacyHeld(
		machineId: MachineId,
		connectionId: MachineConnectionId,
		runs: readonly { runId: RunId; phase: "alive" | "exited" }[],
	): Promise<RunId[] | undefined>;
	reportLegacyPrograms(
		machineId: MachineId,
		connectionId: MachineConnectionId,
		programs: MachineProgramsReport["programs"],
	): Promise<boolean>;
	shutdown(): Promise<void>;
};

export const createDurableRunCoordinator = ({
	store,
	rooms,
	eventStream,
	objectStore,
	runners,
	log,
	dataDir = join(tmpdir(), "pupa-workspaces"),
	role = "all",
	graceMs = disconnectGraceMs,
	serverSyncLeaseTtlMs,
	heartbeatMs = 25_000,
	maxServerConcurrency = 8,
	now = () => Date.now(),
}: {
	store: RunsStore;
	rooms: Rooms;
	eventStream: EventStream;
	objectStore: ObjectStore;
	runners: Runners;
	log: Logger;
	dataDir?: string;
	role?: CoordinatorRole;
	graceMs?: number;
	serverSyncLeaseTtlMs?: number;
	heartbeatMs?: number;
	maxServerConcurrency?: number;
	now?: () => number;
}): DurableRunCoordinator => {
	const enableControl = role === "all" || role === "control";
	const enableWorker = role === "all" || role === "worker";
	const machineLeaseTtlMs = Math.min(
		12_000,
		Math.max(80, Math.floor(graceMs * 0.45)),
	);
	const legacyLeaseTtlMs = Math.max(65_000, heartbeatMs * 3);
	const serverLeaseTtlMs = 1_500;
	const effectiveServerSyncLeaseTtlMs =
		serverSyncLeaseTtlMs ?? Math.max(30_000, graceMs);
	const serverSyncRenewMs = Math.max(
		50,
		Math.min(5_000, Math.floor(effectiveServerSyncLeaseTtlMs / 3)),
	);
	const sweepMs = Math.min(250, Math.max(30, Math.floor(graceMs / 6)));

	let stopping = false;
	const activeServerControllers = new Map<RunId, AbortController>();
	const activeServerSyncControllers = new Set<AbortController>();
	const activeServerWork = new Set<Promise<void>>();
	const activeServerWorkspaceCounts = new Map<WorkspaceId, number>();
	const enterServerWorkspace = (workspaceId: WorkspaceId) => {
		activeServerWorkspaceCounts.set(
			workspaceId,
			(activeServerWorkspaceCounts.get(workspaceId) ?? 0) + 1,
		);
	};
	const leaveServerWorkspace = (workspaceId: WorkspaceId) => {
		const remaining = (activeServerWorkspaceCounts.get(workspaceId) ?? 1) - 1;
		if (remaining <= 0) activeServerWorkspaceCounts.delete(workspaceId);
		else activeServerWorkspaceCounts.set(workspaceId, remaining);
	};
	const activeControlWork = new Set<Promise<unknown>>();
	const activePulls = new Map<MachineConnectionId, number>();
	const legacyStreams = new Map<
		MachineConnectionId,
		{
			machineId: MachineId;
			machineName: string;
			connection: MachineConnection;
			stopPump: AbortController;
		}
	>();

	const recoveryBatches = new Map<
		string,
		{
			deliveryId: DeliveryId;
			machineId: MachineId;
			machineName: string;
			runIds: RunId[];
			cause: "timeout" | "revoked";
		}
	>();

	const scheduleRecoveryCard = (
		deliveryId: DeliveryId,
		machineId: MachineId,
		machineName: string,
		runId: RunId,
		cause: "timeout" | "revoked",
	) => {
		const key = `${deliveryId}:${machineId}:${cause}`;
		const existing = recoveryBatches.get(key);
		if (existing !== undefined) {
			if (!existing.runIds.includes(runId)) existing.runIds.push(runId);
			return;
		}
		recoveryBatches.set(key, {
			deliveryId,
			machineId,
			machineName,
			runIds: [runId],
			cause,
		});
		queueMicrotask(() => {
			const card = recoveryBatches.get(key);
			recoveryBatches.delete(key);
			if (card === undefined || stopping) return;
			const events: EventBody[] = [];
			for (let index = 0; index < card.runIds.length; index += 8) {
				events.push({
					kind: "recovery.failed",
					machineId: card.machineId,
					machineName: card.machineName,
					runIds: card.runIds.slice(index, index + 8),
					cause: card.cause,
				});
			}
			void rooms
				.withRoom(card.deliveryId, (room) => room.append(events))
				.catch((error: unknown) => {
					log.error("recovery.card_failed", { error });
				});
		});
	};

	const settleRunOutcome = async (
		run: DurableRunRecord,
		end: RunEnd,
		epoch?: number,
		ifExpired?: DurableRunExpiryGuard,
		options?: {
			requireUncancelled?: boolean;
			requireNotReranPending?: boolean;
			recoveryCard?: boolean;
		},
	): Promise<boolean> => {
		const nowIso = new Date(now()).toISOString();
		const requireUncancelled =
			options?.requireUncancelled ?? end.kind !== "aborted";
		const settleInput = {
			runId: run.id,
			epoch,
			ifExpired,
			requireUncancelled,
			...(options?.requireNotReranPending === undefined
				? {}
				: { requireNotReranPending: options.requireNotReranPending }),
			updatedAt: nowIso,
		};
		const settledInRoom = await rooms.withRoom(run.deliveryId, (room) =>
			room.transaction(async () => {
				const settled = await store.settleDurableRun(settleInput);
				if (settled === "fenced") return "fenced" as const;
				await room.append((state) => {
					const existing = state.runs.get(settled.id);
					if (existing?.status.kind === "finished") return [];
					return finishRun(
						state,
						{ id: settled.id, agentId: settled.agentId },
						end,
						settled.seenContext,
					);
				});
				return settled;
			}),
		);
		const settled =
			settledInRoom === undefined
				? await store.settleDurableRun(settleInput)
				: settledInRoom;
		if (settled === "fenced") return false;
		if (
			end.kind === "failed" &&
			settled.hostKind === "machine" &&
			settled.machineId !== null
		) {
			const cause =
				end.failure.reason === "machine-revoked"
					? "revoked"
					: end.failure.reason === "machine-disconnected" ||
							end.failure.reason === "machine-offline"
						? "timeout"
						: undefined;
			if (cause !== undefined && options?.recoveryCard !== false) {
				scheduleRecoveryCard(
					settled.deliveryId,
					settled.machineId,
					settled.machineName ?? "这台机器",
					settled.id,
					cause,
				);
			}
		}
		log.info("run.finished", {
			deliveryId: settled.deliveryId,
			runId: settled.id,
			end: end.kind,
		});
		await eventStream.publishControl({
			kind: "run.wakeup",
			hostKind: settled.hostKind,
			machineId: settled.machineId,
		});
		return true;
	};

	const settleFailureOrAbort = async (
		run: DurableRunRecord,
		end: Extract<RunEnd, { kind: "failed" }>,
		epoch?: number,
		ifExpired?: DurableRunExpiryGuard,
		recoveryCard?: boolean,
	): Promise<boolean> => {
		const ok = await settleRunOutcome(run, end, epoch, ifExpired, {
			requireUncancelled: true,
			...(recoveryCard === undefined ? {} : { recoveryCard }),
		});
		if (ok) return true;
		const latest = await store.durableRun(run.id);
		if (
			latest !== undefined &&
			latest.status !== "finished" &&
			latest.cancelRequested
		) {
			await settleRunOutcome(latest, { kind: "aborted" });
		}
		return false;
	};

	const rerunAlreadySpent = (run: {
		startedAt: string | null;
		leaseEpoch: number;
	}) => run.startedAt !== null && run.leaseEpoch >= 2;

	const stopRepeatedRerun = (run: DurableRunRecord) =>
		settleFailureOrAbort(
			run,
			{
				kind: "failed",
				failure: {
					reason: "machine-disconnected",
					machineName: run.machineName ?? "这台机器",
				},
			},
			run.leaseEpoch,
			undefined,
			false,
		);

	const pullerAt = version("1.10.0");

	const isPullConsumerState = (m: MachineStateRecord) =>
		m.contractVersion !== null &&
		compareVersions(versionOf(m.contractVersion), pullerAt) >= 0 &&
		(m.connectionId === null || !legacyStreams.has(m.connectionId));

	const leaseTtlForState = (m: MachineStateRecord) =>
		isPullConsumerState(m) ? machineLeaseTtlMs : legacyLeaseTtlMs;

	const isStateOnline = (m: MachineStateRecord | undefined, nowMs = now()) => {
		if (m === undefined || m.intentionalStop || m.connectionId === null) {
			return false;
		}
		if ((activePulls.get(m.connectionId) ?? 0) > 0) return true;
		if (m.lastSeenAt === null) return false;
		const staleAfterMs = leaseTtlForState(m);
		return nowMs - Date.parse(m.lastSeenAt) < staleAfterMs;
	};

	const machineView = (
		m: MachineStateRecord,
	): { online: boolean; programs: MachinePrograms } => {
		const online = isStateOnline(m);
		if (!online) return { online: false, programs: offlinePrograms() };
		if (m.programs === null) {
			return { online: true, programs: checkingPrograms() };
		}
		return { online: true, programs: programsFromReport(m.programs) };
	};

	const graceDeadlineMsOf = (m: MachineStateRecord | undefined): number => {
		if (m === undefined || m.intentionalStop) return 0;
		const explicit = m.graceUntil === null ? 0 : Date.parse(m.graceUntil);
		const fromHeartbeat =
			m.lastSeenAt === null ? 0 : Date.parse(m.lastSeenAt) + graceMs;
		return Math.max(explicit, fromHeartbeat);
	};

	const isWithinGrace = (m: MachineStateRecord | undefined, nowMs = now()) =>
		graceDeadlineMsOf(m) > nowMs;

	let drainingOutbox: Promise<number> | undefined;
	let drainRequestedAgain = false;

	const drainOutboxOnce = (): Promise<number> => {
		if (stopping) return Promise.resolve(0);
		if (drainingOutbox !== undefined) {
			drainRequestedAgain = true;
			return drainingOutbox.then(async (firstCount) =>
				stopping ? firstCount : firstCount + (await drainOutboxOnce()),
			);
		}
		const work = (async () => {
			let processed = 0;
			do {
				drainRequestedAgain = false;
				for (;;) {
					if (stopping) break;
					const nowMs = now();
					const nowIso = new Date(nowMs).toISOString();
					const claimUntilIso = new Date(nowMs + 10_000).toISOString();
					const items = await store.claimOutbox(
						eventStream.nodeId,
						nowIso,
						claimUntilIso,
						32,
					);
					if (items.length === 0) break;
					for (const item of items) {
						if (stopping) break;
						if (item.topic === "room.events") {
							const parsed = OutboxRoomEventsPayload.safeParse(item.payload);
							if (parsed.success) {
								await eventStream.notifyDeliverySeq(
									item.deliveryId,
									parsed.data.toSeq,
								);
							}
						} else if (item.topic === "run.queued") {
							const parsed = OutboxRunQueuedPayload.safeParse(item.payload);
							if (parsed.success) {
								const {
									run,
									queuedSeq,
									hostKind,
									machineId,
									machineName,
									runner,
								} = parsed.data;
								await store.insertDurableRun({
									id: run.id,
									deliveryId: item.deliveryId,
									agentId: run.agentId,
									triggerMessageId: run.triggerMessageId,
									queuedSeq: queuedSeq ?? item.eventSeq ?? undefined,
									hostKind,
									machineId,
									machineName,
									runner,
									thinking: run.thinking,
									createdAt: item.createdAt,
								});
								const durable = await store.durableRun(run.id);
								if (
									durable !== undefined &&
									durable.status === "queued" &&
									hostKind === "machine" &&
									machineId !== null
								) {
									const mState = await store.machineState(machineId);
									const mName = machineName ?? mState?.name ?? "这台机器";
									if (mState === undefined) {
										await settleFailureOrAbort(
											durable,
											{
												kind: "failed",
												failure: {
													reason: "machine-revoked",
													machineName: mName,
												},
											},
											durable.leaseEpoch,
										);
									} else if (!isStateOnline(mState, nowMs)) {
										const deadlineMs = graceDeadlineMsOf(mState);
										if (deadlineMs > nowMs) {
											const deadlineIso = new Date(deadlineMs).toISOString();
											const moved = await store.renewDurableRunLease({
												runId: durable.id,
												epoch: durable.leaseEpoch,
												leaseExpiresAt: null,
												status: "waiting",
												graceSince: nowIso,
												graceDeadline: deadlineIso,
												updatedAt: nowIso,
											});
											if (moved !== undefined) {
												await rooms.withRoom(durable.deliveryId, (room) =>
													room.append((state) =>
														state.runs.get(durable.id)?.status.kind === "queued"
															? [
																	{
																		kind: "run.waiting",
																		runId: durable.id,
																		since: nowIso,
																		deadline: deadlineIso,
																	},
																]
															: [],
													),
												);
											}
										} else {
											await settleFailureOrAbort(
												durable,
												{
													kind: "failed",
													failure: {
														reason: "machine-offline",
														machineName: mName,
													},
												},
												durable.leaseEpoch,
											);
										}
									}
								}
								await store.completeOutbox(
									item.id,
									new Date(now()).toISOString(),
								);
								await eventStream.publishControl({
									kind: "run.wakeup",
									hostKind,
									machineId,
								});
								processed += 1;
								continue;
							}
						}
						await store.completeOutbox(item.id, new Date(now()).toISOString());
						processed += 1;
					}
				}
			} while (drainRequestedAgain && !stopping);
			return processed;
		})().finally(() => {
			drainingOutbox = undefined;
		});
		drainingOutbox = work;
		return work;
	};

	const readAttachmentFiles = async (
		deliveryId: DeliveryId,
		trigger: Message,
	) => {
		const attached = imagesOf(trigger);
		if (attached.length === 0) return [];
		const files = [];
		for (const image of attached) {
			const claim = await store.imageClaim(deliveryId, image.id);
			const key =
				claim?.objectKey ?? objectStore.committedKey(deliveryId, image.id);
			const bytes = await objectStore.readObject(key, {
				deliveryId,
				imageId: image.id,
			});
			if (bytes === undefined) {
				throw new RunnerFailedError({
					reason: "agent",
					detail: "这条消息里的图片读不出来，所以没有运行。",
				});
			}
			files.push({
				id: image.id,
				name: image.name,
				mediaType: image.mediaType,
				bytes: Buffer.from(bytes),
			});
		}
		return files;
	};

	const appendStepsToRoom = async (
		runId: RunId,
		deliveryId: DeliveryId,
		epoch: number | undefined,
		batch: number | undefined,
		steps: readonly RunStep[],
	): Promise<"ok" | "duplicate_batch" | "fenced"> => {
		const nowIso = new Date(now()).toISOString();
		const recorded = await rooms.withRoom(deliveryId, (room) =>
			room.transaction(async () => {
				const counted = await store.recordDurableRunSteps({
					runId,
					epoch,
					batch,
					count: steps.length,
					maxSteps: maxStepsPerRun,
					updatedAt: nowIso,
				});
				if (counted.kind !== "ok") return counted.kind;
				const bodies: EventBody[] = [];
				for (let i = 0; i < counted.acceptCount; i += 1) {
					const step = steps[i];
					if (step !== undefined) {
						bodies.push({
							kind: "run.progress",
							runId,
							step,
							...(batch === undefined ? {} : { batch }),
						});
					}
				}
				if (counted.addCutNote) {
					bodies.push({
						kind: "run.progress",
						runId,
						step: stepsCut,
						...(batch === undefined ? {} : { batch }),
					});
				}
				if (bodies.length > 0) {
					await room.append(bodies);
				}
				return "ok" as const;
			}),
		);
		return recorded ?? "fenced";
	};

	const runOneServerJob = async (claimed: DurableRunRecord) => {
		const controller = new AbortController();
		activeServerControllers.set(claimed.id, controller);
		let renewTimer: ReturnType<typeof setInterval> | undefined;
		let stagedDir: string | undefined;
		try {
			renewTimer = setInterval(
				() => {
					const nextMs = now();
					void store
						.renewDurableRunLease({
							runId: claimed.id,
							epoch: claimed.leaseEpoch,
							leaseExpiresAt: new Date(nextMs + serverLeaseTtlMs).toISOString(),
							updatedAt: new Date(nextMs).toISOString(),
						})
						.then((renewed) => {
							if (renewed === undefined || renewed.cancelRequested) {
								controller.abort();
							}
						})
						.catch(() => undefined);
				},
				Math.max(200, Math.floor(serverLeaseTtlMs / 3)),
			);
			renewTimer.unref();

			const latestCheck = await store.durableRun(claimed.id);
			if (latestCheck === undefined || latestCheck.status === "finished")
				return;
			if (latestCheck.cancelRequested) {
				await settleRunOutcome(
					claimed,
					{ kind: "aborted" },
					claimed.leaseEpoch,
				);
				return;
			}

			const peek = await rooms.withRoom(claimed.deliveryId, async (room) => {
				const state = room.state();
				return {
					found: participantsIn(
						state,
						claimed.agentId,
						claimed.triggerMessageId,
					),
					runSync: state.runs.get(claimed.id)?.sync,
				};
			});

			let lockedWorkspace:
				| {
						workspace: Awaited<ReturnType<typeof ensureWorkspaceRecord>>;
						executionWs: ExecutionWorkspace;
				  }
				| undefined;
			let workspacePrepError: unknown;
			if (peek?.found !== undefined && !controller.signal.aborted) {
				try {
					const workspace = await ensureWorkspaceRecord({
						store,
						deliveryId: claimed.deliveryId,
						agent: peek.found.agent,
						nowIso: new Date(now()).toISOString(),
					});
					lockedWorkspace = {
						workspace,
						executionWs: executionWorkspace({
							id: workspace.id,
							rootPath: serverWorkspaceRoot(dataDir, workspace.id),
						}),
					};
				} catch (error) {
					workspacePrepError = error;
				}
			}

			const assertRunActive = async () => {
				if (controller.signal.aborted) {
					throw new WorkspaceSyncAbortedError();
				}
				const live = await store.durableRun(claimed.id);
				if (
					live === undefined ||
					live.status === "finished" ||
					live.cancelRequested ||
					live.leaseEpoch !== claimed.leaseEpoch
				) {
					controller.abort();
					throw new WorkspaceSyncAbortedError();
				}
			};

			const executeUnderWorkspaceLock = async () => {
				let preparedWorkspace:
					| {
							workspace: Awaited<ReturnType<typeof ensureWorkspaceRecord>>;
							executionWs: ExecutionWorkspace;
							pushAfterRun: boolean;
					  }
					| undefined;
				if (lockedWorkspace !== undefined && !controller.signal.aborted) {
					try {
						const workspace =
							(await store.workspace(lockedWorkspace.workspace.id)) ??
							lockedWorkspace.workspace;
						const executionWs = lockedWorkspace.executionWs;
						const pullBeforeRun =
							peek?.runSync?.pull ?? workspace.syncMode === "auto";
						const pushAfterRun =
							peek?.runSync?.push ?? workspace.syncMode === "auto";
						if (pullBeforeRun) {
							await pullServerWorkspace({
								store,
								objectStore,
								workspace,
								executionWs,
								signal: controller.signal,
								assertActive: assertRunActive,
							});
						} else {
							ensureExecutionWorkspace(executionWs);
						}
						preparedWorkspace = { workspace, executionWs, pushAfterRun };
					} catch (error) {
						workspacePrepError = error;
					}
				}
				if (controller.signal.aborted) {
					const latest = await store.durableRun(claimed.id);
					if (
						latest !== undefined &&
						latest.status !== "finished" &&
						latest.cancelRequested
					) {
						await settleRunOutcome(
							latest,
							{ kind: "aborted" },
							claimed.leaseEpoch,
						);
					}
					return;
				}

				let startedAt = new Date(now()).toISOString();
				const prepared = await rooms.withRoom(claimed.deliveryId, (room) =>
					room.transaction(async () => {
						if (controller.signal.aborted) return undefined;
						startedAt = new Date(now()).toISOString();
						const state = room.state();
						if (state.runs.get(claimed.id)?.status.kind === "finished") {
							await store.settleDurableRun({
								runId: claimed.id,
								epoch: claimed.leaseEpoch,
								updatedAt: startedAt,
							});
							return undefined;
						}
						const found = participantsIn(
							state,
							claimed.agentId,
							claimed.triggerMessageId,
						);
						const seen = snapshotContext(state);
						const okStart = await store.updateDurableRunStart({
							runId: claimed.id,
							epoch: claimed.leaseEpoch,
							startedAt,
							seenContext: seen,
							updatedAt: startedAt,
						});
						if (!okStart) return undefined;
						await store
							.renewDurableRunLease({
								runId: claimed.id,
								epoch: claimed.leaseEpoch,
								leaseExpiresAt: new Date(
									now() + serverLeaseTtlMs,
								).toISOString(),
								updatedAt: startedAt,
							})
							.catch(() => undefined);
						await room.append([{ kind: "run.started", runId: claimed.id }]);
						return { delivery: room.delivery, state, found, seen };
					}),
				);
				if (prepared === undefined || controller.signal.aborted) {
					if (!controller.signal.aborted) {
						const latest = await store.durableRun(claimed.id);
						if (latest?.cancelRequested) {
							await settleRunOutcome(latest, { kind: "aborted" });
						}
					}
					return;
				}
				log.info("run.started", {
					deliveryId: claimed.deliveryId,
					runId: claimed.id,
				});

				if (prepared.found === undefined) {
					await settleFailureOrAbort(
						{ ...claimed, seenContext: prepared.seen, startedAt },
						{
							kind: "failed",
							failure: {
								reason: "agent",
								detail:
									"The agent or the message that started this run is missing.",
							},
						},
						claimed.leaseEpoch,
					);
					return;
				}

				const { agent, trigger } = prepared.found;
				const prompt = buildRunPrompt({
					delivery: prepared.delivery,
					state: { ...prepared.state, context: prepared.seen },
					agent,
					trigger,
				});
				const pendingSteps: RunStep[] = [];
				let stepPump: Promise<void> | undefined;
				let stepWriteError: unknown;
				let acceptingSteps = true;

				const drainSteps = async () => {
					while (pendingSteps.length > 0) {
						const batch = pendingSteps.splice(0, 128);
						try {
							await appendStepsToRoom(
								claimed.id,
								claimed.deliveryId,
								claimed.leaseEpoch,
								undefined,
								batch,
							);
							const refreshedMs = now();
							await store
								.renewDurableRunLease({
									runId: claimed.id,
									epoch: claimed.leaseEpoch,
									leaseExpiresAt: new Date(
										refreshedMs + serverLeaseTtlMs,
									).toISOString(),
									updatedAt: new Date(refreshedMs).toISOString(),
								})
								.catch(() => undefined);
						} catch (error) {
							stepWriteError ??= error;
						}
					}
					stepPump = undefined;
				};

				const emit = (step: RunStep) => {
					if (!acceptingSteps || controller.signal.aborted) return;
					pendingSteps.push(step);
					stepPump ??= drainSteps();
				};

				const invokePromise = (async (): Promise<RunEnd> => {
					try {
						if (workspacePrepError !== undefined) throw workspacePrepError;
						let workspace = preparedWorkspace?.workspace;
						let executionWs = preparedWorkspace?.executionWs;
						let pushAfterRun = preparedWorkspace?.pushAfterRun;
						if (
							workspace === undefined ||
							executionWs === undefined ||
							pushAfterRun === undefined
						) {
							const runSync = prepared.state.runs.get(claimed.id)?.sync;
							workspace = await ensureWorkspaceRecord({
								store,
								deliveryId: claimed.deliveryId,
								agent,
								nowIso: startedAt,
							});
							executionWs = executionWorkspace({
								id: workspace.id,
								rootPath: serverWorkspaceRoot(dataDir, workspace.id),
							});
							const pullBeforeRun =
								runSync?.pull ?? workspace.syncMode === "auto";
							pushAfterRun = runSync?.push ?? workspace.syncMode === "auto";
							if (pullBeforeRun) {
								await pullServerWorkspace({
									store,
									objectStore,
									workspace,
									executionWs,
									signal: controller.signal,
								});
							} else {
								ensureExecutionWorkspace(executionWs);
							}
						}
						if (controller.signal.aborted) return { kind: "aborted" };
						let staged: ReturnType<typeof stageImageFiles>;
						if (imagesOf(trigger).length > 0) {
							const files = await readAttachmentFiles(
								claimed.deliveryId,
								trigger,
							);
							staged = stageImageFiles(files);
							stagedDir = staged?.dir;
						}
						const { reply } = await hidingWorkspace(runners["claude-code"])(
							{
								...prompt,
								workspace: executionWs,
								model:
									agent.agent.runner === "claude-code"
										? agent.agent.model
										: "claude-haiku-5-5",
								signal: controller.signal,
								permissions: runPermissions(agent.agent),
								...(claimed.thinking?.runner === agent.agent.runner
									? { thinking: claimed.thinking }
									: {}),
								...(staged === undefined ? {} : { images: staged.images }),
							},
							emit,
						);
						if (controller.signal.aborted) return { kind: "aborted" };
						const { directive } = parseSyncDirective(reply);
						const doPublish = directive?.publishOutbox ?? pushAfterRun;
						const doPush = directive?.pushDesk ?? pushAfterRun;
						if (doPublish || doPush) {
							await publishOutboxAndPushServerWorkspace({
								store,
								objectStore,
								append: (events) =>
									rooms.withRoom(claimed.deliveryId, (room) =>
										room.append(events),
									),
								inTransaction: (work) =>
									rooms.withRoom(claimed.deliveryId, (room) =>
										room.transaction(() =>
											work((events) => room.append(events)),
										),
									),
								signal: controller.signal,
								assertActive: assertRunActive,
								workspace,
								executionWs,
								agentId: agent.id,
								runId: claimed.id,
								publishOutbox: doPublish,
								pushDesk: doPush,
								forceCommit: directive?.pushDesk === true,
								nowIso: new Date(now()).toISOString(),
							});
						}
						if (
							directive?.pullDesk === true ||
							directive?.pullArtifacts !== undefined
						) {
							await assertRunActive();
							const latestWs =
								(await store.workspace(workspace.id)) ?? workspace;
							await pullServerWorkspace({
								store,
								objectStore,
								workspace: latestWs,
								executionWs,
								pullDesk: directive.pullDesk === true,
								pullArtifacts:
									directive.pullArtifacts === undefined
										? false
										: directive.pullArtifacts,
								signal: controller.signal,
								assertActive: assertRunActive,
							});
						}
						return { kind: "replied", reply };
					} catch (error) {
						if (
							error instanceof WorkspaceSyncAbortedError ||
							controller.signal.aborted
						) {
							return { kind: "aborted" };
						}
						return { kind: "failed", failure: runnerFailureOf(error) };
					}
				})();

				const raced = await Promise.race([
					invokePromise,
					whenAborted(controller.signal).then(() => undefined),
				]);
				acceptingSteps = false;
				await stepPump;
				const end: RunEnd =
					raced === undefined
						? { kind: "aborted" }
						: stepWriteError !== undefined && !controller.signal.aborted
							? { kind: "failed", failure: runnerFailureOf(stepWriteError) }
							: raced;

				const settledOk = await settleRunOutcome(
					{ ...claimed, seenContext: prepared.seen, startedAt },
					end,
					claimed.leaseEpoch,
					undefined,
					end.kind === "aborted" ? undefined : { requireUncancelled: true },
				);
				if (!settledOk && end.kind !== "aborted") {
					const latest = await store.durableRun(claimed.id);
					if (
						latest !== undefined &&
						latest.status !== "finished" &&
						latest.cancelRequested
					) {
						await settleRunOutcome(
							{ ...claimed, seenContext: prepared.seen, startedAt },
							{ kind: "aborted" },
							claimed.leaseEpoch,
						);
					}
				}
				if (raced === undefined) {
					// Give an aborted runner a short grace window to exit before
					// releasing the workspace lock to queued syncs.
					let timer: ReturnType<typeof setTimeout> | undefined;
					await Promise.race([
						invokePromise.catch(() => undefined),
						new Promise<void>((resolveWait) => {
							timer = setTimeout(resolveWait, 2_000);
							timer.unref();
						}),
					]).finally(() => {
						if (timer !== undefined) clearTimeout(timer);
					});
				}
			};

			if (lockedWorkspace !== undefined) {
				const wsId = lockedWorkspace.workspace.id;
				enterServerWorkspace(wsId);
				try {
					await withServerWorkspaceLock(
						lockedWorkspace.executionWs.rootPath,
						executeUnderWorkspaceLock,
					);
				} finally {
					leaveServerWorkspace(wsId);
				}
			} else {
				await executeUnderWorkspaceLock();
			}
		} finally {
			removeStagedImages(stagedDir);
			if (renewTimer !== undefined) clearInterval(renewTimer);
			activeServerControllers.delete(claimed.id);
		}
	};

	let pumpingWorker = false;
	let pumpWorkerAgain = false;
	const pumpServerWorker = () => {
		if (!enableWorker || stopping) return;
		if (pumpingWorker) {
			pumpWorkerAgain = true;
			return;
		}
		const executeServerWorkspaceSync = async (sync: WorkspaceSyncRecord) => {
			enterServerWorkspace(sync.workspaceId);
			const syncController = new AbortController();
			activeServerSyncControllers.add(syncController);
			let renewTimer: ReturnType<typeof setInterval> | undefined;
			const assertSyncClaimActive = async () => {
				if (syncController.signal.aborted) {
					throw new WorkspaceSyncAbortedError();
				}
				const renewed = await store.renewServerWorkspaceSync({
					syncId: sync.id,
					claimOwner: eventStream.nodeId,
					claimEpoch: sync.claimEpoch,
					updatedAt: new Date(now()).toISOString(),
				});
				if (renewed === undefined) {
					syncController.abort();
					throw new WorkspaceSyncAbortedError();
				}
			};
			const notifyServerWakeup = () => {
				if (stopping) return;
				void eventStream
					.publishControl({
						kind: "run.wakeup",
						hostKind: "server",
						machineId: null,
					})
					.catch(() => undefined);
			};
			try {
				renewTimer = setInterval(() => {
					void store
						.renewServerWorkspaceSync({
							syncId: sync.id,
							claimOwner: eventStream.nodeId,
							claimEpoch: sync.claimEpoch,
							updatedAt: new Date(now()).toISOString(),
						})
						.then((renewed) => {
							if (renewed === undefined) {
								syncController.abort();
							}
						})
						.catch(() => undefined);
				}, serverSyncRenewMs);
				renewTimer.unref();

				const rootPath = serverWorkspaceRoot(dataDir, sync.workspaceId);
				await withServerWorkspaceLock(rootPath, async () => {
					await assertSyncClaimActive();
					const workspace = await store.workspace(sync.workspaceId);
					if (workspace === undefined || workspace.hostKind !== "server") {
						const failed = await store.completeServerWorkspaceSync({
							syncId: sync.id,
							claimOwner: eventStream.nodeId,
							claimEpoch: sync.claimEpoch,
							ok: false,
							error: "Server workspace not found.",
							updatedAt: new Date(now()).toISOString(),
						});
						if (failed !== undefined) notifyServerWakeup();
						return;
					}
					const executionWs = executionWorkspace({
						id: workspace.id,
						rootPath,
					});
					let current = workspace;
					if (sync.direction === "pull" || sync.direction === "both") {
						await pullServerWorkspace({
							store,
							objectStore,
							workspace: current,
							executionWs,
							signal: syncController.signal,
							assertActive: assertSyncClaimActive,
						});
					}
					const syncIso = new Date(now()).toISOString();
					if (sync.direction === "push" || sync.direction === "both") {
						const pushed = await publishOutboxAndPushServerWorkspace({
							store,
							objectStore,
							append: async (events) => {
								await rooms.withRoom(sync.deliveryId, (room) =>
									room.append(events),
								);
							},
							inTransaction: (work) =>
								rooms.withRoom(sync.deliveryId, (room) =>
									room.transaction(() => work((events) => room.append(events))),
								),
							signal: syncController.signal,
							assertActive: assertSyncClaimActive,
							syncId: sync.id,
							workspace: current,
							executionWs,
							agentId: current.memberId,
							runId: null,
							publishOutbox: true,
							pushDesk: true,
							forceCommit: true,
							nowIso: syncIso,
						});
						current = pushed.workspace;
					} else {
						await rooms.withRoom(sync.deliveryId, (room) =>
							room.transaction(async () => {
								await assertSyncClaimActive();
								await room.append([
									{
										kind: "workspace.updated",
										workspaceId: current.id,
										memberId: current.memberId,
										backing: current.backing,
										syncMode: current.syncMode,
										remoteRevision: current.remoteRevision,
										lastSyncedAt: syncIso,
									},
								]);
							}),
						);
					}
					const done = await store.completeServerWorkspaceSync({
						syncId: sync.id,
						claimOwner: eventStream.nodeId,
						claimEpoch: sync.claimEpoch,
						ok: true,
						updatedAt: new Date(now()).toISOString(),
					});
					if (done !== undefined) notifyServerWakeup();
				});
			} catch (error) {
				if (
					error instanceof WorkspaceSyncAbortedError ||
					syncController.signal.aborted
				) {
					if (stopping) {
						await store
							.releaseServerWorkspaceSync({
								syncId: sync.id,
								claimOwner: eventStream.nodeId,
								claimEpoch: sync.claimEpoch,
								updatedAt: new Date(now()).toISOString(),
							})
							.catch(() => undefined);
					}
					return;
				}
				const message =
					error instanceof Error ? error.message.slice(0, 400) : String(error);
				const failed = await store
					.completeServerWorkspaceSync({
						syncId: sync.id,
						claimOwner: eventStream.nodeId,
						claimEpoch: sync.claimEpoch,
						ok: false,
						error: message,
						updatedAt: new Date(now()).toISOString(),
					})
					.catch(() => undefined);
				if (failed !== undefined) notifyServerWakeup();
				log.error("workspace.server_sync_failed", {
					syncId: sync.id,
					workspaceId: sync.workspaceId,
					error,
				});
			} finally {
				if (renewTimer !== undefined) clearInterval(renewTimer);
				activeServerSyncControllers.delete(syncController);
				leaveServerWorkspace(sync.workspaceId);
			}
		};

		pumpingWorker = true;
		void (async () => {
			try {
				do {
					pumpWorkerAgain = false;
					if (!stopping) {
						const nowMs = now();
						const nowIso = new Date(nowMs).toISOString();
						const staleBeforeIso = new Date(
							nowMs - effectiveServerSyncLeaseTtlMs,
						).toISOString();
						const pendingSyncs = await store.claimPendingServerWorkspaceSyncs(
							eventStream.nodeId,
							nowIso,
							staleBeforeIso,
							[...activeServerWorkspaceCounts.keys()],
						);
						for (const sync of pendingSyncs) {
							if (stopping) {
								await store
									.releaseServerWorkspaceSync({
										syncId: sync.id,
										claimOwner: eventStream.nodeId,
										claimEpoch: sync.claimEpoch,
										updatedAt: new Date(now()).toISOString(),
									})
									.catch(() => undefined);
								continue;
							}
							const syncWork = executeServerWorkspaceSync(sync).finally(() => {
								activeServerWork.delete(syncWork);
								pumpServerWorker();
							});
							activeServerWork.add(syncWork);
						}
					}
					while (
						!stopping &&
						activeServerControllers.size < maxServerConcurrency
					) {
						const nowMs = now();
						const claimed = await store.claimServerRun(
							eventStream.nodeId,
							new Date(nowMs).toISOString(),
							new Date(nowMs + serverLeaseTtlMs).toISOString(),
						);
						if (claimed === undefined) break;
						const work = runOneServerJob(claimed)
							.catch((error: unknown) => {
								log.error("run.lifecycle_failed", {
									deliveryId: claimed.deliveryId,
									runId: claimed.id,
									error,
								});
							})
							.finally(() => {
								activeServerWork.delete(work);
								pumpServerWorker();
							});
						activeServerWork.add(work);
					}
				} while (pumpWorkerAgain && !stopping);
			} finally {
				pumpingWorker = false;
			}
		})();
	};

	const maxPullBatchChars = 8 * 1024 * 1024 - 64 * 1024;

	const buildMachineJobWorkspace = async (
		deliveryId: DeliveryId,
		state: RoomState,
		agent: AgentMember,
		runId: RunId,
		nowIso: string,
		readOnly = false,
	): Promise<MachineJobWorkspace> => {
		const workspace = readOnly
			? await store.workspaceByMember(deliveryId, agent.id)
			: await ensureWorkspaceRecord({
					store,
					deliveryId,
					agent,
					nowIso,
				});
		const configured = agent.agent.workspace;
		const syncMode = workspace?.syncMode ?? configured?.syncMode ?? "auto";
		const runSync = state.runs.get(runId)?.sync;
		const artifacts = (await store.latestRoomArtifacts(deliveryId))
			.slice(0, inlineJobArtifactsLimit)
			.map(artifactRowToJobInput);
		return {
			id: workspace?.id ?? configured?.id ?? newId.workspace(),
			backing: workspace?.backing ??
				configured?.backing ?? { kind: "remote-desk" },
			syncMode,
			pullBeforeRun: runSync?.pull ?? syncMode === "auto",
			pushAfterRun: runSync?.push ?? syncMode === "auto",
			remoteRevision: workspace?.remoteRevision ?? 0,
			artifacts,
		};
	};

	const previewMachineJobChars = async (
		candidate: DurableRunRecord,
		rerunning: boolean,
		nextEpoch: number,
	): Promise<number | "skip"> => {
		const size = await rooms.withRoom(candidate.deliveryId, async (room) => {
			const state = room.state();
			if (state.runs.get(candidate.id)?.status.kind === "finished") {
				return "skip" as const;
			}
			const found = participantsIn(
				state,
				candidate.agentId,
				candidate.triggerMessageId,
			);
			if (found === undefined) return "skip" as const;
			const seen =
				!rerunning && candidate.seenContext !== undefined
					? candidate.seenContext
					: snapshotContext(state);
			const prompt = buildRunPrompt({
				delivery: room.delivery,
				state: { ...state, context: seen },
				agent: found.agent,
				trigger: found.trigger,
			});
			const workspace = await buildMachineJobWorkspace(
				candidate.deliveryId,
				state,
				found.agent,
				candidate.id,
				new Date(now()).toISOString(),
				true,
			);
			const attached = imagesOf(found.trigger);
			const imageUrls: Record<ImageId, string> = {};
			if (objectStore.kind === "s3" && attached.length > 0) {
				for (const image of attached) {
					const claim = await store.imageClaim(candidate.deliveryId, image.id);
					if (claim === undefined) continue;
					const presigned = await objectStore.presignDownload({
						objectKey: claim.objectKey,
						image,
						deliveryId: candidate.deliveryId,
						directUrl: true,
					});
					if (presigned?.kind === "redirect") {
						imageUrls[image.id] = presigned.url;
					}
				}
			}
			const job: MachineJob = {
				runId: candidate.id,
				...prompt,
				workspace,
				agent: taskOf(found.agent.agent, candidate.thinking),
				epoch: nextEpoch,
				...(attached.length > 0 ? { images: [...attached] } : {}),
				...(Object.keys(imageUrls).length > 0 ? { imageUrls } : {}),
			};
			return JSON.stringify(job).length;
		});
		return size ?? "skip";
	};

	const buildMachineJobForRun = async (
		claimed: DurableRunRecord,
		rerunning: boolean,
		connectionId: MachineConnectionId,
		contract: Version,
	): Promise<
		| { job: MachineJob; seen: SharedContext }
		| "missing"
		| "already_finished"
		| "unsupported_images"
		| "fenced"
	> => {
		const built = await rooms.withRoom(claimed.deliveryId, (room) =>
			room.transaction(async () => {
				const state = room.state();
				if (state.runs.get(claimed.id)?.status.kind === "finished") {
					await store.settleDurableRun({
						runId: claimed.id,
						epoch: claimed.leaseEpoch,
						updatedAt: new Date(now()).toISOString(),
					});
					return "already_finished" as const;
				}
				const found = participantsIn(
					state,
					claimed.agentId,
					claimed.triggerMessageId,
				);
				if (found === undefined) return "missing" as const;
				const attached = imagesOf(found.trigger);
				if (attached.length > 0 && compareVersions(contract, imagesAt) < 0) {
					return "unsupported_images" as const;
				}
				const seen =
					!rerunning && claimed.seenContext !== undefined
						? claimed.seenContext
						: snapshotContext(state);
				const prompt = buildRunPrompt({
					delivery: room.delivery,
					state: { ...state, context: seen },
					agent: found.agent,
					trigger: found.trigger,
				});
				const startIso = new Date(now()).toISOString();
				const workspace = await buildMachineJobWorkspace(
					claimed.deliveryId,
					state,
					found.agent,
					claimed.id,
					startIso,
				);
				const imageUrls: Record<ImageId, string> = {};
				if (objectStore.kind === "s3" && attached.length > 0) {
					for (const image of attached) {
						const claim = await store.imageClaim(claimed.deliveryId, image.id);
						if (claim === undefined) continue;
						const presigned = await objectStore.presignDownload({
							objectKey: claim.objectKey,
							image,
							deliveryId: claimed.deliveryId,
							directUrl: true,
						});
						if (presigned?.kind === "redirect") {
							imageUrls[image.id] = presigned.url;
						}
					}
				}
				const job: MachineJob = {
					runId: claimed.id,
					...prompt,
					workspace,
					agent: taskOf(found.agent.agent, claimed.thinking),
					epoch: claimed.leaseEpoch,
					...(attached.length > 0 ? { images: [...attached] } : {}),
					...(Object.keys(imageUrls).length > 0 ? { imageUrls } : {}),
				};
				const okStart = await store.updateDurableRunStart({
					runId: claimed.id,
					epoch: claimed.leaseEpoch,
					connectionId,
					startedAt: startIso,
					seenContext: seen,
					overwriteSeenContext: rerunning,
					preserveGrace: rerunning,
					job,
					updatedAt: startIso,
				});
				if (!okStart) return "fenced" as const;
				if (claimed.startedAt === null) {
					if (state.runs.get(claimed.id)?.status.kind === "waiting") {
						const sinceMs =
							claimed.graceSince === null
								? now()
								: Date.parse(claimed.graceSince);
						await room.append([
							{ kind: "run.recovering", runId: claimed.id },
							{
								kind: "run.resumed",
								runId: claimed.id,
								interruptedMs: Math.max(0, now() - sinceMs),
								reran: false,
							},
						]);
					} else {
						await room.append([{ kind: "run.started", runId: claimed.id }]);
					}
				} else if (rerunning) {
					const sinceMs =
						claimed.graceSince === null
							? now()
							: Date.parse(claimed.graceSince);
					await room.append([
						{ kind: "run.recovering", runId: claimed.id },
						{
							kind: "run.resumed",
							runId: claimed.id,
							interruptedMs: Math.max(0, now() - sinceMs),
							reran: true,
						},
					]);
				}
				return { job, seen };
			}),
		);
		return built ?? "missing";
	};

	const handleClaimedMachineRun = async (
		claimed: DurableRunRecord,
		connectionId: MachineConnectionId,
		machineName: string,
		contract: Version,
	): Promise<MachineJob | undefined> => {
		const rerunning = claimed.startedAt !== null;
		const built = await buildMachineJobForRun(
			claimed,
			rerunning,
			connectionId,
			contract,
		);
		if (built === "already_finished") return undefined;
		if (built === "missing") {
			await settleFailureOrAbort(
				claimed,
				{
					kind: "failed",
					failure: {
						reason: "agent",
						detail:
							"The agent or the message that started this run is missing.",
					},
				},
				claimed.leaseEpoch,
			);
			return undefined;
		}
		if (built === "unsupported_images") {
			await settleFailureOrAbort(
				claimed,
				{
					kind: "failed",
					failure: {
						reason: "agent",
						detail: imageSentences.machine(machineName),
					},
				},
				claimed.leaseEpoch,
			);
			return undefined;
		}
		if (built === "fenced") {
			const latest = await store.durableRun(claimed.id);
			if (
				latest !== undefined &&
				latest.status !== "finished" &&
				latest.cancelRequested
			) {
				await settleRunOutcome(latest, { kind: "aborted" });
			} else if (
				latest !== undefined &&
				latest.status === "leased" &&
				latest.leaseHolder === connectionId &&
				latest.leaseEpoch === claimed.leaseEpoch
			) {
				const releaseMs = now();
				const releaseIso = new Date(releaseMs).toISOString();
				if (claimed.startedAt === null) {
					await store.releaseDroppedMachineRun({
						runId: claimed.id,
						epoch: claimed.leaseEpoch,
						connectionId,
						updatedAt: releaseIso,
					});
				} else if (rerunAlreadySpent(claimed)) {
					await stopRepeatedRerun(claimed);
				} else {
					await store.renewDurableRunLease({
						runId: claimed.id,
						epoch: claimed.leaseEpoch,
						leaseExpiresAt: null,
						status: "waiting",
						reranPending: true,
						graceSince: claimed.graceSince ?? releaseIso,
						graceDeadline:
							claimed.graceDeadline ??
							new Date(releaseMs + graceMs).toISOString(),
						expectedLeaseHolder: connectionId,
						updatedAt: releaseIso,
					});
				}
			}
			return undefined;
		}
		log.info("run.started", {
			deliveryId: claimed.deliveryId,
			runId: claimed.id,
			epoch: claimed.leaseEpoch,
		});
		return built.job;
	};

	const claimReadyMachineJobsOnce = async (
		machineId: MachineId,
		machineName: string,
		connectionId: MachineConnectionId,
		freeSlots: number,
		maxResponseChars?: number,
		signal?: AbortSignal,
	): Promise<{
		replaced: boolean;
		jobs: MachineJob[];
		abortRunIds: RunId[];
	} | null> => {
		const nowMs = now();
		const nowIso = new Date(nowMs).toISOString();
		const mState = await store.machineState(machineId);
		if (mState === undefined) return null;
		if (mState.connectionId !== connectionId) {
			if (mState.connectionId !== null) {
				return { replaced: true, jobs: [], abortRunIds: [] };
			}
			return {
				replaced: mState.intentionalStop,
				jobs: [],
				abortRunIds: [],
			};
		}
		if (signal?.aborted) {
			return { replaced: false, jobs: [], abortRunIds: [] };
		}
		await store.touchMachine(machineId, nowIso);

		const abortRunIds: RunId[] = [];
		const openRuns = await store.durableRunsOfMachine(machineId);
		for (const run of openRuns) {
			if (run.cancelRequested) {
				if (run.leaseHolder === connectionId) abortRunIds.push(run.id);
				await settleRunOutcome(run, { kind: "aborted" });
			}
		}

		if (freeSlots <= 0 || mState.programs === null || mState.intentionalStop) {
			return { replaced: false, jobs: [], abortRunIds };
		}

		const programs = programsFromReport(mState.programs);
		const contract = versionOf(mState.contractVersion ?? undefined);

		for (const run of openRuns) {
			if (run.cancelRequested || run.status === "finished") continue;
			if (
				run.status !== "queued" &&
				!(
					run.status === "waiting" &&
					(run.reranPending || run.startedAt === null)
				)
			) {
				continue;
			}
			const admission = admissionOf(
				machineName,
				run.runner,
				"online",
				programs[run.runner],
			);
			if (admission.kind !== "ready") {
				await settleFailureOrAbort(
					run,
					{
						kind: "failed",
						failure: {
							reason: "machine-not-ready",
							machineName: admission.machineName,
							runner: admission.runner,
							state: admission.kind,
							...(admission.problem === undefined
								? {}
								: { problem: admission.problem }),
							hint: admission.hint,
						},
					},
					run.leaseEpoch,
				);
				continue;
			}
			if (compareVersions(contract, imagesAt) < 0) {
				const hasImages = await rooms.withRoom(run.deliveryId, async (room) => {
					const found = participantsIn(
						room.state(),
						run.agentId,
						run.triggerMessageId,
					);
					return found !== undefined && imagesOf(found.trigger).length > 0;
				});
				if (hasImages) {
					await settleFailureOrAbort(
						run,
						{
							kind: "failed",
							failure: {
								reason: "agent",
								detail: imageSentences.machine(machineName),
							},
						},
						run.leaseEpoch,
					);
				}
			}
		}

		const readyRunners = runnerOrder.filter(
			(runner) =>
				admissionOf(machineName, runner, "online", programs[runner]).kind ===
				"ready",
		);
		const ttlMs = leaseTtlForState(mState);
		const jobs: MachineJob[] = [];
		let usedChars = JSON.stringify({
			replaced: false,
			jobs: [],
			abortRunIds,
		}).length;
		const inFlightClaims = new Map<RunId, number>();
		const renewEveryMs = Math.max(50, Math.floor(ttlMs / 3));
		const batchRenewTimer = setInterval(() => {
			if (stopping || signal?.aborted || inFlightClaims.size === 0) return;
			const renewMs = now();
			const renewIso = new Date(renewMs).toISOString();
			const nextExpiryIso = new Date(renewMs + ttlMs).toISOString();
			void store.touchMachine(machineId, renewIso).catch(() => undefined);
			for (const [claimedId, claimedEpoch] of [...inFlightClaims.entries()]) {
				void store
					.renewDurableRunLease({
						runId: claimedId,
						epoch: claimedEpoch,
						leaseExpiresAt: nextExpiryIso,
						requireConnectionId: connectionId,
						expectedLeaseHolder: connectionId,
						updatedAt: renewIso,
					})
					.catch(() => undefined);
			}
		}, renewEveryMs);
		batchRenewTimer.unref();

		const releaseUndeliveredJob = async (
			candidateJob: { runId: RunId; epoch?: number },
			atMs: number,
		) => {
			const atIso = new Date(atMs).toISOString();
			inFlightClaims.delete(candidateJob.runId);
			const latest = await store.durableRun(candidateJob.runId);
			if (latest === undefined || latest.status === "finished") return;
			if (latest.cancelRequested) {
				await settleRunOutcome(latest, { kind: "aborted" });
			} else if (
				latest.leaseHolder === connectionId &&
				latest.leaseEpoch === candidateJob.epoch &&
				(latest.status === "leased" ||
					(latest.status === "waiting" &&
						!latest.reranPending &&
						latest.dispatchedAt === null))
			) {
				if (latest.status === "leased" && latest.startedAt === null) {
					await store.releaseDroppedMachineRun({
						runId: latest.id,
						epoch: latest.leaseEpoch,
						connectionId,
						updatedAt: atIso,
					});
				} else if (rerunAlreadySpent(latest)) {
					await stopRepeatedRerun(latest);
				} else if (latest.startedAt !== null) {
					await store.renewDurableRunLease({
						runId: latest.id,
						epoch: latest.leaseEpoch,
						leaseExpiresAt: null,
						status: "waiting",
						reranPending: true,
						graceSince: latest.graceSince ?? atIso,
						graceDeadline:
							latest.graceDeadline ?? new Date(atMs + graceMs).toISOString(),
						expectedLeaseHolder: connectionId,
						updatedAt: atIso,
					});
				}
			}
		};

		try {
			if (maxResponseChars === undefined) {
				const claimNowMs = now();
				const claimedList = await store.claimMachineRuns({
					machineId,
					connectionId,
					readyRunners,
					limit: freeSlots,
					nowIso: new Date(claimNowMs).toISOString(),
					leaseExpiresAtIso: new Date(claimNowMs + ttlMs).toISOString(),
				});
				for (const claimed of claimedList) {
					inFlightClaims.set(claimed.id, claimed.leaseEpoch);
				}
				for (const claimed of claimedList) {
					const startedJob = await handleClaimedMachineRun(
						claimed,
						connectionId,
						machineName,
						contract,
					);
					if (startedJob !== undefined) {
						jobs.push(startedJob);
					} else {
						inFlightClaims.delete(claimed.id);
					}
				}
			} else {
				const seenCandidates = new Set<RunId>();
				while (jobs.length < freeSlots) {
					if (signal?.aborted) break;
					const [candidate] = await store.peekClaimableMachineRuns({
						machineId,
						readyRunners,
						limit: 1,
						nowIso: new Date(now()).toISOString(),
					});
					if (candidate === undefined || seenCandidates.has(candidate.id)) {
						break;
					}
					seenCandidates.add(candidate.id);
					if (jobs.length > 0) {
						const preview = await previewMachineJobChars(
							candidate,
							candidate.startedAt !== null,
							candidate.leaseEpoch + 1,
						);
						if (
							preview !== "skip" &&
							usedChars + preview + 1 >= maxResponseChars
						) {
							break;
						}
					}
					if (signal?.aborted) break;
					const claimNowMs = now();
					const [claimed] = await store.claimMachineRuns({
						machineId,
						connectionId,
						readyRunners,
						limit: 1,
						onlyRunId: candidate.id,
						nowIso: new Date(claimNowMs).toISOString(),
						leaseExpiresAtIso: new Date(claimNowMs + ttlMs).toISOString(),
					});
					if (claimed === undefined) continue;
					inFlightClaims.set(claimed.id, claimed.leaseEpoch);
					if (signal?.aborted) {
						await releaseUndeliveredJob(
							{ runId: claimed.id, epoch: claimed.leaseEpoch },
							now(),
						);
						break;
					}
					const startedJob = await handleClaimedMachineRun(
						claimed,
						connectionId,
						machineName,
						contract,
					);
					if (startedJob !== undefined) {
						const jobChars = JSON.stringify(startedJob).length;
						usedChars += jobChars + (jobs.length > 0 ? 1 : 0);
						jobs.push(startedJob);
					} else {
						inFlightClaims.delete(claimed.id);
					}
				}
			}

			if (maxResponseChars !== undefined && jobs.length > 0) {
				if (signal?.aborted) {
					for (const candidateJob of jobs) {
						await releaseUndeliveredJob(candidateJob, now());
					}
					jobs.length = 0;
				} else {
					const dispatchMs = now();
					const dispatchIso = new Date(dispatchMs).toISOString();
					const dispatchedIds = await store.markMachineRunsDispatched({
						runs: jobs.map((job) => ({
							runId: job.runId,
							epoch: job.epoch ?? 0,
						})),
						connectionId,
						dispatchedAt: dispatchIso,
						leaseExpiresAt: new Date(dispatchMs + ttlMs).toISOString(),
					});
					for (let idx = jobs.length - 1; idx >= 0; idx -= 1) {
						const candidateJob = jobs[idx];
						if (
							candidateJob === undefined ||
							dispatchedIds.has(candidateJob.runId)
						) {
							continue;
						}
						jobs.splice(idx, 1);
						await releaseUndeliveredJob(candidateJob, dispatchMs);
					}
					if (signal?.aborted && jobs.length > 0) {
						for (const candidateJob of jobs) {
							await releaseUndeliveredJob(candidateJob, now());
						}
						jobs.length = 0;
					}
				}
			}
		} finally {
			clearInterval(batchRenewTimer);
		}

		if (jobs.length === 0) {
			const latestState = await store.machineState(machineId);
			if (latestState === undefined) return null;
			if (latestState.connectionId !== connectionId) {
				if (latestState.connectionId !== null) {
					return { replaced: true, jobs: [], abortRunIds: [] };
				}
				if (latestState.intentionalStop) {
					return { replaced: true, jobs: [], abortRunIds: [] };
				}
			}
		}

		const remaining = await store.durableRunsOfMachine(machineId);
		if (
			remaining.every(
				(run) => run.status !== "waiting" && run.status !== "settling",
			)
		) {
			await store.clearMachineGrace(machineId, connectionId);
		}

		return { replaced: false, jobs, abortRunIds };
	};

	let reconciling: Promise<void> | undefined;

	const reconcileOnce = (): Promise<void> => {
		if (!enableControl || stopping) return Promise.resolve();
		if (reconciling !== undefined) return reconciling;
		const work = (async () => {
			await drainOutboxOnce();
			const nowMs = now();
			const nowIso = new Date(nowMs).toISOString();

			const expiredLeases = await store.expiredLeasedRuns(nowIso, 32);
			for (const run of expiredLeases) {
				if (stopping) break;
				if (run.cancelRequested) {
					await settleRunOutcome(run, { kind: "aborted" });
					continue;
				}
				if (run.hostKind === "server") {
					if (
						run.leaseHolder === eventStream.nodeId &&
						activeServerControllers.has(run.id)
					) {
						await store.renewDurableRunLease({
							runId: run.id,
							epoch: run.leaseEpoch,
							leaseExpiresAt: new Date(nowMs + serverLeaseTtlMs).toISOString(),
							updatedAt: nowIso,
						});
						continue;
					}
					await settleFailureOrAbort(
						run,
						{ kind: "failed", failure: { reason: "server-restarted" } },
						run.leaseEpoch,
						{ kind: "lease", at: nowIso },
					);
					continue;
				}
				if (run.machineId === null) continue;
				const mState = await store.machineState(run.machineId);
				const mName = run.machineName ?? mState?.name ?? "这台机器";
				if (mState === undefined) {
					await settleFailureOrAbort(
						run,
						{
							kind: "failed",
							failure: { reason: "machine-revoked", machineName: mName },
						},
						run.leaseEpoch,
						{ kind: "lease", at: nowIso },
					);
					continue;
				}
				const isPullConsumer = isPullConsumerState(mState);
				const staleAfterMs = isPullConsumer
					? machineLeaseTtlMs
					: legacyLeaseTtlMs;
				const seenMs =
					mState.lastSeenAt === null ? nowMs : Date.parse(mState.lastSeenAt);
				if (
					mState.connectionId !== null &&
					mState.connectionId === run.leaseHolder &&
					((activePulls.get(mState.connectionId) ?? 0) > 0 ||
						(!isPullConsumer && nowMs - seenMs < legacyLeaseTtlMs))
				) {
					await store.renewDurableRunLease({
						runId: run.id,
						epoch: run.leaseEpoch,
						leaseExpiresAt: new Date(nowMs + staleAfterMs).toISOString(),
						expectedLeaseHolder: run.leaseHolder ?? undefined,
						updatedAt: nowIso,
						ifLeaseExpiredAt: nowIso,
					});
					continue;
				}
				const deadlineMs = seenMs + graceMs;
				if (
					mState.connectionId !== null &&
					mState.lastSeenAt !== null &&
					nowMs - seenMs >= staleAfterMs
				) {
					await store.disconnectMachineSession({
						id: run.machineId,
						connectionId: mState.connectionId,
						at: nowIso,
						graceMs,
					});
				}
				if (nowMs >= deadlineMs) {
					await settleFailureOrAbort(
						run,
						{
							kind: "failed",
							failure: { reason: "machine-disconnected", machineName: mName },
						},
						run.leaseEpoch,
						{ kind: "lease", at: nowIso },
					);
					continue;
				}
				const sinceIso = new Date(Math.min(nowMs, seenMs)).toISOString();
				const deadlineIso = new Date(deadlineMs).toISOString();
				const undeliveredPull =
					isPullConsumer && run.leaseEpoch > 0 && run.dispatchedAt === null;
				if (undeliveredPull && rerunAlreadySpent(run)) {
					await stopRepeatedRerun(run);
					continue;
				}
				const updated = await store.renewDurableRunLease({
					runId: run.id,
					epoch: run.leaseEpoch,
					...(undeliveredPull
						? { reranPending: true, requireUndispatched: true }
						: {}),
					leaseExpiresAt: null,
					status: "waiting",
					graceSince: run.graceSince ?? sinceIso,
					graceDeadline: run.graceDeadline ?? deadlineIso,
					expectedLeaseHolder: run.leaseHolder ?? undefined,
					ifLeaseExpiredAt: nowIso,
					updatedAt: nowIso,
				});
				if (updated !== undefined) {
					await store.noteMachineGrace(run.machineId, deadlineIso, nowIso);
					await rooms.withRoom(run.deliveryId, (room) =>
						room.append((state) => {
							const r = state.runs.get(run.id);
							if (
								r === undefined ||
								r.status.kind === "waiting" ||
								r.status.kind === "finished"
							) {
								return [];
							}
							return [
								{
									kind: "run.waiting",
									runId: run.id,
									since: updated.graceSince ?? sinceIso,
									deadline: updated.graceDeadline ?? deadlineIso,
								},
							];
						}),
					);
					if (undeliveredPull) {
						await eventStream.publishControl({
							kind: "run.wakeup",
							hostKind: "machine",
							machineId: run.machineId,
						});
					}
				}
			}

			const expiredWaiting = await store.expiredWaitingRuns(nowIso, 32);
			for (const run of expiredWaiting) {
				if (stopping) break;
				if (run.cancelRequested) {
					await settleRunOutcome(run, { kind: "aborted" });
					continue;
				}
				const mName = run.machineName ?? "这台机器";
				const failure: RunFailure =
					run.startedAt === null
						? { reason: "machine-offline", machineName: mName }
						: { reason: "machine-disconnected", machineName: mName };
				await settleFailureOrAbort(
					run,
					{ kind: "failed", failure },
					run.leaseEpoch,
					{ kind: "grace", at: nowIso },
				);
				if (run.machineId !== null) {
					const mState = await store.machineState(run.machineId);
					if (
						mState?.graceUntil !== null &&
						mState?.graceUntil !== undefined &&
						Date.parse(mState.graceUntil) <= nowMs
					) {
						await store.clearMachineGrace(run.machineId);
					}
				}
			}

			const unsettled = await store.unfinishedDurableRuns();
			for (const run of unsettled) {
				if (stopping) break;
				if (run.cancelRequested) {
					await settleRunOutcome(run, { kind: "aborted" });
					continue;
				}
				if (
					run.hostKind === "machine" &&
					run.status === "queued" &&
					run.graceDeadline === null &&
					run.machineId !== null
				) {
					const mState = await store.machineState(run.machineId);
					const mName = run.machineName ?? mState?.name ?? "这台机器";
					if (mState === undefined) {
						await settleFailureOrAbort(
							run,
							{
								kind: "failed",
								failure: { reason: "machine-revoked", machineName: mName },
							},
							run.leaseEpoch,
						);
						continue;
					}
					if (!isStateOnline(mState, nowMs)) {
						const deadlineMs = graceDeadlineMsOf(mState);
						if (deadlineMs > nowMs) {
							const deadlineIso = new Date(deadlineMs).toISOString();
							const moved = await store.renewDurableRunLease({
								runId: run.id,
								epoch: run.leaseEpoch,
								leaseExpiresAt: null,
								status: "waiting",
								graceSince: nowIso,
								graceDeadline: deadlineIso,
								updatedAt: nowIso,
							});
							if (moved !== undefined) {
								await rooms.withRoom(run.deliveryId, (room) =>
									room.append((state) =>
										state.runs.get(run.id)?.status.kind === "queued"
											? [
													{
														kind: "run.waiting",
														runId: run.id,
														since: nowIso,
														deadline: deadlineIso,
													},
												]
											: [],
									),
								);
							}
						} else {
							await settleFailureOrAbort(
								run,
								{
									kind: "failed",
									failure: { reason: "machine-offline", machineName: mName },
								},
								run.leaseEpoch,
							);
						}
					}
					continue;
				}
				if (run.status !== "settling") continue;
				if (run.graceDeadline !== null) {
					if (Date.parse(run.graceDeadline) > nowMs) continue;
				} else if (
					run.leaseExpiresAt === null ||
					Date.parse(run.leaseExpiresAt) > nowMs
				) {
					continue;
				} else if (run.machineId !== null) {
					const mState = await store.machineState(run.machineId);
					const deadlineMs = graceDeadlineMsOf(mState);
					if (deadlineMs > nowMs) {
						await store.renewDurableRunLease({
							runId: run.id,
							epoch: run.leaseEpoch,
							leaseExpiresAt: null,
							status: "settling",
							graceDeadline: new Date(deadlineMs).toISOString(),
							updatedAt: nowIso,
						});
						continue;
					}
				}
				await settleFailureOrAbort(
					run,
					{
						kind: "failed",
						failure: {
							reason: "machine-disconnected",
							machineName: run.machineName ?? "这台机器",
						},
					},
					run.leaseEpoch,
					{ kind: "settling", at: nowIso },
				);
			}

			const expiredClaims = await store.expiredImageClaims(nowIso, 16);
			for (const claim of expiredClaims) {
				if (stopping) break;
				const deletedKey = await store.deleteExpiredImageClaim(
					claim.deliveryId,
					claim.id,
					nowIso,
				);
				if (deletedKey === undefined) continue;
				await objectStore.deleteObject(deletedKey).catch(() => undefined);
				const stagingKey = objectStore.stagingKey(claim.deliveryId, claim.id);
				if (deletedKey !== stagingKey) {
					await objectStore.deleteObject(stagingKey).catch(() => undefined);
				}
			}

			const unpromoted = await store.unpromotedCommittedImageClaims(16);
			for (const claim of unpromoted) {
				if (stopping) break;
				const committedKey = objectStore.committedKey(
					claim.deliveryId,
					claim.id,
				);
				if (await objectStore.copyObject(claim.objectKey, committedKey)) {
					await store.updateImageClaimObjectKey(
						claim.deliveryId,
						claim.id,
						committedKey,
					);
					await objectStore
						.deleteObject(claim.objectKey)
						.catch(() => undefined);
				}
			}
		})().finally(() => {
			reconciling = undefined;
		});
		reconciling = work;
		return work;
	};

	const pumpLegacyStream = (connectionId: MachineConnectionId) => {
		const entry = legacyStreams.get(connectionId);
		if (entry === undefined || entry.stopPump.signal.aborted || stopping)
			return;
		void claimReadyMachineJobsOnce(
			entry.machineId,
			entry.machineName,
			connectionId,
			8,
		)
			.then((pulled) => {
				if (pulled === null || entry.stopPump.signal.aborted) return;
				if (pulled.replaced) {
					entry.connection.send({ kind: "replaced" });
					entry.connection.close();
					return;
				}
				for (const runId of pulled.abortRunIds) {
					entry.connection.send({ kind: "cancel", runId });
				}
				for (const job of pulled.jobs) {
					entry.connection.send({ kind: "job", job });
				}
			})
			.catch(() => undefined);
	};

	const unsubscribeControl = eventStream.onControl((signal) => {
		switch (signal.kind) {
			case "outbox.wakeup":
				void drainOutboxOnce().then(() => {
					if (enableWorker) pumpServerWorker();
				});
				return;
			case "run.wakeup":
				if (signal.hostKind === "server" && enableWorker) {
					pumpServerWorker();
				} else if (signal.hostKind === "machine" && signal.machineId !== null) {
					for (const [connId, stream] of legacyStreams) {
						if (stream.machineId === signal.machineId) pumpLegacyStream(connId);
					}
				}
				return;
			case "run.cancel":
				activeServerControllers.get(signal.runId)?.abort();
				if (signal.machineId !== null) {
					for (const stream of legacyStreams.values()) {
						if (stream.machineId === signal.machineId) {
							stream.connection.send({ kind: "cancel", runId: signal.runId });
						}
					}
				}
				return;
			case "machine.replaced": {
				const old = legacyStreams.get(signal.connectionId);
				if (old !== undefined) {
					legacyStreams.delete(signal.connectionId);
					old.stopPump.abort();
					old.connection.send({ kind: "replaced" });
					old.connection.close();
				}
				return;
			}
			case "machine.revoked":
				for (const [connId, stream] of [...legacyStreams.entries()]) {
					if (stream.machineId === signal.machineId) {
						legacyStreams.delete(connId);
						stream.stopPump.abort();
						stream.connection.abort();
					}
				}
				return;
			case "machine.wakeup":
			case "sessions.revoked":
				return;
			default: {
				const _exhaustive: never = signal;
				return _exhaustive;
			}
		}
	});

	const sweepTimer = setInterval(() => {
		if (enableControl) {
			void reconcileOnce().catch((error: unknown) => {
				log.error("coordinator.reconcile_failed", { error });
			});
			if (enableWorker) pumpServerWorker();
		} else if (enableWorker) {
			void drainOutboxOnce()
				.then(() => {
					pumpServerWorker();
				})
				.catch((error: unknown) => {
					log.error("coordinator.outbox_failed", { error });
				});
		}
	}, sweepMs);
	sweepTimer.unref();

	void drainOutboxOnce().then(() => {
		if (enableWorker) pumpServerWorker();
	});

	const adoptRecoveredOnBoot = async () => {
		if (!enableControl) return;
		for (const grace of rooms.graces) {
			await store.noteMachineGrace(
				grace.machineId,
				grace.deadline,
				new Date(now()).toISOString(),
			);
		}
		for (const { room, run } of rooms.recoveries) {
			const state = room.state();
			const existingRun = state.runs.get(run.id);
			const member = state.members.find((m) => m.id === run.agentId);
			if (
				existingRun === undefined ||
				member?.kind !== "agent" ||
				member.agent.host.kind !== "machine"
			) {
				continue;
			}
			const nowIso = new Date(now()).toISOString();
			await store.insertDurableRun({
				id: run.id,
				deliveryId: room.delivery.id,
				agentId: run.agentId,
				triggerMessageId: run.triggerMessageId,
				hostKind: "machine",
				machineId: member.agent.host.machineId,
				machineName: member.agent.host.machineName,
				runner: member.agent.runner,
				thinking: run.thinking,
				nextBatch: existingRun.nextBatch,
				stepCount: existingRun.steps.length,
				createdAt: existingRun.queuedAt,
			});
			const durable = await store.durableRun(run.id);
			if (durable !== undefined && existingRun.status.kind === "waiting") {
				const wasStarted = existingRun.status.startedAt !== null;
				await store.renewDurableRunLease({
					runId: run.id,
					epoch: durable.leaseEpoch,
					leaseHolder: "adopted",
					leaseExpiresAt: null,
					status: "waiting",
					reranPending: false,
					graceSince: existingRun.status.since,
					graceDeadline: existingRun.status.deadline,
					updatedAt: nowIso,
				});
				if (wasStarted && existingRun.status.startedAt !== null) {
					await store.updateDurableRunStart({
						runId: run.id,
						epoch: durable.leaseEpoch,
						startedAt: existingRun.status.startedAt,
						seenContext: snapshotContext(state),
						preserveGrace: true,
						updatedAt: nowIso,
					});
				}
			}
		}
		const unfinished = await store.unfinishedDurableRuns();
		for (const run of unfinished) {
			const room = await rooms.activate(run.deliveryId);
			if (
				room === undefined ||
				room.state().runs.get(run.id)?.status.kind === "finished"
			) {
				await store.settleDurableRun({
					runId: run.id,
					updatedAt: new Date(now()).toISOString(),
				});
			}
		}
	};
	const bootReady = adoptRecoveredOnBoot().then(() =>
		drainOutboxOnce().then(() => {
			if (enableWorker) pumpServerWorker();
		}),
	);

	return {
		machineLeaseTtlMs,
		graceWindowMs: graceMs,
		ready: () => bootReady,
		kickOutbox: () => {
			void drainOutboxOnce().then(() => {
				if (enableWorker) pumpServerWorker();
			});
			void eventStream.publishControl({ kind: "outbox.wakeup" });
		},
		drainOutboxOnce,
		reconcileOnce,
		cancelRun: async (deliveryId, runId) => {
			const nowIso = new Date(now()).toISOString();
			const updated = await store.requestDurableRunCancel(runId, nowIso);
			if (updated === undefined) {
				const existing = await store.durableRun(runId);
				if (existing?.status === "finished") return;
				let cancelMachineId: MachineId | null = null;
				let shouldPublishCancel = false;
				await rooms.withRoom(deliveryId, (room) =>
					room.transaction(async () => {
						const state = room.state();
						const r = state.runs.get(runId);
						if (r === undefined || r.status.kind === "finished") return;
						const member = state.members.find((m) => m.id === r.agentId);
						const agent = member?.kind === "agent" ? member.agent : undefined;
						const hostKind = agent?.host.kind ?? "server";
						const machineId =
							agent?.host.kind === "machine" ? agent.host.machineId : null;
						const machineName =
							agent?.host.kind === "machine" ? agent.host.machineName : null;
						cancelMachineId = machineId;
						await store.tombstoneDurableRunCancel(
							{
								id: r.id,
								deliveryId,
								agentId: r.agentId,
								triggerMessageId: r.triggerMessageId,
								hostKind,
								machineId,
								machineName,
								runner: agent?.runner ?? "claude-code",
								thinking: r.thinking,
								nextBatch: r.nextBatch,
								stepCount: r.steps.length,
								createdAt: r.queuedAt,
							},
							nowIso,
						);
						const after = await store.durableRun(runId);
						if (after?.cancelRequested) {
							shouldPublishCancel = true;
							if (after.status === "finished") {
								await room.append(finishRun(state, r, { kind: "aborted" }));
							}
						}
					}),
				);
				if (shouldPublishCancel) {
					activeServerControllers.get(runId)?.abort();
					await eventStream.publishControl({
						kind: "run.cancel",
						runId,
						machineId: cancelMachineId,
					});
				}
				return;
			}
			if (
				updated.status === "queued" ||
				updated.status === "waiting" ||
				updated.status === "settling"
			) {
				await settleRunOutcome(updated, { kind: "aborted" });
			}
			activeServerControllers.get(runId)?.abort();
			await eventStream.publishControl({
				kind: "run.cancel",
				runId,
				machineId: updated.machineId,
			});
		},
		machineView,
		isMachineOnline: async (machineId) =>
			isStateOnline(await store.machineState(machineId)),
		isMachineMentionable: async (machineId) => {
			const state = await store.machineState(machineId);
			return !isStateOnline(state) && isWithinGrace(state);
		},
		machineContract: async (machineId) => {
			const state = await store.machineState(machineId);
			if (!isStateOnline(state) || state?.contractVersion === null) {
				return undefined;
			}
			return versionOf(state?.contractVersion);
		},
		machineAdmission: async (machineId, machineName, runner) => {
			const state = await store.machineState(machineId);
			if (state === undefined) {
				return admissionOf(
					machineName,
					runner,
					"revoked",
					offlinePrograms()[runner],
					false,
				);
			}
			const view = machineView(state);
			return admissionOf(
				machineName,
				runner,
				view.online ? "online" : "offline",
				view.programs[runner],
				!view.online && isWithinGrace(state),
			);
		},
		heartbeatMachine: async (machineId, body) => {
			const nowMs = now();
			const nowIso = new Date(nowMs).toISOString();
			const preState = await store.machineState(machineId);
			if (preState === undefined) return undefined;
			const previousSeenMs =
				preState.lastSeenAt === null ? nowMs : Date.parse(preState.lastSeenAt);

			const beat = await store.heartbeatMachine({
				id: machineId,
				connectionId: body.connectionId,
				register: body.register,
				contractVersion: body.contractVersion,
				programs: body.programs,
				mounts: body.mounts,
				at: nowIso,
			});
			if (beat === null) return undefined;
			if (beat.replaced) {
				return {
					replaced: true,
					hurry: false,
					leaseTtlMs: machineLeaseTtlMs,
					keepRunIds: [],
					abortRunIds: [],
				};
			}
			if (beat.expired === true) {
				return {
					replaced: false,
					sessionExpired: true,
					hurry: false,
					leaseTtlMs: machineLeaseTtlMs,
					keepRunIds: [],
					abortRunIds: [],
				};
			}
			if (beat.previousConnectionId !== null) {
				await eventStream.publishControl({
					kind: "machine.replaced",
					machineId,
					connectionId: beat.previousConnectionId,
				});
			}

			if (body.programs !== undefined) {
				await drainOutboxOnce();
			}
			const reportedById = new Map(
				body.runs.map((entry) => [entry.runId, entry]),
			);
			const serverRuns = await store.durableRunsOfMachine(machineId);
			const keepRunIds: RunId[] = [];
			const abortRunIds: RunId[] = [];

			for (const report of body.runs) {
				const run = serverRuns.find((item) => item.id === report.runId);
				if (
					run === undefined ||
					run.status === "finished" ||
					run.cancelRequested ||
					(run.leaseEpoch > 0 && run.leaseEpoch !== report.epoch)
				) {
					abortRunIds.push(report.runId);
					if (run?.cancelRequested) {
						await settleRunOutcome(run, { kind: "aborted" });
					}
					continue;
				}
				if (report.phase === "exited") {
					const settlingDeadline =
						run.graceDeadline ??
						preState.graceUntil ??
						(body.register === true
							? new Date(nowMs + graceMs).toISOString()
							: null);
					const settledHold = await store.renewDurableRunLease({
						runId: run.id,
						epoch: run.leaseEpoch,
						leaseHolder: body.connectionId,
						leaseExpiresAt: new Date(nowMs + machineLeaseTtlMs).toISOString(),
						status: "settling",
						reranPending: false,
						graceDeadline: settlingDeadline,
						requireConnectionId: body.connectionId,
						updatedAt: nowIso,
					});
					if (settledHold === undefined) {
						const latestRun = await store.durableRun(run.id);
						if (
							latestRun === undefined ||
							latestRun.status === "finished" ||
							latestRun.cancelRequested ||
							(latestRun.leaseEpoch > 0 &&
								latestRun.leaseEpoch !== report.epoch)
						) {
							abortRunIds.push(report.runId);
							if (latestRun?.cancelRequested) {
								await settleRunOutcome(latestRun, { kind: "aborted" });
							}
							continue;
						}
						const currentMachine = await store.machineState(machineId);
						if (currentMachine === undefined) return undefined;
						if (currentMachine.connectionId !== body.connectionId) {
							if (
								currentMachine.connectionId === null &&
								!currentMachine.intentionalStop
							) {
								return {
									replaced: false,
									sessionExpired: true,
									hurry: false,
									leaseTtlMs: machineLeaseTtlMs,
									keepRunIds: [],
									abortRunIds: [],
								};
							}
							return {
								replaced: true,
								hurry: false,
								leaseTtlMs: machineLeaseTtlMs,
								keepRunIds: [],
								abortRunIds: [],
							};
						}
						continue;
					}
					keepRunIds.push(run.id);
					continue;
				}
				const wasWaiting = run.status === "waiting";
				const sinceMs =
					run.graceSince === null ? previousSeenMs : Date.parse(run.graceSince);
				const renewedAlive = await store.renewDurableRunLease({
					runId: run.id,
					epoch: run.leaseEpoch,
					leaseHolder: body.connectionId,
					leaseExpiresAt: new Date(nowMs + machineLeaseTtlMs).toISOString(),
					status: "leased",
					reranPending: false,
					graceSince: null,
					graceDeadline: null,
					requireConnectionId: body.connectionId,
					updatedAt: nowIso,
				});
				if (renewedAlive === undefined) {
					const latestRun = await store.durableRun(run.id);
					if (
						latestRun === undefined ||
						latestRun.status === "finished" ||
						latestRun.cancelRequested ||
						(latestRun.leaseEpoch > 0 && latestRun.leaseEpoch !== report.epoch)
					) {
						abortRunIds.push(report.runId);
						if (latestRun?.cancelRequested) {
							await settleRunOutcome(latestRun, { kind: "aborted" });
						}
						continue;
					}
					const currentMachine = await store.machineState(machineId);
					if (currentMachine === undefined) return undefined;
					if (currentMachine.connectionId !== body.connectionId) {
						if (
							currentMachine.connectionId === null &&
							!currentMachine.intentionalStop
						) {
							return {
								replaced: false,
								sessionExpired: true,
								hurry: false,
								leaseTtlMs: machineLeaseTtlMs,
								keepRunIds: [],
								abortRunIds: [],
							};
						}
						return {
							replaced: true,
							hurry: false,
							leaseTtlMs: machineLeaseTtlMs,
							keepRunIds: [],
							abortRunIds: [],
						};
					}
					continue;
				}
				keepRunIds.push(run.id);
				if (wasWaiting) {
					const interruptedMs = Math.max(0, nowMs - sinceMs);
					await rooms.withRoom(run.deliveryId, (room) =>
						room.append((state) => {
							const existing = state.runs.get(run.id);
							if (
								existing === undefined ||
								existing.status.kind === "finished"
							) {
								return [];
							}
							return [
								{ kind: "run.recovering", runId: run.id },
								{
									kind: "run.resumed",
									runId: run.id,
									interruptedMs,
									reran: false,
								},
							];
						}),
					);
				}
			}

			const heldState = await store.machineState(machineId);
			if (heldState !== undefined && isPullConsumerState(heldState)) {
				const holdMs = Math.floor((machineLeaseTtlMs * 2) / 3);
				for (const run of serverRuns) {
					if (
						reportedById.has(run.id) ||
						run.status !== "leased" ||
						run.leaseHolder !== body.connectionId ||
						run.startedAt === null ||
						run.dispatchedAt === null ||
						nowMs - Date.parse(run.dispatchedAt) < holdMs
					) {
						continue;
					}
					if (rerunAlreadySpent(run)) {
						await stopRepeatedRerun(run);
					} else {
						await store.releaseDroppedMachineRun({
							runId: run.id,
							epoch: run.leaseEpoch,
							connectionId: body.connectionId,
							updatedAt: nowIso,
						});
					}
				}
			}

			if (body.register === true || body.programs !== undefined) {
				for (const run of serverRuns) {
					if (reportedById.has(run.id) || run.status === "finished") continue;
					if (run.cancelRequested) {
						await settleRunOutcome(run, { kind: "aborted" });
						continue;
					}
					const mName = run.machineName ?? "这台机器";
					if (
						run.graceDeadline !== null &&
						Date.parse(run.graceDeadline) <= nowMs
					) {
						if (run.status === "settling") {
							const settled = await settleRunOutcome(
								run,
								{
									kind: "failed",
									failure: {
										reason: "machine-disconnected",
										machineName: mName,
									},
								},
								run.leaseEpoch,
								{ kind: "settling", at: nowIso },
								{ requireUncancelled: true },
							);
							if (!settled) {
								const latest = await store.durableRun(run.id);
								if (
									latest !== undefined &&
									latest.status !== "finished" &&
									latest.cancelRequested
								) {
									await settleRunOutcome(latest, { kind: "aborted" });
								}
							}
						} else if (run.status === "waiting" || run.status === "queued") {
							const failure: RunFailure =
								run.startedAt === null
									? { reason: "machine-offline", machineName: mName }
									: { reason: "machine-disconnected", machineName: mName };
							const settled = await settleRunOutcome(
								run,
								{ kind: "failed", failure },
								run.leaseEpoch,
								{ kind: "grace", at: nowIso },
								{ requireUncancelled: true },
							);
							if (!settled) {
								const latest = await store.durableRun(run.id);
								if (
									latest !== undefined &&
									latest.status !== "finished" &&
									latest.cancelRequested
								) {
									await settleRunOutcome(latest, { kind: "aborted" });
								}
							}
						}
						continue;
					}
					if (
						run.startedAt !== null &&
						run.leaseHolder !== body.connectionId &&
						run.status !== "settling"
					) {
						if (rerunAlreadySpent(run)) {
							await stopRepeatedRerun(run);
							continue;
						}
						const sinceIso =
							run.graceSince ?? new Date(previousSeenMs).toISOString();
						const deadlineIso =
							run.graceDeadline ??
							new Date(previousSeenMs + graceMs).toISOString();
						if (Date.parse(deadlineIso) <= nowMs) {
							const settled = await settleRunOutcome(
								run,
								{
									kind: "failed",
									failure: {
										reason: "machine-disconnected",
										machineName: mName,
									},
								},
								run.leaseEpoch,
								undefined,
								{ requireUncancelled: true },
							);
							if (!settled) {
								const latest = await store.durableRun(run.id);
								if (
									latest !== undefined &&
									latest.status !== "finished" &&
									latest.cancelRequested
								) {
									await settleRunOutcome(latest, { kind: "aborted" });
								}
							}
							continue;
						}
						const markedRerun = await store.renewDurableRunLease({
							runId: run.id,
							epoch: run.leaseEpoch,
							leaseHolder: body.connectionId,
							leaseExpiresAt: null,
							status: "waiting",
							reranPending: true,
							graceSince: sinceIso,
							graceDeadline: deadlineIso,
							requireConnectionId: body.connectionId,
							updatedAt: nowIso,
						});
						if (markedRerun === undefined) {
							const currentMachine = await store.machineState(machineId);
							if (currentMachine === undefined) return undefined;
							if (currentMachine.connectionId !== body.connectionId) {
								if (
									currentMachine.connectionId === null &&
									!currentMachine.intentionalStop
								) {
									return {
										replaced: false,
										sessionExpired: true,
										hurry: false,
										leaseTtlMs: machineLeaseTtlMs,
										keepRunIds: [],
										abortRunIds: [],
									};
								}
								return {
									replaced: true,
									hurry: false,
									leaseTtlMs: machineLeaseTtlMs,
									keepRunIds: [],
									abortRunIds: [],
								};
							}
						}
					}
				}
			}

			const requeuedSyncs =
				body.register === true
					? await store.requeueRunningWorkspaceSyncs(machineId, nowIso)
					: 0;

			if (
				(body.programs !== undefined && serverRuns.length > 0) ||
				requeuedSyncs > 0
			) {
				await eventStream.publishControl({
					kind: "run.wakeup",
					hostKind: "machine",
					machineId,
				});
			}

			return {
				replaced: false,
				hurry: beat.hurry,
				leaseTtlMs: machineLeaseTtlMs,
				keepRunIds,
				abortRunIds,
			};
		},
		pullMachineJobs: async (machineId, machineName, body, options) => {
			if (stopping || options?.serverClosing?.aborted) {
				return { replaced: false, jobs: [], abortRunIds: [], syncTasks: [] };
			}
			const syncStaleMs = Math.max(30_000, graceMs);
			const claimMachineSyncTasksOnce = async (
				nowIso: string,
			): Promise<MachineSyncTask[]> => {
				const staleBeforeIso = new Date(
					Date.parse(nowIso) - syncStaleMs,
				).toISOString();
				const claimed = await store.claimPendingWorkspaceSyncs(
					machineId,
					nowIso,
					staleBeforeIso,
				);
				if (claimed.length === 0) return [];
				const tasks: MachineSyncTask[] = [];
				for (const sync of claimed) {
					const ws = await store.workspace(sync.workspaceId);
					if (ws === undefined || ws.machineId !== machineId) {
						await store.completeWorkspaceSync({
							syncId: sync.id,
							machineId,
							ok: false,
							error: "Workspace no longer belongs to this machine.",
							updatedAt: nowIso,
						});
						continue;
					}
					const artifacts = (await store.latestRoomArtifacts(sync.deliveryId))
						.slice(0, inlineJobArtifactsLimit)
						.map(artifactRowToJobInput);
					tasks.push({
						syncId: sync.id,
						workspaceId: ws.id,
						deliveryId: sync.deliveryId,
						backing: ws.backing,
						direction: sync.direction,
						remoteRevision: ws.remoteRevision,
						artifacts,
					});
				}
				return tasks;
			};
			const releaseClaimedSyncTasks = async (
				tasks: readonly MachineSyncTask[],
			) => {
				if (tasks.length === 0) return;
				await store.releaseWorkspaceSyncs(
					machineId,
					tasks.map((task) => task.syncId),
					new Date(now()).toISOString(),
				);
			};
			const signal = options?.signal;
			const serverClosing = options?.serverClosing;
			const trackDb = <T>(work: () => Promise<T>): Promise<T> => {
				const p = work();
				activeControlWork.add(p);
				return p.finally(() => activeControlWork.delete(p));
			};
			const disconnectOnClientAbort = async () => {
				if (!stopping && !serverClosing?.aborted) {
					const nowDisconnectMs = now();
					const nowIso = new Date(nowDisconnectMs).toISOString();
					const disconnected = await store.disconnectMachineSession({
						id: machineId,
						connectionId: body.connectionId,
						at: nowIso,
						graceMs,
						anchorAtDisconnect: true,
					});
					if (
						disconnected !== undefined &&
						!disconnected.intentional &&
						disconnected.graceUntil !== null
					) {
						const deadlineIso = disconnected.graceUntil;
						const openRuns = await store.durableRunsOfMachine(machineId);
						for (const run of openRuns) {
							if (run.leaseHolder !== body.connectionId) continue;
							if (run.status === "leased") {
								const sinceIso = run.graceSince ?? nowIso;
								const runDeadline = run.graceDeadline ?? deadlineIso;
								const moved = await store.renewDurableRunLease({
									runId: run.id,
									epoch: run.leaseEpoch,
									leaseExpiresAt: null,
									status: "waiting",
									graceSince: sinceIso,
									graceDeadline: runDeadline,
									expectedLeaseHolder: body.connectionId,
									updatedAt: nowIso,
								});
								if (moved !== undefined) {
									await rooms.withRoom(run.deliveryId, (room) =>
										room.append((state) => {
											const r = state.runs.get(run.id);
											if (
												r === undefined ||
												r.status.kind === "waiting" ||
												r.status.kind === "finished"
											) {
												return [];
											}
											return [
												{
													kind: "run.waiting",
													runId: run.id,
													since: sinceIso,
													deadline: runDeadline,
												},
											];
										}),
									);
								}
							} else if (
								run.status === "settling" &&
								run.graceDeadline === null
							) {
								await store.renewDurableRunLease({
									runId: run.id,
									epoch: run.leaseEpoch,
									leaseExpiresAt: null,
									status: "settling",
									graceSince: run.graceSince ?? nowIso,
									graceDeadline: deadlineIso,
									expectedLeaseHolder: body.connectionId,
									updatedAt: nowIso,
								});
							}
						}
					}
				}
			};
			const combinedSignal =
				signal !== undefined && serverClosing !== undefined
					? AbortSignal.any([signal, serverClosing])
					: (signal ?? serverClosing);
			let releasedPull = true;
			const releasePull = () => {
				if (releasedPull) return;
				releasedPull = true;
				const remaining = (activePulls.get(body.connectionId) ?? 1) - 1;
				if (remaining <= 0) {
					activePulls.delete(body.connectionId);
				} else {
					activePulls.set(body.connectionId, remaining);
				}
			};
			if (!combinedSignal?.aborted) {
				releasedPull = false;
				activePulls.set(
					body.connectionId,
					(activePulls.get(body.connectionId) ?? 0) + 1,
				);
				signal?.addEventListener("abort", releasePull, { once: true });
			}
			const matchesWakeup = (sig: ControlSignal) =>
				(sig.kind === "run.wakeup" &&
					sig.hostKind === "machine" &&
					sig.machineId === machineId) ||
				(sig.kind === "run.cancel" && sig.machineId === machineId) ||
				(sig.kind === "machine.replaced" && sig.machineId === machineId) ||
				(sig.kind === "machine.revoked" && sig.machineId === machineId) ||
				sig.kind === "outbox.wakeup";
			let earlyWoke = false;
			const offEarly =
				body.waitMs > 0
					? eventStream.onControl((sig) => {
							if (matchesWakeup(sig)) earlyWoke = true;
						})
					: () => {};
			try {
				const first = await trackDb(async () => {
					await drainOutboxOnce();
					const pulled = await claimReadyMachineJobsOnce(
						machineId,
						machineName,
						body.connectionId,
						body.freeSlots,
						maxPullBatchChars,
						signal,
					);
					if (pulled === null) return null;
					if (pulled.replaced || signal?.aborted) {
						return { ...pulled, syncTasks: [] as MachineSyncTask[] };
					}
					const syncTasks = await claimMachineSyncTasksOnce(
						new Date(now()).toISOString(),
					);
					return { ...pulled, syncTasks };
				});
				if (first === null) {
					offEarly();
					return undefined;
				}
				if (first.replaced) {
					offEarly();
					return first;
				}
				if (signal?.aborted) {
					offEarly();
					await trackDb(() => releaseClaimedSyncTasks(first.syncTasks));
					if (
						!stopping &&
						!serverClosing?.aborted &&
						(activePulls.get(body.connectionId) ?? 0) === 0
					) {
						await trackDb(disconnectOnClientAbort);
					}
					return { replaced: false, jobs: [], abortRunIds: [], syncTasks: [] };
				}
				if (
					first.jobs.length > 0 ||
					first.abortRunIds.length > 0 ||
					first.syncTasks.length > 0 ||
					body.waitMs <= 0
				) {
					offEarly();
					return first;
				}
				let woke = earlyWoke;
				offEarly();
				if (!woke) {
					woke = await eventStream.waitForSignal(
						matchesWakeup,
						body.waitMs,
						combinedSignal,
					);
				}
				if (stopping || serverClosing?.aborted) {
					return { replaced: false, jobs: [], abortRunIds: [], syncTasks: [] };
				}
				if (signal?.aborted) {
					if ((activePulls.get(body.connectionId) ?? 0) === 0) {
						await trackDb(disconnectOnClientAbort);
					}
					return { replaced: false, jobs: [], abortRunIds: [], syncTasks: [] };
				}
				if (!woke && body.freeSlots <= 0) {
					return trackDb(async () => {
						const postWait = await store.machineState(machineId);
						if (postWait === undefined) return undefined;
						if (
							postWait.connectionId !== null &&
							postWait.connectionId !== body.connectionId
						) {
							return {
								replaced: true,
								jobs: [],
								abortRunIds: [],
								syncTasks: [],
							};
						}
						const syncTasks = await claimMachineSyncTasksOnce(
							new Date(now()).toISOString(),
						);
						if (signal?.aborted || stopping || serverClosing?.aborted) {
							await releaseClaimedSyncTasks(syncTasks);
							return {
								replaced: false,
								jobs: [],
								abortRunIds: [],
								syncTasks: [],
							};
						}
						return {
							replaced: false,
							jobs: [],
							abortRunIds: [],
							syncTasks,
						};
					});
				}
				const second = await trackDb(async () => {
					await drainOutboxOnce();
					const pulled = await claimReadyMachineJobsOnce(
						machineId,
						machineName,
						body.connectionId,
						body.freeSlots,
						maxPullBatchChars,
						signal,
					);
					if (pulled === null) return undefined;
					if (pulled.replaced || signal?.aborted) {
						return { ...pulled, syncTasks: [] as MachineSyncTask[] };
					}
					const syncTasks = await claimMachineSyncTasksOnce(
						new Date(now()).toISOString(),
					);
					return { ...pulled, syncTasks };
				});
				if (second === undefined || second.replaced) {
					return second;
				}
				if (signal?.aborted && !stopping && !serverClosing?.aborted) {
					await trackDb(() => releaseClaimedSyncTasks(second.syncTasks));
					if ((activePulls.get(body.connectionId) ?? 0) === 0) {
						await trackDb(disconnectOnClientAbort);
					}
					return { replaced: false, jobs: [], abortRunIds: [], syncTasks: [] };
				}
				if (stopping || serverClosing?.aborted) {
					await trackDb(() => releaseClaimedSyncTasks(second.syncTasks));
					return { replaced: false, jobs: [], abortRunIds: [], syncTasks: [] };
				}
				return second;
			} finally {
				offEarly();
				signal?.removeEventListener("abort", releasePull);
				releasePull();
			}
		},
		recordMachineSteps: async (machineId, runId, body, contract) => {
			if (
				contract !== undefined &&
				compareVersions(contract, pullerAt) >= 0 &&
				body.epoch === undefined
			) {
				return false;
			}
			await drainOutboxOnce();
			const run = await store.durableRun(runId);
			if (
				run === undefined ||
				run.hostKind !== "machine" ||
				run.machineId !== machineId ||
				run.status === "finished" ||
				run.cancelRequested ||
				run.reranPending
			) {
				return false;
			}
			const mState = await store.machineState(machineId);
			if (body.epoch === undefined) {
				if (mState === undefined) return false;
				if (
					mState.connectionId !== null &&
					mState.connectionId !== run.leaseHolder &&
					mState.programs !== null
				) {
					return false;
				}
			}
			const recorded = await appendStepsToRoom(
				runId,
				run.deliveryId,
				body.epoch ?? run.leaseEpoch,
				body.batch,
				body.steps,
			);
			if (recorded === "fenced") return false;
			if (run.status === "leased") {
				const nowMs = now();
				const ttlMs =
					mState === undefined ? machineLeaseTtlMs : leaseTtlForState(mState);
				await store.renewDurableRunLease({
					runId,
					epoch: run.leaseEpoch,
					leaseExpiresAt: new Date(nowMs + ttlMs).toISOString(),
					expectedLeaseHolder: run.leaseHolder ?? undefined,
					updatedAt: new Date(nowMs).toISOString(),
				});
			}
			return true;
		},
		finishMachineRun: async (machineId, runId, body, contract) => {
			if (
				contract !== undefined &&
				compareVersions(contract, pullerAt) >= 0 &&
				body.epoch === undefined
			) {
				return false;
			}
			await drainOutboxOnce();
			const run = await store.durableRun(runId);
			if (
				run === undefined ||
				run.hostKind !== "machine" ||
				run.machineId !== machineId ||
				run.status === "finished" ||
				run.reranPending
			) {
				return false;
			}
			if (run.cancelRequested) {
				await settleRunOutcome(run, { kind: "aborted" });
				return false;
			}
			if (body.epoch === undefined) {
				const mState = await store.machineState(machineId);
				if (mState === undefined) return false;
				if (
					mState.connectionId !== null &&
					mState.connectionId !== run.leaseHolder &&
					mState.programs !== null
				) {
					return false;
				}
			}
			const end: RunEnd =
				body.kind === "replied"
					? { kind: "replied", reply: body.reply }
					: { kind: "failed", failure: body.failure };
			const finishOptions = {
				requireUncancelled: true,
				requireNotReranPending: true,
			};
			const accepted = await settleRunOutcome(
				run,
				end,
				body.epoch ?? run.leaseEpoch,
				undefined,
				finishOptions,
			);
			if (!accepted) {
				const latest = await store.durableRun(runId);
				if (
					latest !== undefined &&
					latest.status !== "finished" &&
					latest.cancelRequested
				) {
					await settleRunOutcome(latest, { kind: "aborted" });
				}
				return false;
			}
			return true;
		},
		revokeMachine: async (machineId) => {
			await drainOutboxOnce();
			await store.clearMachineGrace(machineId);
			const runs = await store.durableRunsOfMachine(machineId);
			for (const run of runs) {
				const settled = await settleRunOutcome(
					run,
					{
						kind: "failed",
						failure: {
							reason: "machine-revoked",
							machineName: run.machineName ?? "这台机器",
						},
					},
					undefined,
					undefined,
					{ requireUncancelled: true },
				);
				if (!settled) {
					const latest = await store.durableRun(run.id);
					if (
						latest !== undefined &&
						latest.status !== "finished" &&
						latest.cancelRequested
					) {
						await settleRunOutcome(latest, { kind: "aborted" });
					}
				}
			}
			await eventStream.publishControl({
				kind: "machine.revoked",
				machineId,
			});
		},
		markMachineStopped: async (machineId) => {
			if (stopping) return;
			const work = (async () => {
				await drainOutboxOnce();
				await store.markMachineStopped(machineId);
				const runs = await store.durableRunsOfMachine(machineId);
				for (const run of runs) {
					await settleRunOutcome(run, { kind: "aborted" });
				}
				await eventStream.publishControl({
					kind: "machine.revoked",
					machineId,
				});
			})();
			activeControlWork.add(work);
			try {
				await work;
			} finally {
				activeControlWork.delete(work);
			}
		},
		connectLegacyStream: async (
			machineId,
			machineName,
			connectionId,
			connection,
			contract = unversioned,
		) => {
			const nowIso = new Date(now()).toISOString();
			const { previousConnectionId } = await store.connectMachineSession({
				id: machineId,
				connectionId,
				contractVersion: `${contract.major}.${contract.minor}.${contract.patch}`,
				at: nowIso,
			});
			if (previousConnectionId !== null) {
				await eventStream.publishControl({
					kind: "machine.replaced",
					machineId,
					connectionId: previousConnectionId,
				});
			}
			const stopPump = new AbortController();
			legacyStreams.set(connectionId, {
				machineId,
				machineName,
				connection,
				stopPump,
			});
			return async () => {
				stopPump.abort();
				legacyStreams.delete(connectionId);
				if (stopping) return;
				const work = (async () => {
					const nowDisconnectMs = now();
					const nowDisconnectIso = new Date(nowDisconnectMs).toISOString();
					const disconnected = await store.disconnectMachineSession({
						id: machineId,
						connectionId,
						at: nowDisconnectIso,
						graceMs,
						anchorAtDisconnect: true,
					});
					if (disconnected === undefined || stopping) return;
					const runs = await store.durableRunsOfMachine(machineId);
					for (const run of runs) {
						if (stopping) break;
						if (run.leaseHolder !== connectionId) continue;
						if (disconnected.intentional) {
							await settleRunOutcome(run, { kind: "aborted" });
						} else if (
							run.status === "leased" &&
							disconnected.graceUntil !== null
						) {
							const moved = await store.renewDurableRunLease({
								runId: run.id,
								epoch: run.leaseEpoch,
								leaseExpiresAt: null,
								status: "waiting",
								graceSince: nowDisconnectIso,
								graceDeadline: disconnected.graceUntil,
								expectedLeaseHolder: connectionId,
								updatedAt: nowDisconnectIso,
							});
							if (moved !== undefined) {
								await rooms.withRoom(run.deliveryId, (room) =>
									room.append((state) => {
										const existing = state.runs.get(run.id);
										if (
											existing === undefined ||
											existing.status.kind === "waiting" ||
											existing.status.kind === "finished"
										) {
											return [];
										}
										return [
											{
												kind: "run.waiting",
												runId: run.id,
												since: nowDisconnectIso,
												deadline: disconnected.graceUntil ?? nowDisconnectIso,
											},
										];
									}),
								);
							}
						} else if (
							run.status === "settling" &&
							run.graceDeadline === null &&
							disconnected.graceUntil !== null
						) {
							await store.renewDurableRunLease({
								runId: run.id,
								epoch: run.leaseEpoch,
								leaseExpiresAt: null,
								status: "settling",
								graceSince: run.graceSince ?? nowDisconnectIso,
								graceDeadline: disconnected.graceUntil,
								expectedLeaseHolder: connectionId,
								updatedAt: nowDisconnectIso,
							});
						}
					}
				})();
				activeControlWork.add(work);
				await work.finally(() => activeControlWork.delete(work));
			};
		},
		touchLegacyStream: async (machineId, connectionId) => {
			const nowMs = now();
			const nowIso = new Date(nowMs).toISOString();
			await store.touchMachine(machineId, nowIso);
			const nextExpiry = new Date(nowMs + legacyLeaseTtlMs).toISOString();
			const runs = await store.durableRunsOfMachine(machineId);
			for (const run of runs) {
				if (run.status === "leased" && run.leaseHolder === connectionId) {
					await store.renewDurableRunLease({
						runId: run.id,
						epoch: run.leaseEpoch,
						leaseExpiresAt: nextExpiry,
						requireConnectionId: connectionId,
						expectedLeaseHolder: connectionId,
						updatedAt: nowIso,
					});
				}
			}
		},
		claimLegacyHeld: async (machineId, connectionId, runs) => {
			const res = await store.machineState(machineId);
			if (res === undefined || res.connectionId !== connectionId) {
				return undefined;
			}
			const beat = await (async () => {
				const hb = await store.heartbeatMachine({
					id: machineId,
					connectionId,
					register: false,
					at: new Date(now()).toISOString(),
				});
				if (hb === null || hb.replaced || hb.expired === true) return undefined;
				const accepted: RunId[] = [];
				const serverRuns = await store.durableRunsOfMachine(machineId);
				for (const report of runs) {
					const run = serverRuns.find((item) => item.id === report.runId);
					if (
						run === undefined ||
						run.status === "finished" ||
						run.cancelRequested
					) {
						continue;
					}
					const nowMs = now();
					const nowIso = new Date(nowMs).toISOString();
					if (report.phase === "exited") {
						const renewed = await store.renewDurableRunLease({
							runId: run.id,
							epoch: run.leaseEpoch,
							leaseHolder: connectionId,
							leaseExpiresAt: null,
							status: "settling",
							reranPending: false,
							graceSince: run.graceSince ?? nowIso,
							graceDeadline:
								run.graceDeadline ??
								res.graceUntil ??
								new Date(nowMs + graceMs).toISOString(),
							requireConnectionId: connectionId,
							updatedAt: nowIso,
						});
						if (renewed === undefined) {
							const currentMachine = await store.machineState(machineId);
							if (
								currentMachine === undefined ||
								currentMachine.connectionId !== connectionId
							) {
								return undefined;
							}
							continue;
						}
						accepted.push(run.id);
					} else {
						const wasWaiting = run.status === "waiting";
						const sinceMs =
							run.graceSince === null ? nowMs : Date.parse(run.graceSince);
						const renewed = await store.renewDurableRunLease({
							runId: run.id,
							epoch: run.leaseEpoch,
							leaseHolder: connectionId,
							leaseExpiresAt: new Date(nowMs + legacyLeaseTtlMs).toISOString(),
							status: "leased",
							reranPending: false,
							graceSince: null,
							graceDeadline: null,
							requireConnectionId: connectionId,
							updatedAt: nowIso,
						});
						if (renewed === undefined) {
							const currentMachine = await store.machineState(machineId);
							if (
								currentMachine === undefined ||
								currentMachine.connectionId !== connectionId
							) {
								return undefined;
							}
							continue;
						}
						accepted.push(run.id);
						if (wasWaiting) {
							const interruptedMs = Math.max(0, nowMs - sinceMs);
							await rooms.withRoom(run.deliveryId, (room) =>
								room.append((state) => {
									const existing = state.runs.get(run.id);
									if (
										existing === undefined ||
										existing.status.kind === "finished"
									) {
										return [];
									}
									return [
										{ kind: "run.recovering", runId: run.id },
										{
											kind: "run.resumed",
											runId: run.id,
											interruptedMs,
											reran: false,
										},
									];
								}),
							);
						}
					}
				}
				return accepted;
			})();
			return beat;
		},
		reportLegacyPrograms: async (machineId, connectionId, programs) => {
			const nowMs = now();
			const nowIso = new Date(nowMs).toISOString();
			const ok = await store.recordMachinePrograms({
				id: machineId,
				connectionId,
				programs,
				at: nowIso,
			});
			if (!ok) return false;
			await drainOutboxOnce();
			const serverRuns = await store.durableRunsOfMachine(machineId);
			for (const run of serverRuns) {
				if (run.status === "finished") continue;
				if (run.cancelRequested) {
					await settleRunOutcome(run, { kind: "aborted" });
					continue;
				}
				const mName = run.machineName ?? "这台机器";
				if (
					run.leaseHolder !== connectionId &&
					run.graceDeadline !== null &&
					Date.parse(run.graceDeadline) <= nowMs
				) {
					if (run.status === "settling") {
						const settled = await settleRunOutcome(
							run,
							{
								kind: "failed",
								failure: {
									reason: "machine-disconnected",
									machineName: mName,
								},
							},
							run.leaseEpoch,
							{ kind: "settling", at: nowIso },
							{ requireUncancelled: true },
						);
						if (!settled) {
							const latest = await store.durableRun(run.id);
							if (
								latest !== undefined &&
								latest.status !== "finished" &&
								latest.cancelRequested
							) {
								await settleRunOutcome(latest, { kind: "aborted" });
							}
						}
					} else if (run.status === "waiting" || run.status === "queued") {
						const failure: RunFailure =
							run.startedAt === null
								? { reason: "machine-offline", machineName: mName }
								: { reason: "machine-disconnected", machineName: mName };
						const settled = await settleRunOutcome(
							run,
							{ kind: "failed", failure },
							run.leaseEpoch,
							{ kind: "grace", at: nowIso },
							{ requireUncancelled: true },
						);
						if (!settled) {
							const latest = await store.durableRun(run.id);
							if (
								latest !== undefined &&
								latest.status !== "finished" &&
								latest.cancelRequested
							) {
								await settleRunOutcome(latest, { kind: "aborted" });
							}
						}
					}
					continue;
				}
				if (
					run.startedAt !== null &&
					run.leaseHolder !== connectionId &&
					run.status !== "settling"
				) {
					if (rerunAlreadySpent(run)) {
						await stopRepeatedRerun(run);
						continue;
					}
					const sinceIso = run.graceSince ?? nowIso;
					const deadlineIso =
						run.graceDeadline ?? new Date(nowMs + graceMs).toISOString();
					if (Date.parse(deadlineIso) <= nowMs) {
						const settled = await settleRunOutcome(
							run,
							{
								kind: "failed",
								failure: {
									reason: "machine-disconnected",
									machineName: mName,
								},
							},
							run.leaseEpoch,
							undefined,
							{ requireUncancelled: true },
						);
						if (!settled) {
							const latest = await store.durableRun(run.id);
							if (
								latest !== undefined &&
								latest.status !== "finished" &&
								latest.cancelRequested
							) {
								await settleRunOutcome(latest, { kind: "aborted" });
							}
						}
						continue;
					}
					const marked = await store.renewDurableRunLease({
						runId: run.id,
						epoch: run.leaseEpoch,
						leaseHolder: connectionId,
						leaseExpiresAt: null,
						status: "waiting",
						reranPending: true,
						graceSince: sinceIso,
						graceDeadline: deadlineIso,
						requireConnectionId: connectionId,
						updatedAt: nowIso,
					});
					if (marked === undefined) {
						const currentMachine = await store.machineState(machineId);
						if (
							currentMachine === undefined ||
							currentMachine.connectionId !== connectionId
						) {
							return false;
						}
					}
				}
			}
			pumpLegacyStream(connectionId);
			await eventStream.publishControl({
				kind: "run.wakeup",
				hostKind: "machine",
				machineId,
			});
			return true;
		},
		shutdown: async () => {
			if (stopping) return;
			stopping = true;
			clearInterval(sweepTimer);
			unsubscribeControl();
			for (const stream of legacyStreams.values()) {
				stream.stopPump.abort();
				stream.connection.close();
			}
			legacyStreams.clear();
			for (const controller of activeServerControllers.values()) {
				controller.abort();
			}
			for (const controller of activeServerSyncControllers) {
				controller.abort();
			}
			await Promise.allSettled(activeServerWork);
			await Promise.allSettled(activeControlWork);
			await drainingOutbox?.catch(() => undefined);
			await reconciling?.catch(() => undefined);
		},
	};
};
export type { MachineEvent };
