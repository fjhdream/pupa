import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type AttachmentDeliveryPlan,
	blockedDeliverySentence,
	chatAssetsSubdir,
	planAttachmentDelivery,
} from "../../packages/contract/src/delivery-plan.ts";
import type { RunStep } from "../../packages/contract/src/events.ts";
import { newId, type TraceId } from "../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../packages/contract/src/images.ts";
import {
	inlineJobArtifactsLimit,
	type MachineJob,
	type MachineResultRequest,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { runPermissions } from "../../packages/contract/src/permissions.ts";
import { programTitle } from "../../packages/contract/src/programs.ts";
import { offersThinking } from "../../packages/contract/src/thinking.ts";
import { traceIdHeader } from "../../packages/contract/src/version.ts";
import type { Sha256 } from "../../packages/contract/src/workspaces.ts";
import { stageChatAssets } from "../runtime/chat-assets.ts";
import type { Logger } from "../runtime/log.ts";
import { ownerToolGuidance } from "../runtime/owner-tool.ts";
import {
	type AgentRunner,
	hidingWorkspace,
	type RunImage,
	type Runners,
} from "../runtime/runner.ts";
import {
	RunnerFailedError,
	runnerFailureOf,
} from "../runtime/runner-failure.ts";
import { workspaceScrubber } from "../runtime/runners/scrub.ts";
import {
	removeStagedImages,
	stageImageFiles,
} from "../runtime/staged-images.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	parseSyncDirective,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
} from "../runtime/workspace.ts";
import { type MachineDiagnostics, responseCorrelation } from "./diagnostics.ts";
import type { TrackedJob, WithWorkspaceLock } from "./job-table.ts";
import type { OwnerCommands } from "./owner-commands.ts";
import type { ServerPosts } from "./server-posts.ts";
import { type MachineServer, machineHeaders } from "./server-requests.ts";
import { unpushedWork } from "./unpushed-work.ts";
import {
	classifyMachineSyncError,
	type DeclaredMount,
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

/** What every job of this program works with. */
export interface JobContext {
	readonly server: MachineServer;
	readonly workspacesRoot: string;
	readonly mounts: readonly DeclaredMount[];
	readonly runners: Runners;
	readonly retryDelaysMs: readonly number[];
	readonly log: Logger;
	readonly diagnostics: MachineDiagnostics;
	readonly posts: ServerPosts;
	readonly ownerCommands: OwnerCommands;
	readonly withWorkspaceLock: WithWorkspaceLock;
}

/** One job that has a program to run and a workspace to run in. */
interface Run {
	readonly context: JobContext;
	readonly job: MachineJob;
	readonly signal: AbortSignal;
	readonly runner: AgentRunner;
	readonly workspace: ExecutionWorkspace;
	readonly plan: AttachmentDeliveryPlan<MessageImage>;
	readonly emit: (step: RunStep) => void;
}

/** What the desk held before the agent changed it. */
interface DeskBefore {
	readonly files?: ReturnType<typeof scanWorkspaceFiles>;
	readonly unsent: boolean;
}

function failed(detail: string): RunnerFailedError {
	return new RunnerFailedError({ reason: "agent", detail });
}

/** Runs one job and reports it. Whatever goes wrong becomes its result. */
export async function runJob(
	job: MachineJob,
	tracked: TrackedJob,
	context: JobContext,
): Promise<void> {
	const { log, posts } = context;
	const { signal } = tracked;
	const steps = posts.stepSender(tracked);
	log.info("machine.job_started", { runId: job.runId, epoch: job.epoch });
	const result = await work(job, context, signal, (step) => {
		if (!signal.aborted) steps.push(step);
	}).catch((error: unknown): MachineResultRequest => {
		const failure = runnerFailureOf(error);
		if (error instanceof RunnerFailedError) return { kind: "failed", failure };
		if (!signal.aborted) {
			log.error("machine.job_failed", { runId: job.runId, error });
		}
		const scrub = workspaceScrubber([
			context.workspacesRoot,
			...context.mounts.map((mount) => mount.rootPath),
		]);
		return {
			kind: "failed",
			failure: { ...failure, detail: scrub(failure.detail) },
		};
	});
	// Before the last steps go out, so that an outage cannot cost the reply.
	const wanted = tracked.finish();
	await steps.drained();
	log.info("machine.job_finished", {
		runId: job.runId,
		result: wanted ? result.kind : "aborted",
		...(wanted && result.kind === "failed"
			? {
					reason: result.failure.reason,
					detail: result.failure.detail.slice(0, 500),
				}
			: {}),
	});
	if (wanted) await posts.settle(tracked, result);
}

async function work(
	job: MachineJob,
	context: JobContext,
	signal: AbortSignal,
	emit: (step: RunStep) => void,
): Promise<MachineResultRequest> {
	const { log, workspacesRoot, mounts } = context;
	const program = programTitle[job.agent.runner];
	const runner = context.runners[job.agent.runner];
	if (runner === undefined) {
		log.error("machine.runner_missing", {
			runId: job.runId,
			runner: job.agent.runner,
		});
		throw failed(
			`这台机器的程序不能运行 ${program}。请更新机器程序后再 @ 它一次。`,
		);
	}
	const location = {
		workspaceId: job.workspace.id,
		backing: job.workspace.backing,
		workspacesRoot,
		mounts,
	};
	const resolved = resolveExecutionWorkspace(location);
	if (!resolved.ok) {
		log.error("machine.workspace_unavailable", {
			runId: job.runId,
			workspaceId: job.workspace.id,
			detail: resolved.detail,
		});
		throw failed(resolved.detail);
	}
	const plan = planAttachmentDelivery({
		runner: job.agent.runner,
		model: job.agent.model,
		trigger: job.images ?? [],
		history: job.historyImages ?? [],
	});
	const [blocked] = plan.blocked;
	if (blocked !== undefined) {
		throw failed(blockedDeliverySentence(program, blocked));
	}
	const { workspace } = resolved;
	const run = { context, job, signal, runner, workspace, plan, emit };
	// A job without images must not await anything before the lock. A sync that
	// arrived with it would go first.
	const staged =
		plan.nativeInline.length > 0 ? await stageInlineImages(run) : undefined;
	try {
		return await context.withWorkspaceLock(workspaceLockKey(location), () =>
			workInWorkspace(run, staged?.images ?? []),
		);
	} finally {
		try {
			removeStagedImages(staged?.dir);
		} catch (error) {
			// Left-over copies must not cost the run its reply.
			log.error("machine.staged_images_left", { runId: job.runId, error });
		}
	}
}

async function workInWorkspace(
	run: Run,
	inlineImages: readonly RunImage[],
): Promise<MachineResultRequest> {
	const { signal, workspace } = run;
	signal.throwIfAborted();
	const before = await prepareWorkspace(run);
	signal.throwIfAborted();
	const reply = await callRunner(run, inlineImages);
	if (signal.aborted) return { kind: "replied", reply };
	const syncError = await syncAfterRun(run, reply, before);
	const unpushed = await unpushedWork(workspace.rootPath, signal);
	return {
		kind: "replied",
		reply,
		...(syncError === undefined ? {} : { syncError }),
		...(unpushed === undefined ? {} : { unpushed }),
	};
}

async function prepareWorkspace(run: Run): Promise<DeskBefore> {
	const traceId = newId.trace();
	try {
		ensureExecutionWorkspace(run.workspace);
		const before = await syncBeforeRun(run, traceId);
		await stageAttachments(run);
		return before;
	} catch (error) {
		if (run.signal.aborted || error instanceof RunnerFailedError) throw error;
		const detail = reportSyncFailure(run, "pre-run", traceId, error);
		throw failed(`工作区同步失败：${detail}`);
	}
}

/** The workspace sync calls of one run, with what they share filled in. */
function syncCalls({ context, job, workspace, signal }: Run, traceId: TraceId) {
	return {
		sync: {
			...context.server,
			workspaceId: job.workspace.id,
			executionWs: workspace,
			traceId,
			signal,
		},
		retried: <T>(call: () => Promise<T>, progress?: () => number) =>
			retrySync(call, { delaysMs: context.retryDelaysMs, signal, progress }),
	};
}

async function syncBeforeRun(run: Run, traceId: TraceId): Promise<DeskBefore> {
	const { context, job, workspace } = run;
	const { pullBeforeRun, pushAfterRun, backing, artifacts } = job.workspace;
	if (!pullBeforeRun) return { unsent: false };
	const { sync, retried } = syncCalls(run, traceId);
	let before: DeskBefore = { unsent: false };
	if (backing.kind === "remote-desk") {
		const { unsent } = await retried(() =>
			pullRemoteDesk({ ...sync, keepUnsent: pushAfterRun }),
		);
		before = { files: scanWorkspaceFiles(workspace.rootPath), unsent };
	}
	// A job lists only so many. A full list may have left some out.
	const toStage =
		artifacts.length >= inlineJobArtifactsLimit
			? await retried(() => fetchLatestArtifacts(sync))
			: artifacts;
	await retried(() => stageRoomArtifacts({ ...sync, artifacts: toStage }));
	context.diagnostics.recordWorkspaceSync({
		workspaceId: job.workspace.id,
		status: "ok",
		traceId,
		phase: "pre-run",
	});
	return before;
}

/** Does what the reply or the workspace's sync mode asks for. Resolves with what went wrong. */
async function syncAfterRun(
	run: Run,
	reply: string,
	before: DeskBefore,
): Promise<string | undefined> {
	const { context, job, workspace, signal } = run;
	const { pushAfterRun, backing } = job.workspace;
	const { directive } = parseSyncDirective(reply);
	const hasDesk = backing.kind === "remote-desk";
	const traceId = newId.trace();
	const { sync, retried } = syncCalls(run, traceId);
	const fromRun = { runId: job.runId, runEpoch: job.epoch };
	let synced = false;
	try {
		let deskChanged = false;
		if (hasDesk && (directive?.pushDesk ?? pushAfterRun)) {
			const after = scanWorkspaceFilesChecked(workspace.rootPath);
			deskChanged =
				directive?.pushDesk === true ||
				before.unsent ||
				before.files === undefined ||
				after.truncated !== null ||
				!sameLocalFiles(before.files, after.files);
			if (deskChanged) markDeskUnsent(workspace);
		}
		if (directive?.publishOutbox ?? pushAfterRun) {
			synced = true;
			await retried(() => publishOutboxArtifacts({ ...sync, ...fromRun }));
		}
		if (deskChanged) {
			synced = true;
			const storedShas = new Set<Sha256>();
			await retried(
				() =>
					pushRemoteDesk({
						...sync,
						...fromRun,
						storedShas,
					}),
				() => storedShas.size,
			);
		}
		if (hasDesk && directive?.pullDesk === true) {
			synced = true;
			await retried(() => pullRemoteDesk(sync));
		}
		const wanted = directive?.pullArtifacts;
		if (wanted !== undefined) {
			synced = true;
			const artifacts = await retried(() =>
				fetchLatestArtifacts({
					...sync,
					...(wanted === "latest" ? {} : { artifactIds: wanted }),
				}),
			);
			await retried(() => stageRoomArtifacts({ ...sync, artifacts }));
		}
		if (synced) {
			context.diagnostics.recordWorkspaceSync({
				workspaceId: job.workspace.id,
				status: "ok",
				traceId,
				phase: "post-run",
			});
		}
		return undefined;
	} catch (error) {
		if (signal.aborted) return undefined;
		return reportSyncFailure(run, "post-run", traceId, error).slice(0, 400);
	}
}

function reportSyncFailure(
	{ context, job, workspace }: Run,
	phase: "pre-run" | "post-run",
	sentTraceId: TraceId,
	error: unknown,
): string {
	const { errorCode, httpStatus, traceId } = {
		traceId: sentTraceId,
		...classifyMachineSyncError(error),
	};
	const scrub = workspaceScrubber([
		workspace.rootPath,
		...workspace.redactRoots,
	]);
	const detail = scrub(error instanceof Error ? error.message : String(error));
	context.diagnostics.recordWorkspaceSync({
		workspaceId: job.workspace.id,
		status: "failed",
		...(httpStatus === undefined ? {} : { httpStatus }),
		errorCode,
		traceId,
		phase,
	});
	context.log.error("machine.workspace_sync_failed", {
		runId: job.runId,
		workspaceId: job.workspace.id,
		phase,
		traceId,
		errorCode,
		...(httpStatus === undefined ? {} : { status: httpStatus }),
		error: detail,
	});
	return detail;
}

/** Undefined when the bytes did not arrive whole. */
async function downloadImage(
	{ context, job, signal }: Run,
	image: MessageImage,
): Promise<Uint8Array | undefined> {
	const { serverUrl, token, transport } = context.server;
	async function download(url: URL, headers: Record<string, string>) {
		const sentTraceId = newId.trace();
		// Object storage has no use for our trace, and may refuse the header.
		const ours = url.origin === new URL(serverUrl).origin;
		try {
			const response = await transport.fetch(url, {
				headers: ours ? { ...headers, [traceIdHeader]: sentTraceId } : headers,
				redirect: "error",
				requestClass: "blob-transfer",
				signal,
			});
			const correlation = responseCorrelation(response, sentTraceId);
			context.diagnostics.recordTrace(correlation.traceId, correlation);
			if (!response.ok) {
				await response.body?.cancel();
				return undefined;
			}
			const bytes = new Uint8Array(await response.arrayBuffer());
			return bytes.byteLength === image.bytes ? bytes : undefined;
		} catch {
			// The caller decides what a missing attachment means for the run.
			return undefined;
		}
	}
	const directUrl = job.imageUrls?.[image.id];
	const direct =
		directUrl === undefined
			? undefined
			: await download(new URL(directUrl, serverUrl), {});
	return (
		direct ??
		download(
			new URL(machinePaths.jobImage(job.runId, image.id), serverUrl),
			machineHeaders(token),
		)
	);
}

async function downloadNeededImage(run: Run, image: MessageImage) {
	const bytes = await downloadImage(run, image);
	if (bytes === undefined) {
		throw failed("附件没有下载到这台电脑，所以 Agent 没有运行。");
	}
	return bytes;
}

async function stageInlineImages(run: Run) {
	const files = [];
	for (const { attachment } of run.plan.nativeInline) {
		const { id, name, mediaType } = attachment;
		const bytes = await downloadNeededImage(run, attachment);
		files.push({ id, name, mediaType, bytes });
	}
	return stageImageFiles(files);
}

async function stageAttachments(run: Run): Promise<void> {
	const { job, workspace, plan, signal } = run;
	const staged = [...plan.nativeLink, ...plan.workspaceStaged];
	// Also with nothing to stage, so that what earlier runs left goes away.
	if (
		staged.length === 0 &&
		!existsSync(join(workspace.inboxPath, chatAssetsSubdir))
	) {
		return;
	}
	const needed = new Set([
		...plan.nativeLink.map((entry) => entry.attachment.id),
		...plan.workspaceStaged
			.filter((entry) => entry.reason === "large-text")
			.map((entry) => entry.attachment.id),
	]);
	await stageChatAssets({
		executionWs: workspace,
		assets: staged.map(({ attachment }) => {
			const sha256 = job.imageHashes?.[attachment.id];
			return sha256 === undefined ? attachment : { ...attachment, sha256 };
		}),
		fetchBytes: (asset) =>
			needed.has(asset.id)
				? downloadNeededImage(run, asset)
				: downloadImage(run, asset),
		modePolicy: "user",
		skipMissing: true,
		signal,
	});
}

async function callRunner(
	{ context, job, runner, workspace, plan, signal, emit }: Run,
	inlineImages: readonly RunImage[],
): Promise<string> {
	const { agent } = job;
	const images: RunImage[] = [
		...inlineImages,
		...plan.nativeLink.map(({ attachment, stagePath }) => ({
			path: join(workspace.inboxPath, stagePath),
			mediaType: attachment.mediaType,
			name: attachment.name,
			bytes: attachment.bytes,
			delivery: "native-link" as const,
		})),
	];
	const ownerTool =
		job.ownerCommands === true
			? await context.ownerCommands.open({
					runId: job.runId,
					epoch: job.epoch,
					workspace,
					signal,
					emit,
				})
			: undefined;
	try {
		const { reply } = await hidingWorkspace(runner)(
			{
				prompt: job.prompt,
				systemPrompt:
					ownerTool === undefined
						? job.systemPrompt
						: `${job.systemPrompt}\n\n${ownerToolGuidance}`,
				...(ownerTool === undefined
					? {}
					: { ownerTool: { url: ownerTool.url } }),
				workspace,
				model: agent.model,
				permissions: runPermissions(agent),
				...(offersThinking(agent.runner) &&
				agent.thinking?.runner === agent.runner
					? { thinking: agent.thinking }
					: {}),
				signal,
				...(images.length > 0 ? { images } : {}),
			},
			emit,
		);
		return reply;
	} finally {
		await ownerTool?.close();
	}
}
