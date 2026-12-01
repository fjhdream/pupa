import { setTimeout as sleep } from "node:timers/promises";
import {
	ApiError,
	type ApiErrorCode,
} from "../../packages/contract/src/errors.ts";
import type { RunStep } from "../../packages/contract/src/events.ts";
import type { RunId } from "../../packages/contract/src/ids.ts";
import { MachineConnectionId } from "../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../packages/contract/src/images.ts";
import {
	MachineEvent,
	MachineHeldClaim,
	type MachineJob,
	type MachineProgramsReport,
	type MachineResultRequest,
	type MachineStepsRequest,
	type MachineToken,
	machineConnectionHeader,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { runPermissions } from "../../packages/contract/src/permissions.ts";
import { offersThinking } from "../../packages/contract/src/thinking.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import type { Logger } from "../runtime/log.ts";
import { isLoopbackHostname } from "../runtime/loopback.ts";
import { hidingWorkspace, type Runners } from "../runtime/runner.ts";
import { runnerFailureOf } from "../runtime/runner-failure.ts";
import { stopRememberedChildren } from "../runtime/runners/command.ts";
import {
	removeStagedImages,
	stageImageFiles,
} from "../runtime/staged-images.ts";
import { ProbeAbortedError, probePrograms, runProbeCommand } from "./probe.ts";

const minBackoffMs = 1_000;
const maxBackoffMs = 30_000;
const postTimeoutMs = 30_000;
const defaultRetryDelaysMs = [250, 500, 1_000, 2_000];
const maxJobs = 8;
const maxBusyReports = 32;
const maxResultTextBytes = 128 * 1024;
const maxErrorChars = 16 * 1024;
export const maxFrameChars = 8 * 1024 * 1024;
const cutNotice = `\n\n[Cut here. A machine sends at most ${maxResultTextBytes / 1024} kB of text to Pupa.]`;

export type MachineOptions = {
	serverUrl: string;
	token: MachineToken;
	workspaceDir: string;
	runners: Runners;
	log: Logger;
	signal: AbortSignal;
	retryDelaysMs?: readonly number[];
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	graceMs?: number;
	childrenDir?: string;
};

export class MachineTokenRejectedError extends Error {
	override name = "MachineTokenRejectedError";

	constructor(serverUrl: string) {
		super(
			`${serverUrl} rejected this machine token. It may have been revoked. Create a new machine in Pupa and start again with its token.`,
		);
	}
}

export class MachineOutdatedError extends Error {
	override name = "MachineOutdatedError";

	constructor(serverUrl: string) {
		super(
			`${serverUrl} no longer serves this version of the machine program. Update Pupa's code on this computer (git pull, then pnpm install) and start the machine again.`,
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

type Delivery =
	| { kind: "delivered" }
	| { kind: "not_waiting" }
	| { kind: "cancelled" }
	| { kind: "refused"; status: number }
	| { kind: "undelivered" };

type Connection = {
	signal: AbortSignal;
	drop: () => void;
	busyReports: number;
};

const frameTooLarge = () =>
	new Error(
		`The server sent a stream frame longer than ${maxFrameChars} characters.`,
	);

async function* frameData(
	body: NonNullable<Response["body"]>,
): AsyncGenerator<string> {
	let buffer = "";
	for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
		const from = Math.max(0, buffer.length - 1);
		buffer += chunk;
		for (
			let end = buffer.indexOf("\n\n", from);
			end !== -1;
			end = buffer.indexOf("\n\n")
		) {
			if (end > maxFrameChars) throw frameTooLarge();
			const data = buffer
				.slice(0, end)
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).replace(/^ /, ""))
				.join("\n");
			buffer = buffer.slice(end + 2);
			if (data !== "") yield data;
		}
		if (buffer.length > maxFrameChars) throw frameTooLarge();
	}
}

const errorCodeOf = async (
	response: Response,
): Promise<ApiErrorCode | undefined> => {
	if (response.ok || response.body === null) {
		await response.body?.cancel();
		return undefined;
	}
	let text = "";
	for await (const chunk of response.body.pipeThrough(
		new TextDecoderStream(),
	)) {
		text += chunk;
		if (text.length > maxErrorChars) return undefined;
	}
	try {
		return ApiError.safeParse(JSON.parse(text)).data?.error.code;
	} catch {
		return undefined;
	}
};

const causeOf = (error: unknown) =>
	error instanceof Error ? error.cause : undefined;

const parseEvent = (data: string): MachineEvent | undefined => {
	try {
		return MachineEvent.safeParse(JSON.parse(data)).data;
	} catch {
		return undefined;
	}
};

const encoder = new TextEncoder();
const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text));

