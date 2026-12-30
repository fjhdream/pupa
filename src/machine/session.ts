import { setTimeout as sleep } from "node:timers/promises";
import { runnerOrder } from "../../packages/contract/src/events.ts";
import {
	type MachineConnectionId,
	newId,
	type TraceId,
} from "../../packages/contract/src/ids.ts";
import {
	MachineHeartbeatResponse,
	MachineHurry,
	type MachineJob,
	type MachineProgramsReport,
	MachinePullResponse,
	type MachineSyncTask,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";
import type { MachineMount } from "../../packages/contract/src/workspaces.ts";
import type { Logger } from "../runtime/log.ts";
import type { Connection } from "./connection.ts";
import type { MachineDiagnostics } from "./diagnostics.ts";
import type { JobTable } from "./job-table.ts";
import { ProbeAbortedError } from "./probe.ts";
import {
	causeOf,
	type MachineServer,
	postJson,
	readBoundedJson,
	type ServerAnswer,
} from "./server-requests.ts";
import {
	isRedirectTransportError,
	isRetryableTransportError,
	MachineTransportNetworkError,
} from "./transport.ts";

export const minBackoffMs = 1_000;
export const maxBackoffMs = 30_000;
const pullWaitMs = 4_000;
const maxCollateralPulls = 2;

export const maxFrameChars = 8 * 1024 * 1024;

export function maxPullChars(freeSlots: number): number {
	return maxFrameChars * Math.max(1, Math.min(freeSlots, 64));
}

type Programs = MachineProgramsReport["programs"];

export interface SessionOptions {
	readonly server: MachineServer;
	readonly workspacesRoot: string;
	readonly mounts: readonly MachineMount[];
	/** Finds out what the programs on this computer can do. */
	readonly check: (signal: AbortSignal) => Promise<Programs>;
	readonly untilRecheck: (() => Promise<void>) | undefined;
	readonly connection: Connection;
	readonly jobs: JobTable;
	readonly startJob: (job: MachineJob) => void;
	readonly startSync: (task: MachineSyncTask) => void;
	readonly onConnected: (() => void) | undefined;
	/** Runs after a pull, once nothing the server handed out can still be on its way. */
	readonly onPulled: () => void;
	readonly log: Logger;
	readonly diagnostics: MachineDiagnostics;
	/** Aborts when the program stops. */
	readonly signal: AbortSignal;
}

/** How a session ended. The first three also end the program. */
export type SessionOutcome =
	| "rejected"
	| "outdated"
	| "replaced"
	// It never registered.
	| "unreachable"
	// It registered, but ended on something that went wrong other than the
	// connection, before one pull worked. The next one would likely end alike.
	| "refused"
	// It worked, or at least nothing but the connection was in its way.
	| "opened";

type HeartbeatAnswer =
	| { kind: "ok"; leaseTtlMs: number }
	| { kind: "rejected" }
	| { kind: "outdated" }
	| { kind: "replaced" }
	| {
			kind: "failed";
			traceId: TraceId;
			status?: number;
			fenceReason?: string;
			/** What was thrown when no answer came. */
			error?: unknown;
	  };

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return sleep(ms, undefined, { signal }).catch(() => {
		// Callers look at the signal themselves.
	});
}

/** Notes a 401 or 426 with the ids that lead to it in the server's logs. */
function recordTurnedAway(
	diagnostics: MachineDiagnostics,
	event: "machine.token_rejected" | "machine.outdated",
	{ response, correlation }: ServerAnswer,
) {
	const { traceId, requestId, otelTraceId, edgeRequestId } = correlation;
	diagnostics.hub.recordEvent({
		level: "error",
		domain: "machine_runs",
		event,
		traceId,
		fields: {
			status: response.status,
			...(requestId === undefined
				? {
						...(otelTraceId === undefined ? {} : { otelTraceId }),
						...(edgeRequestId === undefined ? {} : { edgeRequestId }),
					}
				: { requestId }),
		},
	});
}

function recordReplaced(
	diagnostics: MachineDiagnostics,
	traceId: TraceId,
	connectionId: MachineConnectionId,
) {
	diagnostics.hub.recordEvent({
		level: "warn",
		domain: "machine_runs",
		event: "machine.replaced",
		traceId,
		fields: { connectionId },
	});
}

