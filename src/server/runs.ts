import type { SharedContext } from "../contract/context.ts";
import type {
	AgentMember,
	AgentModel,
	EventBody,
	Message,
	RunFailure,
	RunStep,
	TimelineEvent,
} from "../contract/events.ts";
import type { MemberId, RunId } from "../contract/ids.ts";
import type { MachineJob } from "../contract/machine-api.ts";
import type { RunPermissions } from "../contract/permissions.ts";
import { runPermissions } from "../contract/permissions.ts";
import type { RoomState } from "../contract/room.ts";
import { finishRun, type RunEnd } from "./decisions.ts";
import type { Logger } from "./log.ts";
import {
	MachineDisconnectedError,
	type MachineHub,
	MachineNotReadyError,
	MachineOfflineError,
} from "./machines.ts";
import { buildRunPrompt } from "./prompt.ts";
import type { EventBodies } from "./room.ts";
import { RunnerFailedError, runnerFailureOf } from "./runner-failure.ts";
import { workspaceScrubber } from "./runners/scrub.ts";
import type { DeliveryRecord } from "./store.ts";

export type RunTarget = {
	readonly delivery: DeliveryRecord;
	state(): RoomState;
	append(bodies: EventBodies): Promise<TimelineEvent[]>;
};

export type RunRequest = {
	prompt: string;
	systemPrompt: string;
	workspaceDir: string;
	model: AgentModel;
	signal: AbortSignal;
	permissions?: RunPermissions;
};
export type AgentRunner = (
	request: RunRequest,
	emit: (step: RunStep) => void,
) => Promise<{ reply: string }>;
export type Runners = {
	readonly "claude-code": AgentRunner;
	readonly codex?: AgentRunner;
	readonly cursor?: AgentRunner;
};

export type QueuedRun = Extract<EventBody, { kind: "run.queued" }>["run"];

export type RunScheduler = {
	enqueue(room: RunTarget, run: QueuedRun): void;
	cancel(runId: RunId): void;
	shutdown(): Promise<void>;
};

const maxStepsPerRun = 2000;

const stepsCut: RunStep = {
	kind: "note",
	text: `This run took more than ${maxStepsPerRun} steps. Further steps are not shown.`,
};

const whenAborted = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

const scrubStep = (step: RunStep, scrub: (text: string) => string): RunStep => {
	switch (step.kind) {
		case "note":
			return { ...step, text: scrub(step.text) };
		case "tool":
			return { ...step, summary: scrub(step.summary) };
		case "tool-result":
			return step;
		default: {
			const _exhaustive: never = step;
			return _exhaustive;
		}
	}
};

export const hidingWorkspace =
	(runner: AgentRunner): AgentRunner =>
	async (request, emit) => {
		const scrub = workspaceScrubber(request.workspaceDir);
		try {
			const { reply } = await runner(request, (step) =>
				emit(scrubStep(step, scrub)),
			);
			return { reply: scrub(reply) };
		} catch (error) {
			const failure = runnerFailureOf(error);
			throw new RunnerFailedError({
				...failure,
				detail: scrub(failure.detail),
			});
		}
	};

const failureOf = (error: unknown): RunFailure => {
	if (error instanceof MachineOfflineError) {
		return { reason: "machine-offline", machineName: error.machineName };
	}
	if (error instanceof MachineDisconnectedError) {
		return { reason: "machine-disconnected", machineName: error.machineName };
	}
	if (error instanceof MachineNotReadyError) {
		return {
			reason: "machine-not-ready",
			machineName: error.machineName,
			runner: error.runner,
			hint: error.hint,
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
}: {
	runners: Runners;
	machines: Pick<MachineHub, "dispatch">;
	log: Logger;
}): RunScheduler => {
	const controllers = new Map<RunId, AbortController>();
	const queues = new Map<MemberId, Promise<unknown>>();
	const inflight = new Set<Promise<void>>();

	const taskOf = (config: AgentMember["agent"]): MachineJob["agent"] => {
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
		signal,
	}: {
		room: RunTarget;
		run: QueuedRun;
		agent: AgentMember;
		trigger: Message;
		emit: (step: RunStep) => void;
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
		const reply = (() => {
			switch (config.host.kind) {
				case "server":
					return hidingWorkspace(runners["claude-code"])(
						{
							...prompt,
							workspaceDir: room.delivery.workspaceDir,
							model: config.model,
							signal,
							permissions: runPermissions(config),
						},
						emit,
					);
				case "machine":
					return machines.dispatch(
						config.host,
						{
							runId: run.id,
							...prompt,
							workspaceDir: room.delivery.workspaceDir,
							agent: taskOf(config),
						},
						emit,
						signal,
					);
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
		const settled = (async () => {
			try {
				const { reply, seen } = await start({
					room,
					run,
					...found,
					emit,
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

	const execute = async (
		room: RunTarget,
		run: QueuedRun,
		signal: AbortSignal,
		previous: Promise<unknown>,
	) => {
		await Promise.race([previous, whenAborted(signal)]);
		if (signal.aborted) {
			await room.append((state) => finishRun(state, run, { kind: "aborted" }));
			return;
		}
		await room.append([{ kind: "run.started", runId: run.id }]);
		log.info("run.started", { deliveryId: room.delivery.id, runId: run.id });
		const { end, seen } = await invoke(room, run, signal);
		await room.append((state) => finishRun(state, run, end, seen));
		log.info("run.finished", {
			deliveryId: room.delivery.id,
			runId: run.id,
			end: end.kind,
		});
	};

	return {
		enqueue: (room, run) => {
			const controller = new AbortController();
			controllers.set(run.id, controller);
			const previous = queues.get(run.agentId) ?? Promise.resolve();
			const done = execute(room, run, controller.signal, previous)
				.catch((error: unknown) =>
					log.error("run.lifecycle_failed", {
						deliveryId: room.delivery.id,
						runId: run.id,
						error,
					}),
				)
				.finally(() => {
					controllers.delete(run.id);
					inflight.delete(done);
				});
			inflight.add(done);
			queues.set(run.agentId, Promise.all([previous, done]));
		},
		cancel: (runId) => controllers.get(runId)?.abort(),
		shutdown: async () => {
			for (const controller of controllers.values()) controller.abort();
			await Promise.allSettled(inflight);
		},
	};
};
