import { setTimeout as sleep } from "node:timers/promises";
import { isLoopbackHostname } from "../server/guard.ts";
import type { Logger } from "../server/log.ts";
import { runnerFailureOf } from "../server/runner-failure.ts";
import { hidingWorkspace, type Runners } from "../server/runs.ts";
import {
	MachineEvent,
	type MachineJob,
	type MachineResultRequest,
	type MachineToken,
	paths,
} from "../shared/api.ts";
import type { RunStep } from "../shared/events.ts";
import type { RunId } from "../shared/ids.ts";

const minBackoffMs = 1_000;
const maxBackoffMs = 30_000;
const postTimeoutMs = 30_000;
const defaultRetryDelaysMs = [250, 500, 1_000, 2_000];

export type MachineOptions = {
	serverUrl: string;
	token: MachineToken;
	workspaceDir: string;
	runners: Runners;
	log: Logger;
	signal: AbortSignal;
	retryDelaysMs?: readonly number[];
};

export class MachineTokenRejectedError extends Error {
	override name = "MachineTokenRejectedError";

	constructor(serverUrl: string) {
		super(
			`${serverUrl} rejected this machine token. It may have been revoked. Create a new machine in Pupa and start again with its token.`,
		);
	}
}

export class MachineReplacedError extends Error {
	override name = "MachineReplacedError";

	constructor(serverUrl: string) {
		super(
			`Another machine program connected to ${serverUrl} with this token, so this one stopped. Run only one program per machine token.`,
		);
	}
}

type Delivery = "delivered" | "refused" | "undelivered";

async function* frameData(
	body: NonNullable<Response["body"]>,
): AsyncGenerator<string> {
	let buffer = "";
	for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
		const frames = `${buffer}${chunk}`.split("\n\n");
		buffer = frames.pop() ?? "";
		for (const frame of frames) {
			const data = frame
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).replace(/^ /, ""))
				.join("\n");
			if (data !== "") yield data;
		}
	}
}

const parseEvent = (data: string): MachineEvent | undefined => {
	try {
		return MachineEvent.safeParse(JSON.parse(data)).data;
	} catch {
		return undefined;
	}
};

const createStepSender = (send: (steps: RunStep[]) => Promise<void>) => {
	let waiting: RunStep[] = [];
	let flight: Promise<void> | undefined;
	const pump = async () => {
		while (waiting.length > 0) {
			const batch = waiting;
			waiting = [];
			await send(batch);
		}
		flight = undefined;
	};
	return {
		push: (step: RunStep) => {
			waiting.push(step);
			flight ??= pump();
		},
		drained: async () => {
			await flight;
		},
	};
};

