import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connectCommand } from "../../packages/contract/src/connect.ts";
import {
	blockedDeliverySentence,
	chatAssetsSubdir,
	planAttachmentDelivery,
} from "../../packages/contract/src/delivery-plan.ts";
import {
	ApiError,
	type ApiErrorCode,
} from "../../packages/contract/src/errors.ts";
import {
	type RunStep,
	runnerOrder,
} from "../../packages/contract/src/events.ts";
import {
	type MachineConnectionId,
	newId,
	type RunId,
	type TraceId,
	type WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../packages/contract/src/images.ts";
import {
	inlineJobArtifactsLimit,
	MachineHeartbeatResponse,
	type MachineJob,
	type MachineProgramsReport,
	MachinePullResponse,
	type MachineResultRequest,
	type MachineStepsRequest,
	type MachineSyncTask,
	type MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { runPermissions } from "../../packages/contract/src/permissions.ts";
import { offersThinking } from "../../packages/contract/src/thinking.ts";
import {
	contractHeader,
	contractVersion,
	fenceReasonHeader,
	traceIdHeader,
} from "../../packages/contract/src/version.ts";
import type {
	MachineMount,
	Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { stageChatAssets } from "../runtime/chat-assets.ts";
import type { Logger } from "../runtime/log.ts";
import { isLoopbackHostname } from "../runtime/loopback.ts";
import { ownerToolGuidance } from "../runtime/owner-tool.ts";
import {
	hidingWorkspace,
	type RunImage,
	type Runners,
} from "../runtime/runner.ts";
import { runnerFailureOf } from "../runtime/runner-failure.ts";
import { stopRememberedChildren } from "../runtime/runners/command.ts";
import { workspaceScrubber } from "../runtime/runners/scrub.ts";
import {
	removeStagedImages,
	stageImageFiles,
} from "../runtime/staged-images.ts";
import {
	ensureExecutionWorkspace,
	parseSyncDirective,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
} from "../runtime/workspace.ts";
import {
	createMachineDiagnostics,
	type MachineDiagnostics,
	type MachineFenceKind,
	responseCorrelation,
} from "./diagnostics.ts";
import { createOwnerCommands } from "./owner-commands.ts";
import { ProbeAbortedError, probePrograms, runProbeCommand } from "./probe.ts";
import {
	createPooledMachineTransport,
	isRedirectTransportError,
	isRetryableTransportError,
	type MachineTransport,
	MachineTransportNetworkError,
} from "./transport.ts";
import { unpushedWork } from "./unpushed-work.ts";
import {
	classifyMachineSyncError,
	type DeclaredMount,
	executeSyncTask,
	fetchLatestArtifacts,
	markDeskUnsent,
	publishOutboxArtifacts,
	pullRemoteDesk,
	pushRemoteDesk,
	resolveExecutionWorkspace,
	retrySync,
	sameLocalFiles,
	stageRoomArtifacts,
	workspaceLockKey,
} from "./workspace-sync.ts";

const minBackoffMs = 1_000;
const maxBackoffMs = 30_000;
const defaultRetryDelaysMs = [250, 500, 1_000, 2_000];
const defaultMaxJobs = 8;
const maxResultTextBytes = 128 * 1024;

class ChatAssetDownloadError extends Error {
	override name = "ChatAssetDownloadError";
}
const maxErrorChars = 16 * 1024;
export const maxFrameChars = 8 * 1024 * 1024;
export const maxPullChars = (freeSlots: number) =>
	maxFrameChars * Math.max(1, Math.min(freeSlots, 64));
const cutNotice = `\n\n[Cut here. A machine sends at most ${maxResultTextBytes / 1024} kB of text to Pupa.]`;

export type MachineOptions = {
	serverUrl: string;
	token: MachineToken;
	workspacesRoot: string;
	mounts?: readonly DeclaredMount[];
	runners: Runners;
	log: Logger;
	signal: AbortSignal;
	retryDelaysMs?: readonly number[];
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	graceMs?: number;
	idleExitMs?: number;
	/** Resolves once another check is wanted since `probe` last began. */
	untilRecheck?: () => Promise<void>;
	maxJobs?: number;
	childrenDir?: string;
	diagnostics?: MachineDiagnostics;
	transport?: MachineTransport;
	onConnected?: () => void;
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
			`${serverUrl} no longer serves this version of the machine program. Start the current one with: ${connectCommand(serverUrl)}`,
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

type SessionOutcome =
	| "rejected"
	| "outdated"
	| "opened"
	| "unreachable"
	| "replaced";

type TrackedJob = {
	controller: AbortController;
	epoch: number;
};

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

const readBoundedJson = async (
	response: Response,
	maxChars = maxFrameChars,
): Promise<unknown> => {
	if (response.body === null) return undefined;
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let text = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += chunk.value;
			if (text.length >= maxChars) {
				await reader.cancel();
				return undefined;
			}
		}
	} catch {
		await reader.cancel().catch(() => {});
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const causeOf = (error: unknown) =>
	error instanceof Error ? error.cause : undefined;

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

const withEpoch = (
	result: MachineResultRequest,
	epoch: number | undefined,
): MachineResultRequest =>
	epoch === undefined || epoch <= 0 ? result : { ...result, epoch };

const fit = (
	result: MachineResultRequest,
	epoch: number | undefined,
): MachineResultRequest => {
	switch (result.kind) {
		case "replied":
			return withEpoch({ ...result, reply: fitted(result.reply) }, epoch);
		case "failed":
			return withEpoch(
				{
					kind: "failed",
					failure: { ...result.failure, detail: fitted(result.failure.detail) },
				},
				epoch,
			);
		default: {
			const _exhaustive: never = result;
			return _exhaustive;
		}
	}
};

const failure = (detail: string, epoch?: number): MachineResultRequest =>
	withEpoch(
		{
			kind: "failed",
			failure: { reason: "agent", detail },
		},
		epoch,
	);

const createStepSender = (
	epoch: number | undefined,
	send: (request: MachineStepsRequest) => Promise<unknown>,
) => {
	let waiting: RunStep[] = [];
	let batch = 0;
	let flight: Promise<void> | undefined;
	const pump = async () => {
		while (waiting.length > 0) {
			const steps = waiting;
			waiting = [];
			await send({
				batch,
				steps,
				...(epoch === undefined || epoch <= 0 ? {} : { epoch }),
			});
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
	workspacesRoot,
	mounts = [],
	runners,
	log,
	signal: stopSignal,
	retryDelaysMs = defaultRetryDelaysMs,
	probe,
	graceMs = 120_000,
	idleExitMs,
	untilRecheck,
	maxJobs = defaultMaxJobs,
	childrenDir,
	diagnostics,
	transport,
	onConnected,
}: MachineOptions): Promise<void> => {
	const idle = new AbortController();
	const signal = AbortSignal.any([stopSignal, idle.signal]);
	const server = new URL(serverUrl);
	const diag =
		diagnostics ??
		createMachineDiagnostics({
			mountCount: mounts.length,
			workspaceRoots: [
				workspacesRoot,
				...mounts.map((mount) => mount.rootPath),
			],
		});
	diag.setMountCount(mounts.length);
	const ownsTransport = transport === undefined;
	const activeTransport =
		transport ??
		createPooledMachineTransport({
			onPoolReset: (reason) => {
				diag.recordPoolReset(reason);
			},
		});
	diag.setTransportKind(activeTransport.kind);
	const wireMounts: MachineMount[] = mounts.map(({ name, label }) => ({
		name,
		label,
	}));
	const check =
		probe ??
		((stop: AbortSignal) =>
			probePrograms(stop, runProbeCommand, {
				workspacesRoot,
				blockedRoots: mounts.map((mount) => mount.rootPath),
			}));
	stopRememberedChildren(childrenDir);
	const authorization = `Bearer ${token}`;
	const versioned = { [contractHeader]: String(contractVersion.machine) };
	const ownerCommands = createOwnerCommands({
		serverUrl,
		headers: { ...versioned, authorization },
		transport: activeTransport,
		log,
		childrenDir,
	});
	const jobs = new Map<RunId, TrackedJob>();
	const workspaceLocks = new Map<string, Promise<void>>();
	const activeSyncs = new Set<WorkspaceSyncId>();
	const settling = new Set<Promise<void>>();
	const fatalStop = new AbortController();
	if (signal.aborted) {
		fatalStop.abort();
	} else {
		signal.addEventListener("abort", () => fatalStop.abort(), { once: true });
	}
	let dropCurrent = () => {};
	let notifySlotChanged = () => {};
	let sessionHealthy = false;
	const exited = new Set<RunId>();
	let localGrace: ReturnType<typeof setTimeout> | undefined;
	let outageAt: number | undefined;

	const noteOutage = () => {
		outageAt ??= Date.now();
		if (localGrace !== undefined || jobs.size === 0) return;
		localGrace = setTimeout(() => {
			localGrace = undefined;
			for (const { controller } of jobs.values()) controller.abort();
			dropCurrent();
			diag.hub.recordEvent({
				level: "warn",
				domain: "machine_runs",
				event: "machine.grace_elapsed",
				fields: { heldRunCount: jobs.size },
			});
			log.info("machine.grace_elapsed");
		}, graceMs);
		localGrace.unref();
	};

	const clearLocalGrace = () => {
		clearTimeout(localGrace);
		localGrace = undefined;
		outageAt = undefined;
	};

	const currentRuns = () =>
		[...jobs.entries()].flatMap(([runId, entry]) => {
			const finished = exited.has(runId);
			if (entry.controller.signal.aborted && !finished) return [];
			return [
				{
					runId,
					epoch: entry.epoch,
					phase: finished ? ("exited" as const) : ("alive" as const),
				},
			];
		});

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
		const sentTraceId = newId.trace();
		try {
			const response = await activeTransport.fetch(new URL(path, serverUrl), {
				method: "POST",
				headers: {
					...versioned,
					authorization,
					[traceIdHeader]: sentTraceId,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
				redirect: "error",
				requestClass: "control-post",
				...(cancel === undefined ? {} : { signal: cancel }),
			});
			const corr = responseCorrelation(response, sentTraceId);
			const echoedTraceId = corr.traceId;
			const fenceReason = response.headers.get(fenceReasonHeader) ?? undefined;
			diag.recordTrace(echoedTraceId, corr);
			const code = await errorCodeOf(response);
			const { status } = response;
			if (response.ok) return { kind: "delivered" };
			if (status === 404 && code === "not_found") {
				const inferredKind: MachineFenceKind | undefined =
					fenceReason === "steps_fenced" ||
					(fenceReason === undefined && path.endsWith("/steps"))
						? "steps_fenced"
						: fenceReason === "result_fenced" ||
								(fenceReason === undefined && path.endsWith("/result"))
							? "result_fenced"
							: fenceReason !== undefined
								? "other"
								: undefined;
				const resolvedReason = fenceReason ?? inferredKind;
				if (inferredKind !== undefined) {
					diag.recordFence({
						kind: inferredKind,
						status,
						reason: resolvedReason ?? inferredKind,
						...corr,
						path,
					});
				}
				log.info("machine.post_not_awaited", {
					path,
					...corr,
					...(resolvedReason === undefined
						? {}
						: { fenceReason: resolvedReason }),
					hint: "Pupa no longer waits for this run.",
				});
				return { kind: "not_waiting" };
			}
			if (status === 429 || status >= 500) {
				diag.hub.recordEvent({
					level: "error",
					domain: "machine_runs",
					event: "machine.post_failed",
					traceId: echoedTraceId,
					fields: { path, status },
				});
				log.error("machine.post_failed", {
					path,
					status,
					traceId: echoedTraceId,
				});
				return { kind: "retry" };
			}
			diag.hub.recordEvent({
				level: "error",
				domain: "machine_runs",
				event: "machine.post_refused",
				traceId: echoedTraceId,
				fields: { path, status, ...(code === undefined ? {} : { code }) },
			});
			log.error("machine.post_refused", {
				path,
				status,
				code,
				traceId: echoedTraceId,
			});
			return { kind: "refused", status };
		} catch (error) {
			if (cancel?.aborted) return { kind: "cancelled" };
			log.error("machine.post_failed", {
				path,
				traceId: sentTraceId,
				error,
				cause: causeOf(error),
			});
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
		epoch: number | undefined,
		result: MachineResultRequest,
		dropConnection: () => void,
		cancel?: AbortSignal,
	) => {
		const path = machinePaths.result(runId);
		const stop = cancel ? AbortSignal.any([signal, cancel]) : signal;
		const started = Date.now();
		let dropped = false;
		let pending = result;
		let attempt = 0;
		const steadyWaitMs = Math.min(
			minBackoffMs,
			Math.max(10, (retryDelaysMs.at(-1) ?? minBackoffMs) * 2),
		);
		while (!stop.aborted) {
			let delivery = await postOnce(path, pending, stop);
			if (delivery.kind === "refused") {
				pending = failure(
					`Pupa refused the result this machine sent for the run (HTTP ${delivery.status}).`,
					epoch,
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
			if (!dropped && sessionHealthy && Date.now() - started >= graceMs) {
				dropped = true;
				dropConnection();
			}
			const delayMs = retryDelaysMs[attempt] ?? steadyWaitMs;
			attempt += 1;
			await sleep(delayMs, undefined, { signal: stop }).catch(() => {});
		}
	};

	const downloadImage = async (
		job: MachineJob,
		image: MessageImage,
		cancel: AbortSignal,
	): Promise<Uint8Array | undefined> => {
		const fetchChecked = async (
			target: URL,
			headers: Record<string, string>,
			sentTraceId: TraceId,
		): Promise<Uint8Array | undefined> => {
			try {
				const response = await activeTransport.fetch(target, {
					...(Object.keys(headers).length === 0 ? {} : { headers }),
					redirect: "error",
					requestClass: "blob-transfer",
					signal: AbortSignal.any([cancel, signal]),
				});
				const imgCorr = responseCorrelation(response, sentTraceId);
				diag.recordTrace(imgCorr.traceId, imgCorr);
				if (!response.ok) {
					await response.body?.cancel();
					return undefined;
				}
				const bytes = new Uint8Array(await response.arrayBuffer());
				return bytes.byteLength === image.bytes ? bytes : undefined;
			} catch {
				return undefined;
			}
		};
		const directUrl = job.imageUrls?.[image.id];
		if (directUrl !== undefined) {
			const sentTraceId = newId.trace();
			const target = new URL(directUrl, serverUrl);
			const directBytes = await fetchChecked(
				target,
				target.origin === server.origin ? { [traceIdHeader]: sentTraceId } : {},
				sentTraceId,
			);
			if (directBytes !== undefined || cancel.aborted || signal.aborted) {
				return directBytes;
			}
		}
		const fallbackTraceId = newId.trace();
		return fetchChecked(
			new URL(machinePaths.jobImage(job.runId, image.id), serverUrl),
			{
				...versioned,
				authorization,
				[traceIdHeader]: fallbackTraceId,
			},
			fallbackTraceId,
		);
	};

	const withWorkspaceLock = async <T>(
		lockKey: string,
		work: () => Promise<T>,
	): Promise<T> => {
		const previous = workspaceLocks.get(lockKey) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => gate);
		workspaceLocks.set(lockKey, tail);
		await previous;
		try {
			return await work();
		} finally {
			release();
			if (workspaceLocks.get(lockKey) === tail) {
				workspaceLocks.delete(lockKey);
			}
		}
	};

	const withSyncRetry = <T>(
		work: () => Promise<T>,
		stop: AbortSignal,
		progress?: () => number,
	) => retrySync(work, { delaysMs: retryDelaysMs, signal: stop, progress });

	const runJob = async (
		job: MachineJob,
		jobSignal: AbortSignal,
		settleSignal: AbortSignal,
		dropConnection: () => void,
	) => {
		const steps = createStepSender(job.epoch, async (request) => {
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
		log.info("machine.job_started", { runId: job.runId, epoch: job.epoch });
		const runner = runners[job.agent.runner];
		if (runner === undefined) {
			const program =
				job.agent.runner === "codex"
					? "Codex"
					: job.agent.runner === "cursor"
						? "Grok CLI"
						: job.agent.runner === "antigravity"
							? "Antigravity CLI"
							: "Claude Code";
			log.error("machine.runner_missing", {
				runId: job.runId,
				runner: job.agent.runner,
			});
			await settle(
				job.runId,
				job.epoch,
				failure(
					`这台机器的程序不能运行 ${program}。请更新机器程序后再 @ 它一次。`,
					job.epoch,
				),
				dropConnection,
				settleSignal,
			);
			return;
		}
		const resolved = resolveExecutionWorkspace({
			workspaceId: job.workspace.id,
			backing: job.workspace.backing,
			workspacesRoot,
			mounts,
		});
		if (!resolved.ok) {
			log.error("machine.workspace_unavailable", {
				runId: job.runId,
				workspaceId: job.workspace.id,
				detail: resolved.detail,
			});
			await settle(
				job.runId,
				job.epoch,
				failure(resolved.detail, job.epoch),
				dropConnection,
				settleSignal,
			);
			return;
		}
		const executionWs = resolved.workspace;
		const scrubWorkspace = workspaceScrubber([
			executionWs.rootPath,
			...executionWs.redactRoots,
		]);
		const programLabel =
			job.agent.runner === "codex"
				? "Codex"
				: job.agent.runner === "cursor"
					? "Grok CLI"
					: job.agent.runner === "antigravity"
						? "Antigravity CLI"
						: "Claude Code";
		const plan = planAttachmentDelivery({
			runner: job.agent.runner,
			model: job.agent.model,
			trigger: job.images ?? [],
			history: job.historyImages ?? [],
		});
		if (plan.blocked[0] !== undefined) {
			await settle(
				job.runId,
				job.epoch,
				failure(
					blockedDeliverySentence(programLabel, plan.blocked[0]),
					job.epoch,
				),
				dropConnection,
				settleSignal,
			);
			return;
		}
		let stagedDir: string | undefined;
		try {
			let staged: ReturnType<typeof stageImageFiles>;
			if (plan.nativeInline.length > 0) {
				const files = [];
				for (const { attachment: image } of plan.nativeInline) {
					const bytes = await downloadImage(job, image, jobSignal);
					if (bytes === undefined) {
						await settle(
							job.runId,
							job.epoch,
							failure(
								"附件没有下载到这台电脑，所以 Agent 没有运行。",
								job.epoch,
							),
							dropConnection,
							settleSignal,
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
			const lockKey = workspaceLockKey({
				workspaceId: job.workspace.id,
				backing: job.workspace.backing,
				workspacesRoot,
				mounts,
			});
			const result = await withWorkspaceLock(
				lockKey,
				async (): Promise<MachineResultRequest | undefined> => {
					if (jobSignal.aborted) return undefined;
					let beforeDesk: ReturnType<typeof scanWorkspaceFiles> | undefined;
					let deskUnsent = false;
					const preSyncTraceId = newId.trace();
					try {
						ensureExecutionWorkspace(executionWs);
						if (job.workspace.pullBeforeRun) {
							if (job.workspace.backing.kind === "remote-desk") {
								({ unsent: deskUnsent } = await withSyncRetry(
									() =>
										pullRemoteDesk({
											serverUrl,
											token,
											workspaceId: job.workspace.id,
											executionWs,
											keepUnsent: job.workspace.pushAfterRun,
											traceId: preSyncTraceId,
											signal: jobSignal,
											transport: activeTransport,
										}),
									jobSignal,
								));
								beforeDesk = scanWorkspaceFiles(executionWs.rootPath);
							}
							const artifactsToStage =
								job.workspace.artifacts.length >= inlineJobArtifactsLimit
									? await withSyncRetry(
											() =>
												fetchLatestArtifacts({
													serverUrl,
													token,
													workspaceId: job.workspace.id,
													traceId: preSyncTraceId,
													signal: jobSignal,
													transport: activeTransport,
												}),
											jobSignal,
										)
									: job.workspace.artifacts;
							await withSyncRetry(
								() =>
									stageRoomArtifacts({
										serverUrl,
										token,
										workspaceId: job.workspace.id,
										artifacts: artifactsToStage,
										executionWs,
										traceId: preSyncTraceId,
										signal: jobSignal,
										transport: activeTransport,
									}),
								jobSignal,
							);
							diag.recordWorkspaceSync({
								workspaceId: job.workspace.id,
								status: "ok",
								traceId: preSyncTraceId,
								phase: "pre-run",
							});
						}
						const toStage = [
							...plan.nativeLink.map((entry) => entry.attachment),
							...plan.workspaceStaged.map((entry) => entry.attachment),
						].map((asset) => {
							const sha256 = job.imageHashes?.[asset.id];
							return sha256 === undefined ? asset : { ...asset, sha256 };
						});
						const requiredStageIds = new Set([
							...plan.nativeLink.map((entry) => entry.attachment.id),
							...plan.workspaceStaged
								.filter((entry) => entry.reason === "large-text")
								.map((entry) => entry.attachment.id),
						]);
						if (
							toStage.length > 0 ||
							existsSync(join(executionWs.inboxPath, chatAssetsSubdir))
						) {
							await stageChatAssets({
								executionWs,
								assets: toStage,
								fetchBytes: async (asset, sig) => {
									const bytes = await downloadImage(
										job,
										asset,
										sig ?? jobSignal,
									);
									if (bytes === undefined && requiredStageIds.has(asset.id)) {
										throw new ChatAssetDownloadError();
									}
									return bytes;
								},
								modePolicy: "user",
								skipMissing: true,
								signal: jobSignal,
							});
						}
					} catch (error) {
						if (jobSignal.aborted) return undefined;
						if (error instanceof ChatAssetDownloadError) {
							return failure(
								"附件没有下载到这台电脑，所以 Agent 没有运行。",
								job.epoch,
							);
						}
						const classified = classifyMachineSyncError(error);
						const syncTraceId = classified.traceId ?? preSyncTraceId;
						diag.recordWorkspaceSync({
							workspaceId: job.workspace.id,
							status: "failed",
							...(classified.httpStatus === undefined
								? {}
								: { httpStatus: classified.httpStatus }),
							errorCode: classified.errorCode,
							traceId: syncTraceId,
							phase: "pre-run",
						});
						const detail = scrubWorkspace(
							error instanceof Error ? error.message : String(error),
						);
						log.error("machine.workspace_sync_failed", {
							runId: job.runId,
							workspaceId: job.workspace.id,
							phase: "pre-run",
							traceId: syncTraceId,
							errorCode: classified.errorCode,
							...(classified.httpStatus === undefined
								? {}
								: { status: classified.httpStatus }),
							error: detail,
						});
						return failure(`工作区同步失败：${detail}`, job.epoch);
					}
					if (jobSignal.aborted) return undefined;
					const runnerImages: RunImage[] = [
						...(staged?.images ?? []),
						...plan.nativeLink.map((entry) => ({
							path: join(executionWs.inboxPath, entry.stagePath),
							mediaType: entry.attachment.mediaType,
							name: entry.attachment.name,
							bytes: entry.attachment.bytes,
							delivery: "native-link" as const,
						})),
					];
					function emit(step: RunStep) {
						if (!jobSignal.aborted) steps.push(step);
					}
					const ownerTool =
						job.ownerCommands === true
							? await ownerCommands.open({
									runId: job.runId,
									epoch: job.epoch,
									workspace: executionWs,
									signal: jobSignal,
									emit,
								})
							: undefined;
					let runResult: MachineResultRequest = await hidingWorkspace(runner)(
						{
							prompt: job.prompt,
							systemPrompt:
								ownerTool === undefined
									? job.systemPrompt
									: `${job.systemPrompt}\n\n${ownerToolGuidance}`,
							...(ownerTool === undefined
								? {}
								: { ownerTool: { url: ownerTool.url } }),
							workspace: executionWs,
							model: job.agent.model,
							permissions: runPermissions(job.agent),
							...(offersThinking(job.agent.runner) &&
							job.agent.thinking?.runner === job.agent.runner
								? { thinking: job.agent.thinking }
								: {}),
							signal: jobSignal,
							...(runnerImages.length > 0 ? { images: runnerImages } : {}),
						},
						emit,
					)
						.then(
							({ reply }): MachineResultRequest => ({ kind: "replied", reply }),
							(error: unknown): MachineResultRequest => ({
								kind: "failed",
								failure: runnerFailureOf(error),
							}),
						)
						.finally(() => ownerTool?.close());
					if (runResult.kind === "replied" && !jobSignal.aborted) {
						const { directive } = parseSyncDirective(runResult.reply);
						const doPublishOutbox =
							directive?.publishOutbox ?? job.workspace.pushAfterRun;
						const doPushDesk =
							(directive?.pushDesk ?? job.workspace.pushAfterRun) &&
							job.workspace.backing.kind === "remote-desk";
						const postSyncTraceId = newId.trace();
						let ranPostSync = false;
						try {
							let deskChanged = false;
							if (doPushDesk) {
								const afterScan = scanWorkspaceFilesChecked(
									executionWs.rootPath,
								);
								deskChanged =
									directive?.pushDesk === true ||
									deskUnsent ||
									beforeDesk === undefined ||
									afterScan.truncated !== null ||
									!sameLocalFiles(beforeDesk, afterScan.files);
								if (deskChanged) markDeskUnsent(executionWs);
							}
							if (doPublishOutbox) {
								ranPostSync = true;
								const publishKeys = new Map<string, string>();
								await withSyncRetry(
									() =>
										publishOutboxArtifacts({
											serverUrl,
											token,
											workspaceId: job.workspace.id,
											runId: job.runId,
											runEpoch: job.epoch,
											idempotencyKeys: publishKeys,
											executionWs,
											traceId: postSyncTraceId,
											signal: jobSignal,
											transport: activeTransport,
										}),
									jobSignal,
								);
							}
							if (deskChanged) {
								ranPostSync = true;
								const storedShas = new Set<Sha256>();
								await withSyncRetry(
									() =>
										pushRemoteDesk({
											serverUrl,
											token,
											workspaceId: job.workspace.id,
											executionWs,
											runId: job.runId,
											runEpoch: job.epoch,
											expectedRevision: job.workspace.remoteRevision,
											storedShas,
											traceId: postSyncTraceId,
											signal: jobSignal,
											transport: activeTransport,
										}),
									jobSignal,
									() => storedShas.size,
								);
							}
							if (
								directive?.pullDesk === true &&
								job.workspace.backing.kind === "remote-desk"
							) {
								ranPostSync = true;
								await withSyncRetry(
									() =>
										pullRemoteDesk({
											serverUrl,
											token,
											workspaceId: job.workspace.id,
											executionWs,
											traceId: postSyncTraceId,
											signal: jobSignal,
											transport: activeTransport,
										}),
									jobSignal,
								);
							}
							const pullArtifacts = directive?.pullArtifacts;
							if (pullArtifacts !== undefined) {
								ranPostSync = true;
								const selected = await withSyncRetry(
									() =>
										fetchLatestArtifacts({
											serverUrl,
											token,
											workspaceId: job.workspace.id,
											...(pullArtifacts === "latest"
												? {}
												: { artifactIds: pullArtifacts }),
											traceId: postSyncTraceId,
											signal: jobSignal,
											transport: activeTransport,
										}),
									jobSignal,
								);
								await withSyncRetry(
									() =>
										stageRoomArtifacts({
											serverUrl,
											token,
											workspaceId: job.workspace.id,
											artifacts: selected,
											executionWs,
											traceId: postSyncTraceId,
											signal: jobSignal,
											transport: activeTransport,
										}),
									jobSignal,
								);
							}
							if (ranPostSync) {
								diag.recordWorkspaceSync({
									workspaceId: job.workspace.id,
									status: "ok",
									traceId: postSyncTraceId,
									phase: "post-run",
								});
							}
						} catch (error) {
							if (!jobSignal.aborted) {
								const classified = classifyMachineSyncError(error);
								const syncTraceId = classified.traceId ?? postSyncTraceId;
								diag.recordWorkspaceSync({
									workspaceId: job.workspace.id,
									status: "failed",
									...(classified.httpStatus === undefined
										? {}
										: { httpStatus: classified.httpStatus }),
									errorCode: classified.errorCode,
									traceId: syncTraceId,
									phase: "post-run",
								});
								const detail = scrubWorkspace(
									error instanceof Error ? error.message : String(error),
								);
								log.error("machine.workspace_sync_failed", {
									runId: job.runId,
									workspaceId: job.workspace.id,
									phase: "post-run",
									traceId: syncTraceId,
									errorCode: classified.errorCode,
									...(classified.httpStatus === undefined
										? {}
										: { status: classified.httpStatus }),
									error: detail,
								});
								runResult = { ...runResult, syncError: detail.slice(0, 400) };
							}
						}
						const unpushed = await unpushedWork(
							executionWs.rootPath,
							jobSignal,
						);
						if (unpushed !== undefined) {
							runResult = { ...runResult, unpushed };
						}
					}
					return runResult;
				},
			);
			await steps.drained();
			const outcome =
				jobSignal.aborted || result === undefined ? "aborted" : result.kind;
			log.info("machine.job_finished", {
				runId: job.runId,
				result: outcome,
				...(outcome === "failed" && result?.kind === "failed"
					? {
							reason: result.failure.reason,
							detail: scrubWorkspace(result.failure.detail).slice(0, 500),
						}
					: {}),
			});
			if (jobSignal.aborted || result === undefined) return;
			exited.add(job.runId);
			await settle(
				job.runId,
				job.epoch,
				fit(result, job.epoch),
				dropConnection,
				settleSignal,
			);
		} finally {
			removeStagedImages(stagedDir);
		}
	};

	let idleSince = Date.now();
	const track = (work: Promise<void>) => {
		const done = work.finally(() => {
			settling.delete(done);
			if (settling.size === 0) idleSince = Date.now();
		});
		settling.add(done);
	};

	function exitIfIdle() {
		if (idleExitMs === undefined || settling.size > 0 || signal.aborted) return;
		if (Date.now() - idleSince < idleExitMs) return;
		log.info("machine.idle_exit", { idleExitMs });
		idle.abort();
	}
	function idleCheckWaitsForPull() {
		return sessionHealthy;
	}
	const idleTimer =
		idleExitMs === undefined
			? undefined
			: setInterval(
					() => {
						if (!idleCheckWaitsForPull()) exitIfIdle();
					},
					Math.min(1_000, idleExitMs),
				);

	const startSyncTask = (task: MachineSyncTask) => {
		if (activeSyncs.has(task.syncId)) return;
		activeSyncs.add(task.syncId);
		const lockKey = workspaceLockKey({
			workspaceId: task.workspaceId,
			backing: task.backing,
			workspacesRoot,
			mounts,
		});
		track(
			withWorkspaceLock(lockKey, async () => {
				if (fatalStop.signal.aborted) return;
				const syncTraceId = newId.trace();
				const outcome = await executeSyncTask({
					serverUrl,
					token,
					task,
					workspacesRoot,
					mounts,
					traceId: syncTraceId,
					diagnostics: diag,
					retryDelaysMs,
					signal: fatalStop.signal,
					transport: activeTransport,
				});
				if (outcome.ok) {
					log.info("machine.workspace_synced", {
						syncId: task.syncId,
						workspaceId: task.workspaceId,
						direction: task.direction,
						traceId: syncTraceId,
						...(outcome.remoteRevision === undefined
							? {}
							: { remoteRevision: outcome.remoteRevision }),
					});
				} else if (!fatalStop.signal.aborted) {
					log.error("machine.workspace_sync_failed", {
						syncId: task.syncId,
						workspaceId: task.workspaceId,
						direction: task.direction,
						traceId: syncTraceId,
						error: outcome.error,
					});
				}
			}).finally(() => {
				activeSyncs.delete(task.syncId);
			}),
		);
	};

	const startLocalJob = (job: MachineJob) => {
		const { runId } = job;
		if (jobs.has(runId) || jobs.size >= maxJobs) return;
		const controller = new AbortController();
		jobs.set(runId, {
			controller,
			epoch: job.epoch ?? 0,
		});
		diag.setHeldRunCount(jobs.size);
		track(
			runJob(job, controller.signal, fatalStop.signal, () =>
				dropCurrent(),
			).finally(() => {
				jobs.delete(runId);
				exited.delete(runId);
				diag.setHeldRunCount(jobs.size);
				notifySlotChanged();
			}),
		);
	};

	const sendHeartbeat = async (
		connectionId: MachineConnectionId,
		options: {
			register: boolean;
			programs?: MachineProgramsReport["programs"];
			sessionSignal: AbortSignal;
		},
	): Promise<
		| { kind: "ok"; data: MachineHeartbeatResponse; traceId: TraceId }
		| { kind: "rejected"; traceId: TraceId }
		| { kind: "outdated"; traceId: TraceId }
		| {
				kind: "failed";
				status?: number;
				error?: unknown;
				traceId: TraceId;
				fenceReason?: string;
		  }
	> => {
		const runs = currentRuns();
		const payload = JSON.stringify({
			connectionId,
			register: options.register,
			contractVersion: String(contractVersion.machine),
			...(options.programs === undefined ? {} : { programs: options.programs }),
			mounts: wireMounts,
			runs,
		});
		const heartbeatStop = AbortSignal.any([options.sessionSignal, signal]);
		const sendOnce = (
			requestClass: "heartbeat" | "heartbeat-retry",
			traceId: TraceId,
		) =>
			activeTransport.fetch(new URL(machinePaths.heartbeat, serverUrl), {
				method: "POST",
				headers: {
					...versioned,
					authorization,
					[traceIdHeader]: traceId,
					"content-type": "application/json",
				},
				body: payload,
				redirect: "error",
				requestClass,
				signal: heartbeatStop,
			});

		let activeTraceId = newId.trace();
		try {
			let response: Response;
			try {
				response = await sendOnce("heartbeat", activeTraceId);
			} catch (firstError) {
				if (
					!heartbeatStop.aborted &&
					isRetryableTransportError(firstError) &&
					!isRedirectTransportError(firstError)
				) {
					activeTransport.resetPool("heartbeat_failed");
					activeTraceId = newId.trace();
					response = await sendOnce("heartbeat-retry", activeTraceId);
				} else {
					throw firstError;
				}
			}
			const corr = responseCorrelation(response, activeTraceId);
			const echoedTraceId = corr.traceId;
			const fenceReason = response.headers.get(fenceReasonHeader) ?? undefined;
			diag.recordHeartbeat({ status: response.status, ...corr });
			if (response.status === 401) {
				await response.body?.cancel();
				const includeEdgeIds = corr.requestId === undefined;
				diag.hub.recordEvent({
					level: "error",
					domain: "machine_runs",
					event: "machine.token_rejected",
					traceId: echoedTraceId,
					fields: {
						status: 401,
						...(corr.requestId === undefined
							? {}
							: { requestId: corr.requestId }),
						...(includeEdgeIds && corr.otelTraceId !== undefined
							? { otelTraceId: corr.otelTraceId }
							: {}),
						...(includeEdgeIds && corr.edgeRequestId !== undefined
							? { edgeRequestId: corr.edgeRequestId }
							: {}),
					},
				});
				return { kind: "rejected", traceId: echoedTraceId };
			}
			if (response.status === 426) {
				await response.body?.cancel();
				const includeEdgeIds = corr.requestId === undefined;
				diag.hub.recordEvent({
					level: "error",
					domain: "machine_runs",
					event: "machine.outdated",
					traceId: echoedTraceId,
					fields: {
						status: 426,
						...(corr.requestId === undefined
							? {}
							: { requestId: corr.requestId }),
						...(includeEdgeIds && corr.otelTraceId !== undefined
							? { otelTraceId: corr.otelTraceId }
							: {}),
						...(includeEdgeIds && corr.edgeRequestId !== undefined
							? { edgeRequestId: corr.edgeRequestId }
							: {}),
					},
				});
				return { kind: "outdated", traceId: echoedTraceId };
			}
			if (!response.ok) {
				await response.body?.cancel();
				if (response.status === 409) {
					const resolvedReason = fenceReason ?? "session_expired";
					diag.recordFence({
						kind: "session_expired",
						status: 409,
						reason: resolvedReason,
						...corr,
					});
					log.warn("machine.session_expired", {
						connectionId,
						status: 409,
						fenceReason: resolvedReason,
						...corr,
					});
				}
				return {
					kind: "failed",
					status: response.status,
					traceId: echoedTraceId,
					...(fenceReason === undefined ? {} : { fenceReason }),
				};
			}
			const parsed = MachineHeartbeatResponse.safeParse(
				await readBoundedJson(response),
			);
			if (!parsed.success) {
				return { kind: "failed", traceId: echoedTraceId };
			}
			if (parsed.data.replaced) {
				diag.hub.recordEvent({
					level: "warn",
					domain: "machine_runs",
					event: "machine.replaced",
					traceId: echoedTraceId,
					fields: { connectionId },
				});
			}
			const abortSet = new Set(parsed.data.abortRunIds);
			const keepSet = new Set(parsed.data.keepRunIds);
			for (const sent of runs) {
				if (abortSet.has(sent.runId) || !keepSet.has(sent.runId)) {
					jobs.get(sent.runId)?.controller.abort();
				}
			}
			return { kind: "ok", data: parsed.data, traceId: echoedTraceId };
		} catch (error) {
			diag.hub.recordEvent({
				level: "error",
				domain: "machine_runs",
				event: "machine.heartbeat_failed",
				traceId: activeTraceId,
				fields: { register: options.register },
			});
			return { kind: "failed", error, traceId: activeTraceId };
		}
	};

	const runSession = async (): Promise<SessionOutcome> => {
		const sessionEnding = new AbortController();
		const sessionSignal = sessionEnding.signal;
		dropCurrent = () => sessionEnding.abort();
		const connectionId = newId.machineConnection();
		diag.setSessionState({ connectionId, online: false });

		const maxRegisterAttempts = jobs.size > 0 ? 3 : 1;
		let registered: MachineHeartbeatResponse | undefined;
		for (let attempt = 0; attempt < maxRegisterAttempts; attempt += 1) {
			if (signal.aborted || sessionSignal.aborted) return "unreachable";
			if (attempt > 0) {
				await sleep(200, undefined, {
					signal: AbortSignal.any([signal, sessionSignal]),
				}).catch(() => {});
			}
			const outcome = await sendHeartbeat(connectionId, {
				register: true,
				sessionSignal,
			});
			if (outcome.kind === "rejected") return "rejected";
			if (outcome.kind === "outdated") return "outdated";
			if (outcome.kind === "ok") {
				registered = outcome.data;
				break;
			}
			if (outcome.error !== undefined && !signal.aborted) {
				log.error("machine.connect_failed", {
					traceId: outcome.traceId,
					error: outcome.error,
					cause: causeOf(outcome.error),
				});
			} else if (outcome.status !== undefined) {
				log.error("machine.connect_refused", {
					status: outcome.status,
					traceId: outcome.traceId,
					...(outcome.fenceReason === undefined
						? {}
						: { fenceReason: outcome.fenceReason }),
				});
			}
		}

		if (registered === undefined) return "unreachable";

		clearLocalGrace();
		sessionHealthy = true;
		diag.setSessionState({ connectionId, online: true });
		log.info("machine.connected", {
			serverUrl,
			workspacesRoot,
			mounts: wireMounts.map((mount) => mount.name),
		});
		onConnected?.();

		let outcome: SessionOutcome = "opened";
		const currentOutcome = (): SessionOutcome => outcome;
		const endWith = (next: SessionOutcome) => {
			if (outcome === "opened") outcome = next;
			if (next === "replaced" || next === "outdated") {
				fatalStop.abort();
			}
			sessionEnding.abort();
		};

		const leaseTtlMs = registered.leaseTtlMs;
		const heartbeatEveryMs = Math.min(
			5_000,
			Math.max(30, Math.floor(leaseTtlMs / 3)),
		);

		// Resolves with what the page now shows, or nothing when the session ends.
		async function checkAndReport(
			stop: AbortSignal,
			earlier?: MachineProgramsReport["programs"],
		): Promise<MachineProgramsReport["programs"] | undefined> {
			let programs: MachineProgramsReport["programs"];
			try {
				programs = await check(stop);
			} catch (error) {
				if (stop.aborted || error instanceof ProbeAbortedError) {
					return;
				}
				log.error("machine.probe_failed", { error });
				if (earlier === undefined) sessionEnding.abort();
				return earlier;
			}
			if (stop.aborted) {
				return;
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
				const res = await sendHeartbeat(connectionId, {
					register: false,
					programs,
					sessionSignal,
				});
				if (res.kind === "rejected") {
					if (!stop.aborted) sessionEnding.abort();
					return;
				}
				if (res.kind === "outdated") {
					endWith("outdated");
					return;
				}
				if (res.kind === "ok") {
					if (res.data.replaced) {
						endWith("replaced");
						return;
					}
					log.info("machine.programs_reported", {
						claudeCode: programs["claude-code"].loggedIn,
						codex: programs.codex.loggedIn,
						cursor: programs.cursor.loggedIn,
						antigravity: programs.antigravity.loggedIn,
					});
					return programs;
				}
				if (res.status === 400 || res.status === 409) {
					if (res.status === 400) {
						log.error("machine.programs_rejected", {
							status: res.status,
							traceId: res.traceId,
						});
					}
					sessionEnding.abort();
					return;
				}
				if (!logged) {
					log.error("machine.programs_unreported", {
						traceId: res.traceId,
						...(res.status === undefined ? {} : { status: res.status }),
					});
					logged = true;
				}
				await sleep(delayMs, undefined, { signal: stop }).catch(() => {});
				delayMs = Math.min(delayMs * 2, maxBackoffMs);
			}
		}

		const programsLoop = (async () => {
			const stop = AbortSignal.any([signal, sessionSignal]);
			const ended = new Promise<void>((resolve) => {
				stop.addEventListener("abort", () => resolve(), { once: true });
			});
			let reported = await checkAndReport(stop);
			while (untilRecheck !== undefined && reported !== undefined) {
				await Promise.race([untilRecheck(), ended]);
				if (stop.aborted) return;
				reported = await checkAndReport(stop, reported);
			}
		})();

		const heartbeatLoop = (async () => {
			const stop = AbortSignal.any([signal, sessionSignal]);
			while (!stop.aborted) {
				await sleep(heartbeatEveryMs, undefined, { signal: stop }).catch(
					() => {},
				);
				if (stop.aborted) break;
				const res = await sendHeartbeat(connectionId, {
					register: false,
					sessionSignal,
				});
				if (res.kind === "rejected") {
					if (!stop.aborted) sessionEnding.abort();
					return;
				}
				if (res.kind === "outdated") {
					endWith("outdated");
					return;
				}
				if (res.kind === "ok") {
					if (res.data.replaced) {
						endWith("replaced");
						return;
					}
					continue;
				}
				if (!stop.aborted) {
					sessionEnding.abort();
				}
				return;
			}
		})();

		let consecutivePoolResets = 0;

		const pullOnce = async (
			freeSlots: number,
			waitMs: number,
			stop: AbortSignal,
		): Promise<"continue" | "ended"> => {
			const sentTraceId = newId.trace();
			try {
				const response = await activeTransport.fetch(
					new URL(machinePaths.pull, serverUrl),
					{
						method: "POST",
						headers: {
							...versioned,
							authorization,
							[traceIdHeader]: sentTraceId,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							connectionId,
							freeSlots,
							waitMs,
						}),
						redirect: "error",
						requestClass: "pull",
						waitMs,
						signal: stop,
					},
				);
				const pullCorr = responseCorrelation(response, sentTraceId);
				const echoedTraceId = pullCorr.traceId;
				const fenceReason =
					response.headers.get(fenceReasonHeader) ?? undefined;
				diag.recordTrace(echoedTraceId, pullCorr);
				if (response.status === 401) {
					await response.body?.cancel();
					if (!stop.aborted) sessionEnding.abort();
					return "ended";
				}
				if (response.status === 426) {
					await response.body?.cancel();
					endWith("outdated");
					return "ended";
				}
				if (!response.ok) {
					await response.body?.cancel();
					diag.hub.recordEvent({
						level: "warn",
						domain: "machine_runs",
						event: "machine.pull_failed",
						traceId: echoedTraceId,
						fields: {
							status: response.status,
							...(fenceReason === undefined ? {} : { fenceReason }),
						},
					});
					if (!stop.aborted) sessionEnding.abort();
					return "ended";
				}
				const parsed = MachinePullResponse.safeParse(
					await readBoundedJson(response, maxPullChars(freeSlots)),
				);
				if (!parsed.success) {
					if (!stop.aborted) sessionEnding.abort();
					return "ended";
				}
				consecutivePoolResets = 0;
				if (parsed.data.replaced) {
					diag.hub.recordEvent({
						level: "warn",
						domain: "machine_runs",
						event: "machine.replaced",
						traceId: echoedTraceId,
						fields: { connectionId },
					});
					endWith("replaced");
					return "ended";
				}
				for (const abortId of parsed.data.abortRunIds) {
					jobs.get(abortId)?.controller.abort();
				}
				for (const pulledJob of parsed.data.jobs) {
					startLocalJob(pulledJob);
				}
				for (const task of parsed.data.syncTasks) {
					startSyncTask(task);
				}
				return "continue";
			} catch (error) {
				if (
					!stop.aborted &&
					error instanceof MachineTransportNetworkError &&
					error.evictedByPoolReset &&
					consecutivePoolResets < 2
				) {
					consecutivePoolResets += 1;
					await sleep(50, undefined, { signal: stop }).catch(() => {});
					return stop.aborted ? "ended" : "continue";
				}
				if (!stop.aborted) {
					log.error("machine.stream_failed", {
						traceId: sentTraceId,
						error,
						cause: causeOf(error),
					});
					sessionEnding.abort();
				}
				return "ended";
			}
		};

		let quickPullFlight: Promise<void> | undefined;
		let quickPullAgain = false;

		const triggerQuickPull = (stop: AbortSignal) => {
			if (stop.aborted || jobs.size >= maxJobs) return;
			if (quickPullFlight !== undefined) {
				quickPullAgain = true;
				return;
			}
			const work = (async () => {
				do {
					quickPullAgain = false;
					const slots = Math.max(0, maxJobs - jobs.size);
					if (slots <= 0 || stop.aborted) break;
					const step = await pullOnce(slots, 0, stop);
					if (step === "ended") break;
				} while (quickPullAgain && !stop.aborted && jobs.size < maxJobs);
			})().finally(() => {
				quickPullFlight = undefined;
			});
			quickPullFlight = work;
		};

		const pullLoop = (async () => {
			const stop = AbortSignal.any([signal, sessionSignal]);
			try {
				while (!stop.aborted) {
					if (quickPullFlight !== undefined) {
						await quickPullFlight;
						if (stop.aborted) return;
					}
					const freeSlots = Math.max(0, maxJobs - jobs.size);
					notifySlotChanged = () => {
						if (freeSlots === 0 && jobs.size < maxJobs && !stop.aborted) {
							triggerQuickPull(stop);
						}
					};
					const step = await pullOnce(freeSlots, 4_000, stop);
					notifySlotChanged = () => {};
					if (step === "ended") return;
					if (quickPullFlight === undefined) exitIfIdle();
				}
			} finally {
				notifySlotChanged = () => {};
				await quickPullFlight;
			}
		})();

		try {
			await Promise.all([programsLoop, heartbeatLoop, pullLoop]);
		} finally {
			sessionHealthy = false;
			diag.setSessionState({ online: false });
			sessionEnding.abort();
			if (
				signal.aborted ||
				currentOutcome() === "replaced" ||
				currentOutcome() === "outdated"
			) {
				fatalStop.abort();
				for (const { controller } of jobs.values()) {
					controller.abort();
				}
			} else {
				noteOutage();
			}
		}
		log.info("machine.disconnected", { serverUrl });
		return outcome;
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
				const sentTraceId = newId.trace();
				const response = await activeTransport.fetch(
					new URL(machinePaths.hurry, serverUrl),
					{
						method: "POST",
						headers: {
							...versioned,
							authorization,
							[traceIdHeader]: sentTraceId,
							"content-type": "application/json",
						},
						body: "{}",
						redirect: "error",
						requestClass: "hurry",
						signal,
					},
				);
				const hurryCorr = responseCorrelation(response, sentTraceId);
				diag.recordTrace(hurryCorr.traceId, hurryCorr);
				if (response.ok) {
					const body = (await response.json()) as { hurry?: boolean };
					if (body.hurry === true) return;
				} else {
					await response.body?.cancel();
				}
			} catch {}
			left -= Date.now() - askedAt;
		}
	};

	let backoffMs = minBackoffMs;
	let stopJobs = false;
	try {
		while (!signal.aborted) {
			const outcome = await runSession();
			switch (outcome) {
				case "rejected":
					stopJobs = true;
					fatalStop.abort();
					throw new MachineTokenRejectedError(serverUrl);
				case "outdated":
					stopJobs = true;
					fatalStop.abort();
					log.error("machine.outdated", {
						serverUrl,
						contract: contractVersion.machine,
						hint: `Start the current version with: ${connectCommand(serverUrl)}. In a checkout, run git pull and pnpm install first.`,
					});
					throw new MachineOutdatedError(serverUrl);
				case "replaced":
					stopJobs = true;
					fatalStop.abort();
					log.error("machine.replaced", { serverUrl });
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
			const inGrace = outageAt !== undefined && Date.now() - outageAt < graceMs;
			const delayMs = inGrace ? minBackoffMs : backoffMs;
			if (!inGrace) {
				backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
			}
			diag.recordReconnect({ inMs: delayMs, reason: outcome });
			log.info("machine.reconnecting", { serverUrl, inMs: delayMs });
			await waitToReconnect(delayMs);
		}
	} finally {
		clearInterval(idleTimer);
		clearLocalGrace();
		if (signal.aborted || stopJobs) {
			fatalStop.abort();
			for (const { controller } of jobs.values()) {
				controller.abort();
			}
		}
		await Promise.allSettled(settling);
		ownerCommands.close();
		if (ownsTransport) {
			await activeTransport.close().catch(() => {});
		}
	}
};
