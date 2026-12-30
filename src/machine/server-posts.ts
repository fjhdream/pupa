import { setTimeout as sleep } from "node:timers/promises";
import type { RunStep } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	type MachineResultRequest,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import type { Logger } from "../runtime/log.ts";
import type { Connection } from "./connection.ts";
import type { MachineDiagnostics, MachineFenceKind } from "./diagnostics.ts";
import type { TrackedJob } from "./job-table.ts";
import {
	causeOf,
	errorCodeOf,
	type MachineServer,
	postJson,
} from "./server-requests.ts";

const maxSteadyDelayMs = 1_000;
const maxResultTextBytes = 128 * 1024;
const cutNotice = `\n\n[Cut here. A machine sends at most ${maxResultTextBytes / 1024} kB of text to Pupa.]`;

type Delivery =
	| { kind: "delivered" }
	// Pupa no longer waits for this run.
	| { kind: "not_waiting" }
	| { kind: "refused"; status: number }
	// The program or the job stopped.
	| { kind: "cancelled" }
	| { kind: "given_up" };

type PostingJob = Pick<TrackedJob, "runId" | "epoch" | "signal">;

/** Sends the steps of one run, in order and in batches. */
export interface StepSender {
	push(step: RunStep): void;
	/** Resolves once every step is sent, or the server keeps failing on them. */
	drained(): Promise<void>;
}

/** What this program tells the server about its runs. */
export interface ServerPosts {
	stepSender(job: PostingJob): StepSender;
	/** Posts the result of a run until the server has taken it. */
	settle(job: PostingJob, result: MachineResultRequest): Promise<void>;
}

const encoder = new TextEncoder();

function jsonBytes(text: string): number {
	return Buffer.byteLength(JSON.stringify(text));
}

function fitted(text: string): string {
	if (jsonBytes(text) <= maxResultTextBytes) return text;
	let room = maxResultTextBytes - jsonBytes(cutNotice);
	for (;;) {
		const { read } = encoder.encodeInto(text, new Uint8Array(room));
		const cut = `${text.slice(0, read)}${cutNotice}`;
		const size = jsonBytes(cut);
		if (size <= maxResultTextBytes) return cut;
		room = Math.min(room - 1, Math.floor((room * maxResultTextBytes) / size));
	}
}

function fit(result: MachineResultRequest): MachineResultRequest {
	switch (result.kind) {
		case "replied":
			return { ...result, reply: fitted(result.reply) };
		case "failed":
			return {
				kind: "failed",
				failure: { ...result.failure, detail: fitted(result.failure.detail) },
			};
		default: {
			const _exhaustive: never = result;
			return _exhaustive;
		}
	}
}

/** A server from before epochs hands out jobs without one. */
function epochOf({ epoch }: PostingJob): { epoch?: number } {
	return epoch > 0 ? { epoch } : {};
}

function fenceKindOf(
	path: string,
	fenceReason: string | undefined,
): MachineFenceKind | undefined {
	switch (fenceReason) {
		case "steps_fenced":
		case "result_fenced":
			return fenceReason;
		case undefined:
			if (path.endsWith("/steps")) return "steps_fenced";
			return path.endsWith("/result") ? "result_fenced" : undefined;
		default:
			return "other";
	}
}

