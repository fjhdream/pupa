import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
	AgentMember,
	Message,
	RunOutcome,
	RunStep,
} from "../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	type MachineId,
	newId,
	type RunId,
} from "../../packages/contract/src/ids.ts";
import { imagesOf } from "../../packages/contract/src/images.ts";
import { parseMentions } from "../../packages/contract/src/mentions.ts";
import type { RunPermissions } from "../../packages/contract/src/permissions.ts";
import {
	effectiveReviewStatus,
	latestArtifacts,
	type RoomState,
	type Run,
	workspaceOfMember,
} from "../../packages/contract/src/room.ts";
import {
	ArtifactName,
	type MountName,
	type RoomArtifact,
	type Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { cleanInboxArtifacts } from "../runtime/chat-assets.ts";
import type { Logger } from "../runtime/log.ts";
import {
	assertRunnerAttachments,
	hidingWorkspace,
	type RunImage,
	type Runners,
} from "../runtime/runner.ts";
import { runnerFailureOf } from "../runtime/runner-failure.ts";
import {
	type ExecutionWorkspace,
	ensureExecutionWorkspace,
	executionWorkspace,
	guessMediaType,
	materializeWorkspaceFile,
	resolveArtifactStagingPaths,
	scanOutboxFiles,
} from "../runtime/workspace.ts";
import type { MeshOp, MeshOpPayload } from "./ops.ts";
import { type ProjectedDelivery, projectDelivery } from "./projector.ts";
import { buildMeshRunPrompt, parseMeshReplyControls } from "./prompt.ts";
import type { MeshStore } from "./store.ts";

export interface LocalMountDir {
	readonly name: MountName;
	readonly label: string;
	readonly path: string;
}

export interface MeshExecutor {
	reconcileDelivery(deliveryId: DeliveryId): void;
	reconcileAll(): void;
	cancelLocalRun(runId: RunId): boolean;
	activeRunCount(): number;
	close(): Promise<void>;
}

const maxConcurrentRuns = 4;

function findTriggerMessage(state: RoomState, run: Run): Message | undefined {
	for (const item of state.items) {
		if (item.kind === "message" && item.message.id === run.triggerMessageId) {
			return item.message;
		}
	}
	return undefined;
}

function findAgentMember(state: RoomState, run: Run): AgentMember | undefined {
	const member = state.members.find((item) => item.id === run.agentId);
	return member?.kind === "agent" ? member : undefined;
}

export function createMeshExecutor(options: {
	readonly store: MeshStore;
	readonly localMachineId: MachineId;
	readonly localMachineName: string;
	readonly workspacesRoot: string;
	readonly mounts?: readonly LocalMountDir[];
	readonly runners: Runners;
	readonly log: Logger;
	readonly ensureBlob: (sha256: Sha256) => Promise<boolean>;
	readonly appendAndBroadcast: (
		deliveryId: DeliveryId,
		payload: MeshOpPayload,
	) => MeshOp;
}): MeshExecutor {
	const {
		store,
		localMachineId,
		localMachineName,
		workspacesRoot,
		runners,
		log,
		ensureBlob,
		appendAndBroadcast,
	} = options;
	const mountByName = new Map<string, LocalMountDir>();
	for (const mount of options.mounts ?? []) {
		mountByName.set(mount.name, mount);
	}

	let closed = false;
	const activeControllers = new Map<RunId, AbortController>();
	const activeTasks = new Set<Promise<void>>();

	function resolveExecutionWorkspace(
		deliveryId: DeliveryId,
		agent: AgentMember,
		state: RoomState,
	): ExecutionWorkspace {
		const roomWorkspace = workspaceOfMember(state, agent.id);
		if (roomWorkspace?.backing.kind === "host-mount") {
			const mount = mountByName.get(roomWorkspace.backing.mountName);
			if (mount !== undefined) {
				const scratchDir = join(
					workspacesRoot,
					".scratch",
					deliveryId,
					roomWorkspace.id,
				);
				return ensureExecutionWorkspace(
					executionWorkspace({
						id: roomWorkspace.id,
						rootPath: resolve(mount.path),
						scratchDir,
					}),
				);
			}
		}
		const workspaceId = roomWorkspace?.id ?? newId.workspace();
		const rootPath = join(workspacesRoot, deliveryId, workspaceId);
		return ensureExecutionWorkspace(
			executionWorkspace({
				id: workspaceId,
				rootPath,
			}),
		);
	}

	async function stageInboxForRun(
		projected: ProjectedDelivery,
		ws: ExecutionWorkspace,
		triggerMessage: Message,
	): Promise<readonly RunImage[]> {
		cleanInboxArtifacts(ws.inboxPath);
		const latest = latestArtifacts(projected.state).filter(
			(item) => item.source.kind === "file",
		);
		const stagePaths = new Map(
			resolveArtifactStagingPaths(latest).map((entry) => [
				entry.artifact.id,
				entry.stagePath,
			]),
		);

		for (const artifact of latest) {
			if (artifact.source.kind !== "file") {
				continue;
			}
			const sha =
				projected.artifactBlobs.get(artifact.id) ?? artifact.source.sha256;
			await ensureBlob(sha);
			const blob = store.getBlob(sha);
			if (blob === undefined) {
				continue;
			}
			const relPath = stagePaths.get(artifact.id) ?? artifact.name;
			materializeWorkspaceFile({
				boundaryRoot: ws.rootPath,
				targetRoot: ws.inboxPath,
				relPath,
				bytes: blob.bytes,
				modePolicy: "user",
			});
		}

		const runImages: RunImage[] = [];
		const triggerAttachments = imagesOf(triggerMessage);
		if (triggerAttachments.length > 0) {
			const chatDir = join(ws.inboxPath, "chat-assets");
			mkdirSync(chatDir, { recursive: true });
			for (const attachment of triggerAttachments) {
				const sha =
					projected.imageBlobs.get(attachment.id) ??
					store.getImage(projected.delivery.id, attachment.id)?.sha256;
				if (sha === undefined) {
					continue;
				}
				await ensureBlob(sha);
				const blob = store.getBlob(sha);
				if (blob === undefined) {
					continue;
				}
				const safeName = attachment.name.replace(/[^A-Za-z0-9._-]+/g, "_");
				const target = join(chatDir, `${attachment.id}-${safeName}`);
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, blob.bytes, { mode: 0o600 });
				runImages.push({
					path: target,
					mediaType: attachment.mediaType,
					name: attachment.name,
					bytes: blob.bytes.byteLength,
				});
			}
		}

		return runImages;
	}

	function publishOutboxArtifacts(
		deliveryId: DeliveryId,
		agent: AgentMember,
		run: Run,
		ws: ExecutionWorkspace,
		previousOutboxHashes: ReadonlyMap<string, string>,
	): number {
		if (!existsSync(ws.outboxPath)) {
			return 0;
		}
		const scanned = scanOutboxFiles(ws.outboxPath);
		let published = 0;
		for (const file of scanned) {
			const fullPath = join(ws.outboxPath, file.path);
			let bytes: Uint8Array;
			try {
				bytes = readFileSync(fullPath);
			} catch (error) {
				void error;
				continue;
			}
			const sha256 = createHash("sha256").update(bytes).digest("hex") as Sha256;
			if (previousOutboxHashes.get(file.path) === sha256) {
				continue;
			}
			const nameParsed = ArtifactName.safeParse(file.path);
			if (!nameParsed.success) {
				continue;
			}
			const mediaType = guessMediaType(file.path);
			store.putBlob(bytes, mediaType, nameParsed.data);
			const artifact: RoomArtifact = {
				id: newId.artifact(),
				lineageKey: nameParsed.data,
				name: nameParsed.data,
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "file",
					mediaType,
					bytes: bytes.byteLength,
					sha256,
				},
				createdBy: agent.id,
				runId: run.id,
				workspaceId: ws.id,
			};
			appendAndBroadcast(deliveryId, {
				kind: "artifact.published",
				artifact,
				blobSha256: sha256,
			});
			published += 1;
		}
		return published;
	}

	async function executeRun(
		deliveryId: DeliveryId,
		run: Run,
		agent: AgentMember,
	): Promise<void> {
		const controller = new AbortController();
		activeControllers.set(run.id, controller);
		let stepBatch = 0;

		try {
			const runner = runners[agent.agent.runner];
			if (runner === undefined) {
				appendAndBroadcast(deliveryId, {
					kind: "run.finished",
					runId: run.id,
					outcome: {
						kind: "failed",
						failure: {
							reason: "machine-not-ready",
							machineName: localMachineName,
							runner: agent.agent.runner,
							state: "not-ready",
							hint: `此机器未配置 ${agent.agent.runner} 执行程序。`,
						},
					},
				});
				return;
			}

			const currentOps = store.listOpsForDelivery(deliveryId);
			const projected = projectDelivery(currentOps);
			if (projected === undefined) {
				return;
			}
			if (projected.cancelRequestedRuns.has(run.id)) {
				appendAndBroadcast(deliveryId, {
					kind: "run.finished",
					runId: run.id,
					outcome: { kind: "cancelled" },
				});
				return;
			}
			const triggerMessage = findTriggerMessage(projected.state, run);
			if (triggerMessage === undefined) {
				appendAndBroadcast(deliveryId, {
					kind: "run.finished",
					runId: run.id,
					outcome: {
						kind: "failed",
						failure: {
							reason: "agent",
							detail: "触发本次运行的消息不存在。",
						},
					},
				});
				return;
			}

			appendAndBroadcast(deliveryId, {
				kind: "run.started",
				runId: run.id,
			});

			const ws = resolveExecutionWorkspace(deliveryId, agent, projected.state);
			const previousOutboxHashes = new Map<string, string>();
			if (existsSync(ws.outboxPath)) {
				for (const existing of scanOutboxFiles(ws.outboxPath)) {
					try {
						const raw = readFileSync(join(ws.outboxPath, existing.path));
						previousOutboxHashes.set(
							existing.path,
							createHash("sha256").update(raw).digest("hex"),
						);
					} catch (error) {
						void error;
					}
				}
			}

			const runImages = await stageInboxForRun(projected, ws, triggerMessage);
			assertRunnerAttachments(
				agent.agent.runner,
				agent.agent.model,
				agent.displayName,
				runImages,
			);

			const builtPrompt = buildMeshRunPrompt({
				delivery: projected.delivery,
				state: projected.state,
				agent,
				triggerMessage,
			});

			const runPermissions: RunPermissions = {
				runner: agent.agent.runner,
				...agent.agent.permissions,
			} as RunPermissions;
			const wrappedRunner = hidingWorkspace(runner);
			const result = await wrappedRunner(
				{
					prompt: builtPrompt.prompt,
					systemPrompt: builtPrompt.systemPrompt,
					workspace: ws,
					model: agent.agent.model,
					signal: controller.signal,
					permissions: runPermissions,
					thinking: run.thinking ?? agent.agent.thinking,
					...(runImages.length > 0 ? { images: runImages } : {}),
				},
				(step: RunStep) => {
					if (controller.signal.aborted || closed) {
						return;
					}
					appendAndBroadcast(deliveryId, {
						kind: "run.progress",
						runId: run.id,
						step,
						batch: stepBatch,
					});
					stepBatch += 1;
				},
			);

			if (controller.signal.aborted) {
				appendAndBroadcast(deliveryId, {
					kind: "run.finished",
					runId: run.id,
					outcome: { kind: "cancelled" },
				});
				return;
			}

			const parsed = parseMeshReplyControls(result.reply);
			const replyBody = parsed.body.trim();
			const publishedCount = publishOutboxArtifacts(
				deliveryId,
				agent,
				run,
				ws,
				previousOutboxHashes,
			);

			if (parsed.patches.length > 0) {
				appendAndBroadcast(deliveryId, {
					kind: "context.patched",
					authorId: agent.id,
					patches: [...parsed.patches],
				});
			}

			if (parsed.deliverable !== null) {
				for (const item of parsed.deliverable.deliverables) {
					const artifact: RoomArtifact = {
						id: newId.artifact(),
						lineageKey: item.lineageKey,
						name: item.name,
						version: 1,
						parentArtifactId: null,
						source: item.source,
						createdBy: agent.id,
						runId: run.id,
						workspaceId: ws.id,
						...(item.summary !== undefined ? { summary: item.summary } : {}),
					};
					appendAndBroadcast(deliveryId, {
						kind: "artifact.published",
						artifact,
					});
				}
				if (parsed.deliverable.requestReview === true) {
					const latestProjected = projectDelivery(
						store.listOpsForDelivery(deliveryId),
					);
					if (
						latestProjected !== undefined &&
						effectiveReviewStatus(latestProjected.state) !== "review"
					) {
						appendAndBroadcast(deliveryId, {
							kind: "delivery.review_requested",
							requestedBy: agent.id,
						});
					}
				}
			}

			if (replyBody === "" && publishedCount === 0) {
				appendAndBroadcast(deliveryId, {
					kind: "run.finished",
					runId: run.id,
					outcome: { kind: "failed", failure: { reason: "no-reply" } },
				});
				return;
			}

			const finalBody =
				replyBody !== "" ? replyBody : `已发布 ${publishedCount} 份交付文件。`;
			const latestProjected = projectDelivery(
				store.listOpsForDelivery(deliveryId),
			);
			const members = latestProjected?.state.members ?? projected.state.members;
			const mentions = parseMentions(finalBody, members).filter(
				(memberId) => memberId !== agent.id,
			);
			const replyMessageId = newId.message();
			appendAndBroadcast(deliveryId, {
				kind: "message.posted",
				message: {
					id: replyMessageId,
					authorId: agent.id,
					body: finalBody,
					mentions,
				},
			});
			appendAndBroadcast(deliveryId, {
				kind: "run.finished",
				runId: run.id,
				outcome: { kind: "succeeded", replyMessageId },
			});

			// Cross-machine agent handoff: if this agent @mentioned another agent
			// (local or on another Tailscale peer), queue that agent's run!
			for (const mentionedId of mentions) {
				const target = members.find((member) => member.id === mentionedId);
				if (target?.kind !== "agent") {
					continue;
				}
				appendAndBroadcast(deliveryId, {
					kind: "run.queued",
					run: {
						id: newId.run(),
						agentId: target.id,
						triggerMessageId: replyMessageId,
					},
				});
			}
		} catch (error) {
			const outcome: RunOutcome = controller.signal.aborted
				? { kind: "cancelled" }
				: { kind: "failed", failure: runnerFailureOf(error) };
			appendAndBroadcast(deliveryId, {
				kind: "run.finished",
				runId: run.id,
				outcome,
			});
			log.warn("mesh.executor.run_ended_with_error", {
				deliveryId,
				runId: run.id,
				outcome: outcome.kind,
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			activeControllers.delete(run.id);
			store.markRunClaimFinished(run.id);
		}
	}

	function reconcileDelivery(deliveryId: DeliveryId): void {
		if (closed) {
			return;
		}
		const ops = store.listOpsForDelivery(deliveryId);
		const projected = projectDelivery(ops);
		if (projected === undefined) {
			return;
		}

		// Honor cancel requests received from any node in the mesh.
		for (const runId of projected.cancelRequestedRuns) {
			const active = activeControllers.get(runId);
			if (active !== undefined) {
				active.abort();
			}
		}

		for (const run of projected.pendingRuns) {
			if (activeControllers.size >= maxConcurrentRuns) {
				break;
			}
			const agent = findAgentMember(projected.state, run);
			if (agent === undefined) {
				continue;
			}
			// Strictly single-owner execution: ONLY the machine owning this agent runs it!
			if (
				agent.agent.host.kind !== "machine" ||
				agent.agent.host.machineId !== localMachineId
			) {
				continue;
			}
			if (projected.cancelRequestedRuns.has(run.id)) {
				if (store.claimRunLocally(run.id, deliveryId)) {
					appendAndBroadcast(deliveryId, {
						kind: "run.finished",
						runId: run.id,
						outcome: { kind: "cancelled" },
					});
					store.markRunClaimFinished(run.id);
				}
				continue;
			}
			if (!store.claimRunLocally(run.id, deliveryId)) {
				continue;
			}
			const task = executeRun(deliveryId, run, agent).finally(() => {
				activeTasks.delete(task);
				if (!closed) {
					reconcileDelivery(deliveryId);
				}
			});
			activeTasks.add(task);
		}
	}

	function reconcileAll(): void {
		if (closed) {
			return;
		}
		for (const deliveryId of store.listDeliveryIds()) {
			reconcileDelivery(deliveryId);
		}
	}

	return {
		reconcileDelivery,
		reconcileAll,
		cancelLocalRun(runId: RunId): boolean {
			const controller = activeControllers.get(runId);
			if (controller === undefined) {
				return false;
			}
			controller.abort();
			return true;
		},
		activeRunCount(): number {
			return activeControllers.size;
		},
		async close(): Promise<void> {
			closed = true;
			for (const controller of activeControllers.values()) {
				controller.abort();
			}
			await Promise.allSettled([...activeTasks]);
		},
	};
}