const fitted = (text: string): string => {
	if (jsonBytes(text) <= maxResultTextBytes) return text;
	let room = maxResultTextBytes - jsonBytes(cutNotice);
	for (;;) {
		const { read } = encoder.encodeInto(text, new Uint8Array(room));
		const cut = `${text.slice(0, read)}${cutNotice}`;
		const size = jsonBytes(cut);
		if (size <= maxResultTextBytes) return cut;
		room = Math.min(room - 1, Math.floor((room * maxResultTextBytes) / size));
	}
};

const fit = (result: MachineResultRequest): MachineResultRequest => {
	switch (result.kind) {
		case "replied":
			return { kind: "replied", reply: fitted(result.reply) };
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
};

const failure = (detail: string): MachineResultRequest => ({
	kind: "failed",
	failure: { reason: "agent", detail },
});

const createStepSender = (
	send: (request: MachineStepsRequest) => Promise<unknown>,
) => {
	let waiting: RunStep[] = [];
	let batch = 0;
	let flight: Promise<void> | undefined;
	const pump = async () => {
		while (waiting.length > 0) {
			const steps = waiting;
			waiting = [];
			await send({ batch, steps });
			batch += 1;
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
	probe,
	graceMs = 120_000,
	childrenDir,
}: MachineOptions): Promise<void> => {
	const check =
		probe ??
		((stop: AbortSignal) =>
			probePrograms(stop, runProbeCommand, { workspaceDir }));
	stopRememberedChildren(childrenDir);
	const authorization = `Bearer ${token}`;
	const versioned = { [contractHeader]: String(contractVersion.machine) };
	const jobs = new Map<RunId, AbortController>();
	const settling = new Set<Promise<void>>();
	let dropCurrent = () => {};
	let streamHealthy = false;
	const exited = new Set<RunId>();
	let localGrace: ReturnType<typeof setTimeout> | undefined;
	let outageAt: number | undefined;
	const noteOutage = () => {
		if (outageAt === undefined) outageAt = Date.now();
		if (localGrace !== undefined || jobs.size === 0) return;
		localGrace = setTimeout(() => {
			localGrace = undefined;
			outageAt = undefined;
			for (const controller of jobs.values()) controller.abort();
			dropCurrent();
			log.info("machine.grace_elapsed");
		}, graceMs);
		localGrace.unref();
	};
	const clearLocalGrace = () => {
		clearTimeout(localGrace);
		localGrace = undefined;
		outageAt = undefined;
	};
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
		cancel: AbortSignal | undefined,
	): Promise<Delivery | { kind: "retry" }> => {
		const timeout = AbortSignal.timeout(postTimeoutMs);
		try {
			const response = await fetch(new URL(path, serverUrl), {
				method: "POST",
				headers: {
					...versioned,
					authorization,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
				redirect: "error",
				signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
			});
			const code = await errorCodeOf(response);
			const { status } = response;
			if (response.ok) return { kind: "delivered" };
			if (status === 404 && code === "not_found") {
				log.info("machine.post_not_awaited", {
					path,
					hint: "Pupa no longer waits for this run.",
				});
				return { kind: "not_waiting" };
			}
			if (status === 429 || status >= 500) {
				log.error("machine.post_failed", { path, status });
				return { kind: "retry" };
			}
			log.error("machine.post_refused", { path, status, code });
			return { kind: "refused", status };
		} catch (error) {
			if (cancel?.aborted) return { kind: "cancelled" };
			log.error("machine.post_failed", { path, error, cause: causeOf(error) });
			return { kind: "retry" };
		}
	};

	const post = async (
		path: string,
		body: unknown,
		cancel?: AbortSignal,
	): Promise<Delivery> => {
		const stop = cancel ? AbortSignal.any([signal, cancel]) : signal;
		for (const delayMs of [...retryDelaysMs, undefined]) {
			const outcome = await postOnce(path, body, cancel);
			if (outcome.kind !== "retry") return outcome;
			if (delayMs === undefined || stop.aborted) break;
			log.info("machine.post_retrying", { path, inMs: delayMs });
			await sleep(delayMs, undefined, { signal: stop }).catch(() => {});
		}
		return cancel?.aborted ? { kind: "cancelled" } : { kind: "undelivered" };
	};

	const settle = async (
		runId: RunId,
		result: MachineResultRequest,
		dropConnection: () => void,
		cancel?: AbortSignal,
	) => {
		const path = machinePaths.result(runId);
		const stop = cancel ? AbortSignal.any([signal, cancel]) : signal;
		const started = Date.now();
		let dropped = false;
		let pending = result;
		while (!stop.aborted) {
			let delivery = await postOnce(path, pending, stop);
			if (delivery.kind === "refused") {
				pending = failure(
					`Pupa refused the result this machine sent for the run (HTTP ${delivery.status}).`,
				);
				delivery = await postOnce(path, pending, stop);
				if (delivery.kind === "refused") {
					dropConnection();
					return;
				}
			}
			if (
				delivery.kind === "delivered" ||
				delivery.kind === "not_waiting" ||
				delivery.kind === "cancelled"
			) {
				return;
			}
			if (!dropped && streamHealthy && Date.now() - started >= graceMs) {
				dropped = true;
				dropConnection();
			}
			await sleep(minBackoffMs, undefined, { signal: stop }).catch(() => {});
		}
	};

	const downloadImage = async (
		runId: RunId,
		image: MessageImage,
		cancel: AbortSignal,
	): Promise<Uint8Array | undefined> => {
		const timeout = AbortSignal.timeout(postTimeoutMs);
		try {
			const response = await fetch(
				new URL(machinePaths.jobImage(runId, image.id), serverUrl),
				{
					headers: { ...versioned, authorization },
					redirect: "error",
					signal: AbortSignal.any([timeout, cancel, signal]),
				},
			);
			if (!response.ok) return undefined;
			const bytes = new Uint8Array(await response.arrayBuffer());
			return bytes.byteLength === image.bytes ? bytes : undefined;
		} catch {
			return undefined;
		}
	};

	const runJob = async (
		job: MachineJob,
		jobSignal: AbortSignal,
		dropConnection: () => void,
	) => {
		const steps = createStepSender(async (request) => {
			while (!jobSignal.aborted) {
				const outcome = await post(
					machinePaths.steps(job.runId),
					request,
					jobSignal,
				);
				if (outcome.kind !== "undelivered") return;
				await sleep(200, undefined, { signal: jobSignal }).catch(() => {});
			}
		});
		log.info("machine.job_started", { runId: job.runId });
		const runner = runners[job.agent.runner];
		if (runner === undefined) {
			const program =
				job.agent.runner === "codex"
					? "Codex"
					: job.agent.runner === "cursor"
						? "Cursor"
						: job.agent.runner === "antigravity"
							? "Antigravity CLI"
							: "Claude Code";
			log.error("machine.runner_missing", {
				runId: job.runId,
				runner: job.agent.runner,
			});
			await settle(
				job.runId,
				failure(
					`这台机器的程序不能运行 ${program}。请更新机器程序后再 @ 它一次。`,
				),
				dropConnection,
			);
			return;
		}
		const images = job.images ?? [];
		let stagedDir: string | undefined;
		try {
			let staged: ReturnType<typeof stageImageFiles>;
			if (images.length > 0) {
				const files = [];
				for (const image of images) {
					const bytes = await downloadImage(job.runId, image, jobSignal);
					if (bytes === undefined) {
						await settle(
							job.runId,
							failure("图片没有下载到这台电脑，所以 Agent 没有运行。"),
							dropConnection,
						);
						return;
					}
					files.push({
						id: image.id,
						name: image.name,
						mediaType: image.mediaType,
						bytes,
					});
				}
				staged = stageImageFiles(files);
				stagedDir = staged?.dir;
			}
			const result = await hidingWorkspace(runner)(
				{
					prompt: job.prompt,
					systemPrompt: job.systemPrompt,
					workspaceDir: job.workspaceDir,
					model: job.agent.model,
					permissions: runPermissions(job.agent),
					...(offersThinking(job.agent.runner) &&
					job.agent.thinking?.runner === job.agent.runner
						? { thinking: job.agent.thinking }
						: {}),
					signal: jobSignal,
					...(staged === undefined ? {} : { images: staged.images }),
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
			exited.add(job.runId);
			await settle(job.runId, fit(result), dropConnection);
		} finally {
			removeStagedImages(stagedDir);
		}
	};

	const track = (work: Promise<void>) => {
		const done = work.finally(() => settling.delete(done));
		settling.add(done);
	};

	const handle = (
		event: MachineEvent,
		connection: Connection,
	): "listening" | "replaced" => {
		switch (event.kind) {
			case "job": {
				const { runId } = event.job;
				if (jobs.has(runId)) return "listening";
				if (jobs.size >= maxJobs) {
					if (connection.busyReports >= maxBusyReports) {
						log.error("machine.flooded", {
							runId,
							hint: `The server keeps sending jobs while ${maxBusyReports} refusals of jobs over the limit still wait to be delivered. Reconnecting, and dropping those refusals.`,
						});
						connection.drop();
						return "listening";
					}
					log.error("machine.busy", { runId, running: jobs.size });
					const busy = `This machine is already running ${maxJobs} jobs, the most it runs at once. Try again when one of them finishes.`;
					connection.busyReports += 1;
					track(
						settle(
							runId,
							failure(busy),
							connection.drop,
							connection.signal,
						).finally(() => {
							connection.busyReports -= 1;
						}),
					);
					return "listening";
				}
				const controller = new AbortController();
				jobs.set(runId, controller);
				track(
					runJob(event.job, controller.signal, () => dropCurrent()).finally(
						() => {
							jobs.delete(runId);
							exited.delete(runId);
						},
					),
				);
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

	const reportPrograms = async (
		connection: Connection,
		connectionId: MachineConnectionId,
	) => {
		const stop = AbortSignal.any([signal, connection.signal]);
		let programs: MachineProgramsReport["programs"];
		try {
			programs = await check(stop);
		} catch (error) {
			if (stop.aborted || error instanceof ProbeAbortedError) return;
			log.error("machine.probe_failed", { error });
			connection.drop();
			return;
		}
		if (stop.aborted) return;
		let delayMs = minBackoffMs;
		let logged = false;
		while (!stop.aborted) {
			const outcome = await postOnce(
				machinePaths.programs,
				{ connectionId, programs },
				connection.signal,
			);
			if (outcome.kind === "delivered") {
				log.info("machine.programs_reported", {
					claudeCode: programs["claude-code"].loggedIn,
					codex: programs.codex.loggedIn,
					cursor: programs.cursor.loggedIn,
					antigravity: programs.antigravity.loggedIn,
				});
				return;
			}
			if (outcome.kind === "cancelled" || stop.aborted) return;
			if (
				outcome.kind === "refused" &&
				(outcome.status === 400 || outcome.status === 401)
			) {
				log.error("machine.programs_rejected", { status: outcome.status });
				connection.drop();
				return;
			}
			if (!logged) {
				log.error("machine.programs_unreported", {
					outcome: outcome.kind,
					...(outcome.kind === "refused" ? { status: outcome.status } : {}),
				});
				logged = true;
			}
			await sleep(delayMs, undefined, { signal: stop }).catch(() => {});
			delayMs = Math.min(delayMs * 2, maxBackoffMs);
		}
	};

	const claimHeld = async (
		connection: Connection,
		connectionId: MachineConnectionId,
	) => {
		const runs = [...jobs.entries()].flatMap(([runId, controller]) => {
			const finished = exited.has(runId);
			if (controller.signal.aborted && !finished) return [];
			return [
				{
					runId,
					phase: finished ? ("exited" as const) : ("alive" as const),
				},
			];
		});
		if (runs.length === 0) {
			clearLocalGrace();
			return true;
		}
		try {
			const response = await fetch(new URL(machinePaths.held, serverUrl), {
				method: "POST",
				headers: {
					...versioned,
					authorization,
					"content-type": "application/json",
				},
				body: JSON.stringify({ connectionId, runs }),
				redirect: "error",
				signal: AbortSignal.any([
					AbortSignal.timeout(postTimeoutMs),
					connection.signal,
					signal,
				]),
			});
			if (!response.ok) {
				log.info("machine.held_unclaimed", { status: response.status });
				return false;
			}
			const claimed = MachineHeldClaim.safeParse(await response.json());
			if (!claimed.success) return false;
			clearLocalGrace();
			const accepted = new Set(claimed.data.runIds);
			for (const [runId, controller] of jobs) {
				if (!accepted.has(runId)) controller.abort();
			}
			return true;
		} catch (error) {
			if (!signal.aborted) log.error("machine.held_unclaimed", { error });
			return false;
		}
	};

	const listen = async (): Promise<
		"rejected" | "outdated" | "opened" | "unreachable" | "replaced"
	> => {
		const ending = new AbortController();
		const connection: Connection = {
			signal: ending.signal,
			drop: () => ending.abort(),
			busyReports: 0,
		};
		dropCurrent = () => connection.drop();
		let response: Response;
		try {
			response = await fetch(new URL(machinePaths.jobs, serverUrl), {
				headers: { ...versioned, authorization, accept: "text/event-stream" },
				redirect: "error",
				signal: AbortSignal.any([signal, connection.signal]),
			});
		} catch (error) {
			if (!signal.aborted) {
				log.error("machine.connect_failed", { error, cause: causeOf(error) });
			}
			return "unreachable";
		}
		if (response.status === 401) return "rejected";
		if (response.status === 426) {
			await response.body?.cancel();
			return "outdated";
		}
		if (!response.ok || response.body === null) {
			log.error("machine.connect_refused", { status: response.status });
			await response.body?.cancel();
			return "unreachable";
		}
		streamHealthy = true;
		log.info("machine.connected", { serverUrl, workspaceDir });
		const marked = MachineConnectionId.safeParse(
			response.headers.get(machineConnectionHeader),
		);
		if (marked.success) {
			let claimed = false;
			for (let attempt = 0; attempt < 3 && !claimed; attempt += 1) {
				if (signal.aborted || connection.signal.aborted) break;
				if (attempt > 0) {
					await sleep(200, undefined, {
						signal: AbortSignal.any([signal, connection.signal]),
					}).catch(() => {});
				}
				claimed = await claimHeld(connection, marked.data);
			}
			if (claimed) void reportPrograms(connection, marked.data);
			else if (!signal.aborted && !connection.signal.aborted) {
				connection.drop();
			}
		} else {
			log.error("machine.connection_unmarked", {
				hint: "The server did not name this connection, so its program check cannot be reported.",
			});
		}
		let replaced = false;
		try {
			for await (const data of frameData(response.body)) {
				if (connection.signal.aborted) break;
				const event = parseEvent(data);
				if (event === undefined) log.error("machine.event_invalid", { data });
				else if (handle(event, connection) === "replaced") {
					replaced = true;
					return "replaced";
				}
			}
		} catch (error) {
			if (!signal.aborted && !connection.signal.aborted) {
				log.error("machine.stream_failed", { error });
			}
		} finally {
			streamHealthy = false;
			connection.drop();
			// Any drop, with or without a child, reconnects every second for the
			// grace window. A child still running is stopped if that window ends.
			if (signal.aborted || replaced) {
				for (const controller of jobs.values()) controller.abort();
			} else {
				noteOutage();
			}
		}
		log.info("machine.disconnected", { serverUrl });
		return "opened";
	};

	const waitToReconnect = async (totalMs: number) => {
		let left = totalMs;
		while (left > 0 && !signal.aborted) {
			const slice = Math.min(1_000, left);
			const sleptAt = Date.now();
			await sleep(slice, undefined, { signal }).catch(() => {});
			left -= Date.now() - sleptAt;
			if (signal.aborted || left <= 0) return;
			const askedAt = Date.now();
			try {
				const response = await fetch(new URL(machinePaths.hurry, serverUrl), {
					method: "POST",
					headers: {
						...versioned,
						authorization,
						"content-type": "application/json",
					},
					body: "{}",
					redirect: "error",
					signal: AbortSignal.any([AbortSignal.timeout(2_000), signal]),
				});
				if (response.ok) {
					const body = (await response.json()) as { hurry?: boolean };
					if (body.hurry === true) return;
				}
			} catch {
				// The server is still unreachable. Keep the backoff.
			}
			left -= Date.now() - askedAt;
		}
	};

	let backoffMs = minBackoffMs;
	let stopJobs = false;
	try {
		while (!signal.aborted) {
			const outcome = await listen();
			switch (outcome) {
				case "rejected":
					stopJobs = true;
					throw new MachineTokenRejectedError(serverUrl);
				case "outdated":
					stopJobs = true;
					log.error("machine.outdated", {
						serverUrl,
						hint: "Update Pupa's code on this computer, then start the machine again.",
					});
					throw new MachineOutdatedError(serverUrl);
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
			const withinGrace =
				outageAt !== undefined && Date.now() - outageAt < graceMs;
			const waitMs = withinGrace ? minBackoffMs : backoffMs;
			log.info("machine.reconnecting", { inMs: waitMs });
			await waitToReconnect(waitMs);
			if (!withinGrace) backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
		}
	} finally {
		clearLocalGrace();
		if (signal.aborted || stopJobs) {
			for (const controller of jobs.values()) controller.abort();
		}
		await Promise.allSettled(settling);
	}
};
