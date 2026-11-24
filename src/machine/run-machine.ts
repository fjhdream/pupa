import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "../server/log.ts";
import type { Runners } from "../server/runs.ts";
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

export type MachineOptions = {
	serverUrl: string;
	token: MachineToken;
	workspaceDir: string;
	runners: Runners;
	log: Logger;
	signal: AbortSignal;
};

export class MachineTokenRejectedError extends Error {
	override name = "MachineTokenRejectedError";

	constructor(serverUrl: string) {
		super(
			`${serverUrl} rejected this machine token. It may have been revoked. Create a new machine in Pupa and start again with its token.`,
		);
	}
}

const describeError = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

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
}: MachineOptions): Promise<void> => {
	const authorization = `Bearer ${token}`;
	const jobs = new Map<RunId, AbortController>();
	const settling = new Set<Promise<void>>();

	const post = async (path: string, body: unknown) => {
		try {
			const response = await fetch(new URL(path, serverUrl), {
				method: "POST",
				headers: { authorization, "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(postTimeoutMs),
			});
			await response.body?.cancel();
			if (!response.ok) {
				log.error("machine.post_refused", { path, status: response.status });
			}
		} catch (error) {
			log.error("machine.post_failed", { path, error });
		}
	};

	const runJob = async (job: MachineJob, jobSignal: AbortSignal) => {
		const steps = createStepSender((batch) =>
			post(paths.machineSteps(job.runId), { steps: batch }),
		);
		log.info("machine.job_started", { runId: job.runId });
		const result = await runners[job.agent.runner](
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
				error: describeError(error),
			}),
		);
		await steps.drained();
		log.info("machine.job_finished", {
			runId: job.runId,
			result: jobSignal.aborted ? "aborted" : result.kind,
		});
		if (!jobSignal.aborted) await post(paths.machineResult(job.runId), result);
	};

	const handle = (event: MachineEvent) => {
		switch (event.kind) {
			case "job": {
				const { runId } = event.job;
				if (jobs.has(runId)) return;
				const controller = new AbortController();
				jobs.set(runId, controller);
				const done = runJob(event.job, controller.signal).finally(() => {
					jobs.delete(runId);
					settling.delete(done);
				});
				settling.add(done);
				return;
			}
			case "cancel":
				jobs.get(event.runId)?.abort();
				return;
			default: {
				const _exhaustive: never = event;
				return _exhaustive;
			}
		}
	};

	const listen = async (): Promise<"rejected" | "opened" | "unreachable"> => {
		let response: Response;
		try {
			response = await fetch(new URL(paths.machineJobs, serverUrl), {
				headers: { authorization, accept: "text/event-stream" },
				signal,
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
				else handle(event);
			}
		} catch (error) {
			if (!signal.aborted) log.error("machine.stream_failed", { error });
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