export const runMachine = async ({
	serverUrl,
	token,
	workspaceDir,
	runners,
	log,
	signal,
	retryDelaysMs = defaultRetryDelaysMs,
}: MachineOptions): Promise<void> => {
	const authorization = `Bearer ${token}`;
	const jobs = new Map<RunId, AbortController>();
	const settling = new Set<Promise<void>>();
	const server = new URL(serverUrl);
	if (server.protocol === "http:" && !isLoopbackHostname(server.hostname)) {
		log.warn("machine.unencrypted_server", {
			serverUrl,
			hint: "The machine token and the agent's work cross the network unencrypted. Use the server's https:// address if it has one.",
		});
	}

	const postOnce = async (
		path: string,
		body: unknown,
	): Promise<Delivery | "retry"> => {
		try {
			const response = await fetch(new URL(path, serverUrl), {
				method: "POST",
				headers: { authorization, "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(postTimeoutMs),
			});
			await response.body?.cancel();
			if (response.ok) return "delivered";
			if (response.status === 429 || response.status >= 500) {
				log.error("machine.post_failed", { path, status: response.status });
				return "retry";
			}
			log.error("machine.post_refused", { path, status: response.status });
			return "refused";
		} catch (error) {
			log.error("machine.post_failed", { path, error });
			return "retry";
		}
	};

	const post = async (path: string, body: unknown): Promise<Delivery> => {
		for (const delayMs of [...retryDelaysMs, undefined]) {
			const outcome = await postOnce(path, body);
			if (outcome !== "retry") return outcome;
			if (delayMs === undefined || signal.aborted) break;
			log.info("machine.post_retrying", { path, inMs: delayMs });
			await sleep(delayMs, undefined, { signal }).catch(() => {});
		}
		return "undelivered";
	};

	const runJob = async (
		job: MachineJob,
		jobSignal: AbortSignal,
		dropConnection: () => void,
	) => {
		const steps = createStepSender(async (batch) => {
			await post(paths.machineSteps(job.runId), { steps: batch });
		});
		log.info("machine.job_started", { runId: job.runId });
		const result = await hidingWorkspace(runners[job.agent.runner])(
			{
				prompt: job.prompt,
				systemPrompt: job.systemPrompt,
				workspaceDir,
				model: job.agent.model,
				signal: jobSignal,
			},
			(step) => {
				if (!jobSignal.aborted) steps.push(step);
			},
		).then(
			({ reply }): MachineResultRequest => ({ kind: "replied", reply }),
			(error: unknown): MachineResultRequest => ({
				kind: "failed",
				failure: runnerFailureOf(error),
			}),
		);
		await steps.drained();
		log.info("machine.job_finished", {
			runId: job.runId,
			result: jobSignal.aborted ? "aborted" : result.kind,
		});
		if (jobSignal.aborted) return;
		const delivery = await post(paths.machineResult(job.runId), result);
		if (delivery === "undelivered") {
			log.error("machine.result_undelivered", {
				runId: job.runId,
				hint: "Reconnecting, so the server fails this run instead of waiting for it.",
			});
			dropConnection();
		}
	};

	const handle = (
		event: MachineEvent,
		dropConnection: () => void,
	): "listening" | "replaced" => {
		switch (event.kind) {
			case "job": {
				const { runId } = event.job;
				if (jobs.has(runId)) return "listening";
				const controller = new AbortController();
				jobs.set(runId, controller);
				const done = runJob(
					event.job,
					controller.signal,
					dropConnection,
				).finally(() => {
					jobs.delete(runId);
					settling.delete(done);
				});
				settling.add(done);
				return "listening";
			}
			case "cancel":
				jobs.get(event.runId)?.abort();
				return "listening";
			case "replaced":
				return "replaced";
			default: {
				const _exhaustive: never = event;
				return _exhaustive;
			}
		}
	};

	const listen = async (): Promise<
		"rejected" | "opened" | "unreachable" | "replaced"
	> => {
		const connection = new AbortController();
		const dropConnection = () => connection.abort();
		let response: Response;
		try {
			response = await fetch(new URL(paths.machineJobs, serverUrl), {
				headers: { authorization, accept: "text/event-stream" },
				signal: AbortSignal.any([signal, connection.signal]),
			});
		} catch (error) {
			if (!signal.aborted) log.error("machine.connect_failed", { error });
			return "unreachable";
		}
		if (response.status === 401) return "rejected";
		if (!response.ok || response.body === null) {
			log.error("machine.connect_refused", { status: response.status });
			await response.body?.cancel();
			return "unreachable";
		}
		log.info("machine.connected", { serverUrl, workspaceDir });
		try {
			for await (const data of frameData(response.body)) {
				const event = parseEvent(data);
				if (event === undefined) log.error("machine.event_invalid", { data });
				else if (handle(event, dropConnection) === "replaced") {
					return "replaced";
				}
			}
		} catch (error) {
			if (!signal.aborted && !connection.signal.aborted) {
				log.error("machine.stream_failed", { error });
			}
		} finally {
			for (const controller of jobs.values()) controller.abort();
		}
		log.info("machine.disconnected", { serverUrl });
		return "opened";
	};

	let backoffMs = minBackoffMs;
	try {
		while (!signal.aborted) {
			const outcome = await listen();
			switch (outcome) {
				case "rejected":
					throw new MachineTokenRejectedError(serverUrl);
				case "replaced":
					throw new MachineReplacedError(serverUrl);
				case "opened":
					backoffMs = minBackoffMs;
					break;
				case "unreachable":
					break;
				default: {
					const _exhaustive: never = outcome;
					return _exhaustive;
				}
			}
			if (signal.aborted) break;
			log.info("machine.reconnecting", { inMs: backoffMs });
			await sleep(backoffMs, undefined, { signal }).catch(() => {});
			backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
		}
	} finally {
		await Promise.allSettled(settling);
	}
};
