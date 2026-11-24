import type {
	AgentConfig,
	AgentMember,
	EventBody,
	Message,
	RunnerKind,
	RunStep,
} from "../shared/events.ts";
import type { MemberId, RunId } from "../shared/ids.ts";
import { finishRun, type RunEnd } from "./decisions.ts";
import type { Logger } from "./log.ts";
import { buildRunPrompt } from "./prompt.ts";
import type { Room } from "./room.ts";

export type RunRequest = {
	prompt: string;
	systemPrompt: string;
	workspaceDir: string;
	agent: AgentConfig;
	signal: AbortSignal;
};
export type AgentRunner = (
	request: RunRequest,
	emit: (step: RunStep) => void,
) => Promise<{ reply: string }>;
export type Runners = Record<RunnerKind, AgentRunner>;

export type QueuedRun = Extract<EventBody, { kind: "run.queued" }>["run"];

export type RunScheduler = {
	enqueue(room: Room, run: QueuedRun): void;
	cancel(runId: RunId): void;
	shutdown(): Promise<void>;
};

const whenAborted = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

const describeError = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

const participants = (
	room: Room,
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
	log,
}: {
	runners: Runners;
	log: Logger;
}): RunScheduler => {
	const controllers = new Map<RunId, AbortController>();
	const queues = new Map<MemberId, Promise<unknown>>();
	const inflight = new Set<Promise<void>>();

	const invoke = async (
		room: Room,
		run: QueuedRun,
		signal: AbortSignal,
	): Promise<RunEnd> => {
		const found = participants(room, run);
		if (found === undefined) {
			return {
				kind: "failed",
				error: "The agent or the message that started this run is missing.",
			};
		}
		const { agent, trigger } = found;
		let open = true;
		const emit = (step: RunStep) => {
			if (open && !signal.aborted) {
				room.append([{ kind: "run.progress", runId: run.id, step }]);
			}
		};
		const settled = (async (): Promise<RunEnd> => {
			try {
				const { reply } = await runners[agent.agent.runner](
					{
						...buildRunPrompt({
							delivery: room.delivery,
							state: room.state(),
							agent,
							trigger,
						}),
						workspaceDir: room.delivery.workspaceDir,
						agent: agent.agent,
						signal,
					},
					emit,
				);
				return { kind: "replied", reply };
			} catch (error) {
				return { kind: "failed", error: describeError(error) };
			}
		})();
		try {
			const end = await Promise.race([settled, whenAborted(signal)]);
			return signal.aborted || end === undefined ? { kind: "aborted" } : end;
		} finally {
			open = false;
		}
	};

	const execute = async (
		room: Room,
		run: QueuedRun,
		signal: AbortSignal,
		previous: Promise<unknown>,
	) => {
		await Promise.race([previous, whenAborted(signal)]);
		if (signal.aborted) {
			room.append(finishRun(room.state(), run, { kind: "aborted" }));
			return;
		}
		room.append([{ kind: "run.started", runId: run.id }]);
		log.info("run.started", { deliveryId: room.delivery.id, runId: run.id });
		const end = await invoke(room, run, signal);
		room.append(finishRun(room.state(), run, end));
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