export function createServerPosts({
	server,
	connection,
	graceMs,
	retryDelaysMs,
	log,
	diagnostics,
}: {
	server: MachineServer;
	connection: Connection;
	graceMs: number;
	retryDelaysMs: readonly number[];
	log: Logger;
	diagnostics: MachineDiagnostics;
}): ServerPosts {
	const steadyDelayMs = Math.min(
		maxSteadyDelayMs,
		Math.max(10, (retryDelaysMs.at(-1) ?? maxSteadyDelayMs) * 2),
	);

	async function postOnce(
		path: string,
		body: unknown,
		signal: AbortSignal,
	): Promise<Delivery | { kind: "retry" }> {
		const sentTraceId = newId.trace();
		try {
			const { response, correlation, fenceReason } = await postJson(
				server,
				path,
				body,
				{ traceId: sentTraceId, requestClass: "control-post", signal },
			);
			const { traceId } = correlation;
			diagnostics.recordTrace(traceId, correlation);
			const code = await errorCodeOf(response);
			const { status } = response;
			if (response.ok) return { kind: "delivered" };
			if (status === 404 && code === "not_found") {
				const kind = fenceKindOf(path, fenceReason);
				const reason = fenceReason ?? kind;
				if (kind !== undefined) {
					diagnostics.recordFence({
						kind,
						status,
						reason: fenceReason ?? kind,
						...correlation,
						path,
					});
				}
				log.info("machine.post_not_awaited", {
					path,
					...correlation,
					...(reason === undefined ? {} : { fenceReason: reason }),
					hint: "Pupa no longer waits for this run.",
				});
				return { kind: "not_waiting" };
			}
			const retry = status === 429 || status >= 500;
			const event = retry ? "machine.post_failed" : "machine.post_refused";
			diagnostics.hub.recordEvent({
				level: "error",
				domain: "machine_runs",
				event,
				traceId,
				fields: {
					path,
					status,
					...(retry || code === undefined ? {} : { code }),
				},
			});
			log.error(event, { path, status, ...(retry ? {} : { code }), traceId });
			return retry ? { kind: "retry" } : { kind: "refused", status };
		} catch (error) {
			if (signal.aborted) return { kind: "cancelled" };
			log.error("machine.post_failed", {
				path,
				traceId: sentTraceId,
				error,
				cause: causeOf(error),
			});
			return { kind: "retry" };
		}
	}

	/** Posts until the server gives an answer that another try cannot change. */
	async function postUntilAnswered(
		path: string,
		body: unknown,
		signal: AbortSignal,
		goOn: () => boolean,
	): Promise<Delivery> {
		for (let attempt = 0; !signal.aborted; attempt += 1) {
			const delivery = await postOnce(path, body, signal);
			if (delivery.kind !== "retry") return delivery;
			if (!goOn()) return { kind: "given_up" };
			const delayMs = retryDelaysMs[attempt] ?? steadyDelayMs;
			log.info("machine.post_retrying", { path, inMs: delayMs });
			await sleep(delayMs, undefined, { signal }).catch(() => {
				// The loop ends on the signal.
			});
		}
		return { kind: "cancelled" };
	}

	function stepSender(job: PostingJob): StepSender {
		const path = machinePaths.steps(job.runId);
		let waiting: RunStep[] = [];
		let batch = 0;
		let flight: Promise<void> | undefined;
		let runEndedAt = Number.POSITIVE_INFINITY;
		// The result waits for the steps. While the server is away that is right,
		// but steps it fails on for the whole grace must not hold the result.
		function goOn() {
			return connection.upFor(runEndedAt) < graceMs;
		}
		async function pump() {
			while (waiting.length > 0) {
				const steps = waiting;
				waiting = [];
				const { kind } = await postUntilAnswered(
					path,
					{ batch, steps, ...epochOf(job) },
					job.signal,
					goOn,
				);
				if (kind === "given_up") {
					log.error("machine.steps_dropped", {
						runId: job.runId,
						batch,
						count: steps.length,
					});
				}
				batch += 1;
			}
			flight = undefined;
		}
		return {
			push: (step) => {
				waiting.push(step);
				flight ??= pump();
			},
			drained: async () => {
				runEndedAt = Date.now();
				await flight;
			},
		};
	}

	async function settle(job: PostingJob, result: MachineResultRequest) {
		const startedAt = Date.now();
		let dropped = false;
		function goOn() {
			if (!dropped && connection.upFor(startedAt) >= graceMs) {
				dropped = true;
				connection.drop();
			}
			return true;
		}
		function send(next: MachineResultRequest) {
			return postUntilAnswered(
				machinePaths.result(job.runId),
				{ ...fit(next), ...epochOf(job) },
				job.signal,
				goOn,
			);
		}
		const delivery = await send(result);
		if (delivery.kind !== "refused") return;
		const second = await send({
			kind: "failed",
			failure: {
				reason: "agent",
				detail: `Pupa refused the result this machine sent for the run (HTTP ${delivery.status}).`,
			},
		});
		if (second.kind === "refused") connection.drop();
	}

	return { stepSender, settle };
}
