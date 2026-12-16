import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SharedContext } from "../../../../packages/contract/src/context.ts";
import { roomChatAssets } from "../../../../packages/contract/src/delivery-plan.ts";
import type {
	AgentMember,
	EventBody,
	Message,
	RunFailure,
	RunStep,
	TimelineEvent,
} from "../../../../packages/contract/src/events.ts";
import {
	type MachineId,
	type MemberId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import { imagesOf } from "../../../../packages/contract/src/images.ts";
import {
	inlineJobArtifactsLimit,
	type JobArtifactInput,
	type MachineJob,
	type MachineJobWorkspace,
} from "../../../../packages/contract/src/machine-api.ts";
import { runPermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	latestArtifacts,
	type RoomState,
	workspaceOfMember,
} from "../../../../packages/contract/src/room.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { Runners } from "../../../runtime/runner.ts";
import { hidingWorkspace } from "../../../runtime/runner.ts";
import { runnerFailureOf } from "../../../runtime/runner-failure.ts";
import { removeStagedImages } from "../../../runtime/staged-images.ts";
import {
	ensureExecutionWorkspace,
	executionWorkspace,
} from "../../../runtime/workspace.ts";
import type { DeliveryRecord } from "../../store.ts";
import { prepareLegacyServerRunAttachments } from "../images/index.ts";
import type { EventBodies } from "../rooms/index.ts";
import { finishRun, type RunEnd } from "../rooms/index.ts";
import { serverWorkspaceRoot } from "../workspaces/index.ts";
import {
	type Adopted,
	MachineDisconnectedError,
	type MachineHub,
	MachineNotReadyError,
	MachineOfflineError,
	MachineRevokedError,
	type RunRecovery,
	type RunSink,
} from "./machines.ts";
import { buildRunPrompt } from "./prompt.ts";

export type RunTarget = {
	readonly delivery: DeliveryRecord;
	state(): RoomState;
	append(bodies: EventBodies): Promise<TimelineEvent[]>;
};

export type QueuedRun = Extract<EventBody, { kind: "run.queued" }>["run"];

export type RunScheduler = {
	enqueue(room: RunTarget, run: QueuedRun): void;
	adopt(room: RunTarget, run: QueuedRun): void;
	cancel(runId: RunId): void;
	cancelMachine(machineId: MachineId): void;
	shutdown(): Promise<void>;
};

const maxStepsPerRun = 2000;

const stepsCut: RunStep = {
	kind: "note",
	text: `This run took more than ${maxStepsPerRun} steps. Further steps are not shown.`,
};

// After a restart every adopted run is waiting. One that had started may
// still be on its machine.
const adoptedOf = (room: RunTarget, runId: RunId): Adopted | undefined => {
	const status = room.state().runs.get(runId)?.status;
	if (status?.kind !== "waiting") return undefined;
	const since = Date.parse(status.since);
	return status.startedAt === null
		? { kind: "queued", since }
		: { kind: "started", since, deadline: Date.parse(status.deadline) };
};

const whenAborted = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

const failureOf = (error: unknown): RunFailure => {
	if (error instanceof MachineOfflineError) {
		return { reason: "machine-offline", machineName: error.machineName };
	}
	if (error instanceof MachineDisconnectedError) {
		return { reason: "machine-disconnected", machineName: error.machineName };
	}
	if (error instanceof MachineRevokedError) {
		return { reason: "machine-revoked", machineName: error.machineName };
	}
	if (error instanceof MachineNotReadyError) {
		const { kind, machineName, runner, problem, hint } = error.blocked;
		return {
			reason: "machine-not-ready",
			machineName,
			runner,
			state: kind,
			...(problem === undefined ? {} : { problem }),
			hint,
		};
	}
	return runnerFailureOf(error);
};

const participants = (
	room: RunTarget,
	run: QueuedRun,
): { agent: AgentMember; trigger: Message } | undefined => {
	const { members, items } = room.state();
	const agent = members.find((member) => member.id === run.agentId);
	const trigger = items.find(
		(item) =>
			item.kind === "message" && item.message.id === run.triggerMessageId,
	);
	return agent?.kind === "agent" && trigger?.kind === "message"
		? { agent, trigger: trigger.message }
		: undefined;
};

export const createRunScheduler = ({
	runners,
	machines,
	log,
	dataDir,
}: {
	runners: Runners;
	machines: Pick<MachineHub, "dispatch">;
	log: Logger;
	dataDir?: string;
}): RunScheduler => {
	const controllers = new Map<RunId, AbortController>();
	const hosted = new Map<RunId, MachineId>();
	const queues = new Map<MemberId, Promise<unknown>>();
	const inflight = new Set<Promise<void>>();

	const taskOf = (
		config: AgentMember["agent"],
		thinking: QueuedRun["thinking"],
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

	const start = ({
		room,
		run,
		agent,
		trigger,
		emit,
		sink,
		signal,
	}: {
		room: RunTarget;
		run: QueuedRun;
		agent: AgentMember;
		trigger: Message;
		emit: (step: RunStep) => void;
		sink: RunSink;
		signal: AbortSignal;
	}): Promise<{ reply: string; seen: SharedContext }> => {
		const state = room.state();
		const seen: SharedContext = {
			...state.context,
			constraints: [...state.context.constraints],
			decisions: [...state.context.decisions],
			openQuestions: [...state.context.openQuestions],
		};
		const prompt = buildRunPrompt({
			delivery: room.delivery,
			state: { ...state, context: seen },
			agent,
			trigger,
		});
		const config = agent.agent;
		const attached = imagesOf(trigger);
		const historyImages = roomChatAssets(
			state,
			new Set(attached.map((image) => image.id)),
		);
		const reply = (() => {
			switch (config.host.kind) {
				case "server":
					return (async () => {
						const workspaceId =
							workspaceOfMember(state, agent.id)?.id ??
							config.workspace?.id ??
							newId.workspace();
						const executionWs = ensureExecutionWorkspace(
							executionWorkspace({
								id: workspaceId,
								rootPath: serverWorkspaceRoot(
									dataDir ?? join(tmpdir(), "pupa-workspaces"),
									workspaceId,
								),
							}),
						);
						const staged = await prepareLegacyServerRunAttachments({
							dataDir,
							deliveryId: room.delivery.id,
							executionWs,
							model: config.model,
							trigger: attached,
							history: historyImages,
							signal,
						});
						try {
							return await hidingWorkspace(runners["claude-code"])(
								{
									...prompt,
									workspace: executionWs,
									model: config.model,
									signal,
									permissions: runPermissions(config),
									...(run.thinking?.runner === config.runner
										? { thinking: run.thinking }
										: {}),
									...(staged === undefined ? {} : { images: staged.images }),
								},
								emit,
							);
						} finally {
							removeStagedImages(staged?.dir);
						}
					})();
				case "machine": {
					const recovery: RunRecovery = {
						suspended: (since, deadline) => {
							if (room.state().runs.get(run.id)?.status.kind === "waiting") {
								return;
							}
							void room
								.append([
									{
										kind: "run.waiting",
										runId: run.id,
										since,
										deadline,
									},
								])
								.catch((error: unknown) => {
									log.error("run.waiting_failed", {
										deliveryId: room.delivery.id,
										runId: run.id,
										error,
									});
								});
						},
						resuming: async (interruptedMs, reran) => {
							const status = room.state().runs.get(run.id)?.status;
							const startedAt =
								status === undefined || status.kind === "queued"
									? null
									: status.startedAt;
							const didStart = reran && startedAt !== null;
							await room.append([
								{ kind: "run.recovering", runId: run.id },
								{
									kind: "run.resumed",
									runId: run.id,
									interruptedMs,
									reran: didStart,
								},
							]);
							if (!didStart) return undefined;
							const again = participants(room, run);
							if (again === undefined) return undefined;
							const fresh = buildRunPrompt({
								delivery: room.delivery,
								state: room.state(),
								agent: again.agent,
								trigger: again.trigger,
							});
							return fresh;
						},
					};
					const roomWs = workspaceOfMember(state, agent.id);
					const configuredWs = config.workspace;
					const syncMode = roomWs?.syncMode ?? configuredWs?.syncMode ?? "auto";
					const artifacts: JobArtifactInput[] = latestArtifacts(state)
						.flatMap((artifact) =>
							artifact.source.kind === "file"
								? [
										{
											id: artifact.id,
											lineageKey: artifact.lineageKey,
											name: artifact.name,
											version: artifact.version,
											mediaType: artifact.source.mediaType,
											bytes: artifact.source.bytes,
											sha256: artifact.source.sha256,
										},
									]
								: [],
						)
						.slice(0, inlineJobArtifactsLimit);
					const jobWorkspace: MachineJobWorkspace = {
						id: roomWs?.id ?? configuredWs?.id ?? newId.workspace(),
						backing: roomWs?.backing ??
							configuredWs?.backing ?? { kind: "remote-desk" },
						syncMode,
						pullBeforeRun: run.sync?.pull ?? syncMode === "auto",
						pushAfterRun: run.sync?.push ?? syncMode === "auto",
						remoteRevision: roomWs?.remoteRevision ?? 0,
						artifacts,
					};
					return machines.dispatch(
						config.host,
						{
							runId: run.id,
							...prompt,
							workspace: jobWorkspace,
							agent: taskOf(config, run.thinking),
							...(attached.length > 0 ? { images: [...attached] } : {}),
							...(historyImages.length > 0 ? { historyImages } : {}),
						},
						sink,
						signal,
						recovery,
						adoptedOf(room, run.id),
					);
				}
				default: {
					const _exhaustive: never = config.host;
					return _exhaustive;
				}
			}
		})();
		return reply.then((result) => ({ ...result, seen }));
	};

	const invoke = async (
		room: RunTarget,
		run: QueuedRun,
		signal: AbortSignal,
		ended: Promise<unknown>,
	): Promise<{ end: RunEnd; seen: SharedContext }> => {
		const found = participants(room, run);
		if (found === undefined) {
			return {
				end: {
					kind: "failed",
					failure: {
						reason: "agent",
						detail:
							"The agent or the message that started this run is missing.",
					},
				},
				seen: room.state().context,
			};
		}
		let open = true;
		let recorded = 0;
		const writes: Promise<unknown>[] = [];
		let writeError: unknown;
		const emit = (step: RunStep) => {
			if (!open || signal.aborted || recorded > maxStepsPerRun) return;
			recorded += 1;
			writes.push(
				room
					.append([
						{
							kind: "run.progress",
							runId: run.id,
							step: recorded > maxStepsPerRun ? stepsCut : step,
						},
					])
					.catch((error: unknown) => {
						writeError ??= error;
					}),
			);
		};
		// The check runs in the append's transaction, so a copy of a batch that
		// races the first waits for it and then finds it stored.
		const record = (batch: number, steps: readonly RunStep[]) => {
			if (!open || signal.aborted) return Promise.resolve();
			const appending = room.append((state) => {
				if (batch < (state.runs.get(run.id)?.nextBatch ?? 0)) return [];
				const bodies: EventBody[] = [];
				for (const step of steps) {
					if (recorded > maxStepsPerRun) break;
					recorded += 1;
					bodies.push({
						kind: "run.progress",
						runId: run.id,
						step: recorded > maxStepsPerRun ? stepsCut : step,
						batch,
					});
				}
				return bodies;
			});
			writes.push(
				appending.catch((error: unknown) => {
					writeError ??= error;
				}),
			);
			return appending;
		};
		const settled = (async () => {
			try {
				const { reply, seen } = await start({
					room,
					run,
					...found,
					emit,
					sink: { record, ended },
					signal,
				});
				return { end: { kind: "replied" as const, reply }, seen };
			} catch (error) {
				return {
					end: { kind: "failed" as const, failure: failureOf(error) },
					seen: room.state().context,
				};
			}
		})();
		try {
			const raced = await Promise.race([
				settled,
				whenAborted(signal).then(() => undefined),
			]);
			open = false;
			await Promise.all(writes);
			if (writeError !== undefined && !signal.aborted) {
				return {
					end: { kind: "failed", failure: failureOf(writeError) },
					seen: room.state().context,
				};
			}
			return raced === undefined
				? { end: { kind: "aborted" }, seen: room.state().context }
				: raced;
		} finally {
			open = false;
		}
	};

	const recoveryCards = new Map<
		string,
		{
			room: RunTarget;
			machineId: MachineId;
			machineName: string;
			runIds: RunId[];
			cause: "timeout" | "revoked";
		}
	>();

	const noteRecovery = (
		room: RunTarget,
		run: QueuedRun,
		failure: RunFailure,
	) => {
		const cause =
			failure.reason === "machine-revoked"
				? "revoked"
				: failure.reason === "machine-disconnected" ||
						failure.reason === "machine-offline"
					? "timeout"
					: undefined;
		if (cause === undefined) return;
		const agent = room
			.state()
			.members.find((member) => member.id === run.agentId);
		if (agent?.kind !== "agent" || agent.agent.host.kind !== "machine") return;
		const { machineId, machineName } = agent.agent.host;
		const key = `${room.delivery.id}:${machineId}:${cause}`;
		const existing = recoveryCards.get(key);
		if (existing === undefined) {
			recoveryCards.set(key, {
				room,
				machineId,
				machineName,
				runIds: [run.id],
				cause,
			});
			queueMicrotask(() => {
				const card = recoveryCards.get(key);
				recoveryCards.delete(key);
				if (card === undefined) return;
				const events = [];
				for (let index = 0; index < card.runIds.length; index += 8) {
					events.push({
						kind: "recovery.failed" as const,
						machineId: card.machineId,
						machineName: card.machineName,
						runIds: card.runIds.slice(index, index + 8),
						cause: card.cause,
					});
				}
				const writing = card.room.append(events).then(
					() => undefined,
					(error: unknown) => {
						log.error("recovery.card_failed", { error });
					},
				);
				inflight.add(writing);
				void writing.finally(() => inflight.delete(writing));
			});
			return;
		}
		if (!existing.runIds.includes(run.id)) existing.runIds.push(run.id);
	};

	const execute = async (
		room: RunTarget,
		run: QueuedRun,
		signal: AbortSignal,
		previous: Promise<unknown>,
		alreadyStarted: boolean,
	) => {
		await Promise.race([previous, whenAborted(signal)]);
		if (signal.aborted) {
			await room.append((state) => finishRun(state, run, { kind: "aborted" }));
			return;
		}
		if (!alreadyStarted) {
			await room.append([{ kind: "run.started", runId: run.id }]);
			log.info("run.started", { deliveryId: room.delivery.id, runId: run.id });
		}
		const ended = Promise.withResolvers<unknown>();
		ended.promise.catch(() => {});
		const { end, seen } = await invoke(room, run, signal, ended.promise);
		const finishing = room.append((state) => finishRun(state, run, end, seen));
		ended.resolve(finishing);
		await finishing;
		if (end.kind === "failed") noteRecovery(room, run, end.failure);
		log.info("run.finished", {
			deliveryId: room.delivery.id,
			runId: run.id,
			end: end.kind,
		});
	};

	const launch = (room: RunTarget, run: QueuedRun, alreadyStarted: boolean) => {
		const agent = room
			.state()
			.members.find((member) => member.id === run.agentId);
		if (agent?.kind === "agent" && agent.agent.host.kind === "machine") {
			hosted.set(run.id, agent.agent.host.machineId);
		}
		const controller = new AbortController();
		controllers.set(run.id, controller);
		const previous = queues.get(run.agentId) ?? Promise.resolve();
		const done = execute(room, run, controller.signal, previous, alreadyStarted)
			.catch((error: unknown) =>
				log.error("run.lifecycle_failed", {
					deliveryId: room.delivery.id,
					runId: run.id,
					error,
				}),
			)
			.finally(() => {
				controllers.delete(run.id);
				hosted.delete(run.id);
				inflight.delete(done);
			});
		inflight.add(done);
		queues.set(run.agentId, Promise.all([previous, done]));
	};

	return {
		enqueue: (room, run) => launch(room, run, false),
		adopt: (room, run) =>
			launch(
				room,
				run,
				room.state().runs.get(run.id)?.status.kind !== "queued",
			),
		cancel: (runId) => controllers.get(runId)?.abort(),
		cancelMachine: (machineId) => {
			for (const [runId, host] of hosted) {
				if (host === machineId) controllers.get(runId)?.abort();
			}
		},
		shutdown: async () => {
			for (const controller of controllers.values()) controller.abort();
			await Promise.allSettled(inflight);
		},
	};
};