/** Tells the server this program is here, and stops the runs it no longer keeps. */
async function sendHeartbeat(
	{ server, mounts, jobs, log, diagnostics }: SessionOptions,
	connectionId: MachineConnectionId,
	signal: AbortSignal,
	{ register, programs }: { register: boolean; programs?: Programs },
): Promise<HeartbeatAnswer> {
	const runs = jobs.report();
	const body = {
		connectionId,
		register,
		contractVersion: String(contractVersion.machine),
		...(programs === undefined ? {} : { programs }),
		mounts,
		runs,
	};
	let traceId = newId.trace();
	function send(requestClass: "heartbeat" | "heartbeat-retry") {
		return postJson(server, machinePaths.heartbeat, body, {
			traceId,
			requestClass,
			signal,
		});
	}
	try {
		const answer = await send("heartbeat").catch((error: unknown) => {
			if (
				signal.aborted ||
				!isRetryableTransportError(error) ||
				isRedirectTransportError(error)
			) {
				throw error;
			}
			// A silent socket casts doubt on all the others. A broken one does not,
			// and a reset would cost the pull that is under way.
			if (!(error instanceof MachineTransportNetworkError)) {
				server.transport.resetPool("heartbeat_failed");
			}
			traceId = newId.trace();
			return send("heartbeat-retry");
		});
		const { response, correlation, fenceReason } = answer;
		const { status } = response;
		traceId = correlation.traceId;
		diagnostics.recordHeartbeat({ status, ...correlation });
		if (!response.ok) {
			await response.body?.cancel();
			if (status === 401) {
				recordTurnedAway(diagnostics, "machine.token_rejected", answer);
				return { kind: "rejected" };
			}
			if (status === 426) {
				recordTurnedAway(diagnostics, "machine.outdated", answer);
				return { kind: "outdated" };
			}
			if (status === 409) {
				const reason = fenceReason ?? "session_expired";
				diagnostics.recordFence({
					kind: "session_expired",
					status,
					reason,
					...correlation,
				});
				log.warn("machine.session_expired", {
					connectionId,
					status,
					fenceReason: reason,
					...correlation,
				});
			}
			return {
				kind: "failed",
				traceId,
				status,
				...(fenceReason === undefined ? {} : { fenceReason }),
			};
		}
		const parsed = MachineHeartbeatResponse.safeParse(
			await readBoundedJson(response, maxFrameChars),
		);
		if (!parsed.success) return { kind: "failed", traceId };
		if (parsed.data.replaced) {
			recordReplaced(diagnostics, traceId, connectionId);
			return { kind: "replaced" };
		}
		const { keepRunIds, abortRunIds, leaseTtlMs } = parsed.data;
		for (const { runId } of runs) {
			if (abortRunIds.includes(runId) || !keepRunIds.includes(runId)) {
				jobs.abort(runId);
			}
		}
		return { kind: "ok", leaseTtlMs };
	} catch (error) {
		diagnostics.hub.recordEvent({
			level: "error",
			domain: "machine_runs",
			event: "machine.heartbeat_failed",
			traceId,
			fields: { register },
		});
		return { kind: "failed", traceId, error };
	}
}

/** Registers with the server. Resolves with undefined when it cannot be reached. */
async function register(
	options: SessionOptions,
	connectionId: MachineConnectionId,
	signal: AbortSignal,
): Promise<Exclude<HeartbeatAnswer, { kind: "failed" }> | undefined> {
	const { log } = options;
	const maxAttempts = options.jobs.report().length > 0 ? 3 : 1;
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		if (attempt > 0) await pause(200, signal);
		if (signal.aborted) return undefined;
		const answer = await sendHeartbeat(options, connectionId, signal, {
			register: true,
		});
		if (answer.kind !== "failed") return answer;
		const { traceId, status, fenceReason, error } = answer;
		if (error !== undefined && !options.signal.aborted) {
			log.error("machine.connect_failed", {
				traceId,
				error,
				cause: causeOf(error),
			});
		} else if (status !== undefined) {
			log.error("machine.connect_refused", {
				status,
				traceId,
				...(fenceReason === undefined ? {} : { fenceReason }),
			});
		}
	}
	return undefined;
}

/** Registers, and works for the server until the connection ends. */
export async function runSession(
	options: SessionOptions,
): Promise<SessionOutcome> {
	const { server, connection, jobs, log, diagnostics } = options;
	const ending = new AbortController();
	const stop = AbortSignal.any([options.signal, ending.signal]);
	const connectionId = newId.machineConnection();
	connection.registering(() => ending.abort());
	diagnostics.setSessionState({ connectionId, online: false });

	const registered = await register(options, connectionId, stop);
	if (registered?.kind !== "ok") {
		connection.down();
		return registered?.kind ?? "unreachable";
	}

	jobs.connected();
	connection.up();
	diagnostics.setSessionState({ connectionId, online: true });
	log.info("machine.connected", {
		serverUrl: server.serverUrl,
		workspacesRoot: options.workspacesRoot,
		mounts: options.mounts.map((mount) => mount.name),
	});
	options.onConnected?.();

	let outcome: SessionOutcome = "opened";
	let pulled = false;

	function end(next: SessionOutcome) {
		// The program must also stop when it hears that late.
		const stopsProgram = next === "replaced" || next === "outdated";
		if (stopsProgram || !stop.aborted) outcome = next;
		ending.abort();
	}

	function endOnRefusal() {
		end(pulled ? "opened" : "refused");
	}

	/** Ends the session on every answer but a good one. */
	function endUnlessOk(answer: HeartbeatAnswer) {
		switch (answer.kind) {
			case "ok":
				return;
			case "replaced":
			case "outdated":
				end(answer.kind);
				return;
			case "rejected":
				// The next registration hears whether the token is really gone.
				endOnRefusal();
				return;
			case "failed":
				if (answer.error === undefined) {
					endOnRefusal();
				} else {
					end("opened");
				}
				return;
			default: {
				const _exhaustive: never = answer;
				return _exhaustive;
			}
		}
	}

	/** Resolves with what the page now shows, or nothing when the session ends. */
	async function checkAndReport(
		earlier?: Programs,
	): Promise<Programs | undefined> {
		let programs: Programs;
		try {
			programs = await options.check(stop);
		} catch (error) {
			if (stop.aborted || error instanceof ProbeAbortedError) return undefined;
			log.error("machine.probe_failed", { error });
			if (earlier === undefined) endOnRefusal();
			return earlier;
		}
		for (const runner of runnerOrder) {
			// A busy computer may not answer in time. That is no news about a
			// program that worked.
			if (
				programs[runner].problem === "timeout" &&
				earlier?.[runner].loggedIn
			) {
				programs[runner] = earlier[runner];
			}
		}
		let delayMs = minBackoffMs;
		let logged = false;
		while (!stop.aborted) {
			const answer = await sendHeartbeat(options, connectionId, stop, {
				register: false,
				programs,
			});
			if (answer.kind === "ok") {
				log.info("machine.programs_reported", {
					claudeCode: programs["claude-code"].loggedIn,
					codex: programs.codex.loggedIn,
					cursor: programs.cursor.loggedIn,
					antigravity: programs.antigravity.loggedIn,
				});
				return programs;
			}
			const canRetry =
				answer.kind === "failed" &&
				answer.status !== 400 &&
				answer.status !== 409;
			if (!canRetry) {
				if (answer.kind === "failed" && answer.status === 400) {
					log.error("machine.programs_rejected", {
						status: answer.status,
						traceId: answer.traceId,
					});
				}
				endUnlessOk(answer);
				return undefined;
			}
			if (!logged) {
				log.error("machine.programs_unreported", {
					traceId: answer.traceId,
					...(answer.status === undefined ? {} : { status: answer.status }),
				});
				logged = true;
			}
			await pause(delayMs, stop);
			delayMs = Math.min(delayMs * 2, maxBackoffMs);
		}
		return undefined;
	}

	async function keepProgramsReported() {
		const { untilRecheck } = options;
		const ended = new Promise<void>((resolve) => {
			stop.addEventListener("abort", () => resolve(), { once: true });
		});
		let reported = await checkAndReport();
		while (untilRecheck !== undefined && reported !== undefined) {
			await Promise.race([untilRecheck(), ended]);
			if (stop.aborted) return;
			reported = await checkAndReport(reported);
		}
	}

	async function keepAlive(everyMs: number) {
		while (!stop.aborted) {
			await pause(everyMs, stop);
			if (stop.aborted) return;
			endUnlessOk(
				await sendHeartbeat(options, connectionId, stop, { register: false }),
			);
		}
	}

	let collateralPulls = 0;

	/** Takes what the server has for this machine. Ends the session when it cannot. */
	async function pull(freeSlots: number, waitMs: number): Promise<void> {
		const sentTraceId = newId.trace();
		try {
			const answer = await postJson(
				server,
				machinePaths.pull,
				{ connectionId, freeSlots, waitMs },
				{ traceId: sentTraceId, requestClass: "pull", waitMs, signal: stop },
			);
			const { response, correlation, fenceReason } = answer;
			const { traceId } = correlation;
			diagnostics.recordTrace(traceId, correlation);
			if (!response.ok) {
				await response.body?.cancel();
				if (response.status === 426) {
					end("outdated");
					return;
				}
				if (response.status !== 401) {
					diagnostics.hub.recordEvent({
						level: "warn",
						domain: "machine_runs",
						event: "machine.pull_failed",
						traceId,
						fields: {
							status: response.status,
							...(fenceReason === undefined ? {} : { fenceReason }),
						},
					});
				}
				endOnRefusal();
				return;
			}
			const parsed = MachinePullResponse.safeParse(
				await readBoundedJson(response, maxPullChars(freeSlots)),
			);
			if (!parsed.success) {
				endOnRefusal();
				return;
			}
			collateralPulls = 0;
			pulled = true;
			if (parsed.data.replaced) {
				recordReplaced(diagnostics, traceId, connectionId);
				end("replaced");
				return;
			}
			for (const runId of parsed.data.abortRunIds) {
				jobs.abort(runId);
			}
			for (const job of parsed.data.jobs) {
				options.startJob(job);
			}
			for (const task of parsed.data.syncTasks) {
				options.startSync(task);
			}
		} catch (error) {
			if (stop.aborted) return;
			// Another request found its socket dead, and took this one down too.
			if (
				error instanceof MachineTransportNetworkError &&
				error.evictedByPoolReset &&
				collateralPulls < maxCollateralPulls
			) {
				collateralPulls += 1;
				await pause(50, stop);
				return;
			}
			log.error("machine.stream_failed", {
				traceId: sentTraceId,
				error,
				cause: causeOf(error),
			});
			end("opened");
		}
	}

	let quickPull: Promise<void> | undefined;
	let quickPullAgain = false;

	// The long pull told the server that every slot was taken. When one frees
	// meanwhile, a second pull that does not wait asks for the next job.
	function pullForFreedSlot() {
		if (stop.aborted) return;
		quickPullAgain = true;
		quickPull ??= pullWhileSlotsFree().finally(() => {
			quickPull = undefined;
		});
	}

	async function pullWhileSlotsFree() {
		while (quickPullAgain && !stop.aborted && jobs.freeSlots() > 0) {
			quickPullAgain = false;
			await pull(jobs.freeSlots(), 0);
		}
	}

	async function keepPulling() {
		try {
			while (!stop.aborted) {
				await quickPull;
				if (stop.aborted) return;
				const freeSlots = jobs.freeSlots();
				if (freeSlots === 0) jobs.onSlotFreed(pullForFreedSlot);
				await pull(freeSlots, pullWaitMs);
				jobs.onSlotFreed(undefined);
				if (!stop.aborted && quickPull === undefined) options.onPulled();
			}
		} finally {
			jobs.onSlotFreed(undefined);
			await quickPull;
		}
	}

	const heartbeatMs = Math.min(
		5_000,
		Math.max(30, Math.floor(registered.leaseTtlMs / 3)),
	);
	try {
		await Promise.all([
			keepProgramsReported(),
			keepAlive(heartbeatMs),
			keepPulling(),
		]);
	} finally {
		connection.down();
		diagnostics.setSessionState({ online: false });
		ending.abort();
		jobs.disconnected();
	}
	log.info("machine.disconnected", { serverUrl: server.serverUrl });
	return outcome;
}

/**
 * Waits before the next session. Asks the server every second whether someone
 * clicked reconnect, and then waits no longer.
 */
export async function waitToReconnect(
	totalMs: number,
	{
		server,
		diagnostics,
		signal,
	}: Pick<SessionOptions, "server" | "diagnostics" | "signal">,
): Promise<void> {
	const until = Date.now() + totalMs;
	let left = totalMs;
	while (left > 0) {
		await pause(Math.min(1_000, left), signal);
		if (signal.aborted || Date.now() >= until) return;
		try {
			const { response, correlation } = await postJson(
				server,
				machinePaths.hurry,
				{},
				{ traceId: newId.trace(), requestClass: "hurry", signal },
			);
			diagnostics.recordTrace(correlation.traceId, correlation);
			if (!response.ok) {
				await response.body?.cancel();
			} else if (MachineHurry.parse(await response.json()).hurry) {
				return;
			}
		} catch {
			// The server is still away. The wait goes on.
		}
		left = until - Date.now();
	}
}
