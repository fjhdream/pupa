import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { Context, Hono } from "hono";
import {
	ArtifactId,
	type DeliveryId,
	newId,
	RunId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	CommitWorkspaceManifestRequest,
	CompleteWorkspaceSyncRequest,
	type JobArtifactList,
	machineApi,
	machineIdempotencyKeyHeader,
	machineRunEpochHeader,
	type PublishedWorkspaceArtifact,
	type UploadedWorkspaceBlob,
} from "../../../../../packages/contract/src/machine-api.ts";
import {
	compareVersions,
	contractHeader,
	contractQuery,
	version,
	versionOf,
} from "../../../../../packages/contract/src/version.ts";
import {
	AcceptArtifactRequest,
	type AcceptedArtifactResponse,
	RequestWorkspaceSyncRequest,
	UpdateWorkspacePolicyRequest,
	type UploadedArtifact,
	type WorkspacePolicyResponse,
	type WorkspaceSyncResponse,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	artifactLimits,
	artifactNameFromHeader,
	artifactNameHeader,
	artifactRunHeader,
	artifactSummaryHeader,
	cleanArtifactName,
	Sha256,
	type WorkspaceManifest,
} from "../../../../../packages/contract/src/workspaces.ts";
import type { Logger } from "../../../../runtime/log.ts";
import type { PeerIdentityResolver } from "../../../../runtime/tailscale/index.ts";
import { executionWorkspace } from "../../../../runtime/workspace.ts";
import type { EventStream } from "../../../event-stream.ts";
import {
	fail,
	mount,
	notFound,
	parseBody,
	refuse,
	withBody,
} from "../../../http.ts";
import {
	createMachineAuthenticator,
	type MachineFenceEvent,
} from "../../../machine-tailscale.ts";
import type { MachineRecord } from "../../../store.ts";
import type { Sessions } from "../../accounts/index.ts";
import type { ObjectStore } from "../../images/index.ts";
import type { Rooms } from "../../rooms/index.ts";
import {
	acceptArtifact,
	readSeatedIn,
	seatedIn,
	updateWorkspacePolicy,
} from "../../rooms/index.ts";
import { mountPromoteImageRoute } from "../promote-asset.ts";
import {
	type FileRoomArtifactRowRecord,
	isFileRoomArtifactRow,
	type WorkspaceRecord,
} from "../rows.ts";
import {
	publishOutboxAndPushServerWorkspace,
	publishRoomArtifact,
	pullServerWorkspace,
	serverWorkspaceRoot,
	tryWithServerWorkspaceLock,
	WorkspaceSyncAbortedError,
} from "../server-workspace.ts";
import type { WorkspacesStore } from "../store.ts";
import {
	createWorkspaceSyncErrorResponder,
	formatSyncError,
	type WorkspaceSyncFailureRecord,
	workspaceUpdatedEvent,
} from "../sync-errors.ts";
import {
	mountDirectTransferRoutes,
	presignManifestBlobUrls,
	resolveJobArtifactsWithUrls,
} from "./direct-transfer.ts";
import { mountEditionRoutes } from "./editions.ts";

const mediaTypeFromHeader = (header: string | undefined): string => {
	const raw = header?.split(";")[0]?.trim().toLowerCase();
	if (raw === undefined || raw.length === 0 || raw.length > 160) {
		return "application/octet-stream";
	}
	return raw;
};

const summaryFromHeader = (header: string | undefined): string | undefined => {
	if (header === undefined) return undefined;
	let decoded = header;
	try {
		decoded = decodeURIComponent(header);
	} catch {}
	const trimmed = decoded.trim();
	if (trimmed === "") return undefined;
	return [...trimmed].slice(0, 400).join("");
};

const contentDispositionAttachment = (name: string): string => {
	const base = basename(cleanArtifactName(name)) || "artifact.bin";
	const ascii = base.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "");
	return `attachment; filename="${ascii === "" ? "artifact.bin" : ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
};

export const workspaceRoutes = (
	app: Hono,
	{
		store,
		rooms,
		sessions,
		eventStream,
		objectStore,
		dataDir,
		log,
		onSyncFailure,
		peerIdentityResolver,
		onMachineFence,
		runsServerWorkspaces = true,
	}: {
		store: WorkspacesStore;
		rooms: Rooms;
		sessions: Sessions;
		eventStream: EventStream;
		objectStore: ObjectStore;
		dataDir: string;
		log?: Logger;
		onSyncFailure?: (record: WorkspaceSyncFailureRecord) => void;
		peerIdentityResolver?: PeerIdentityResolver;
		onMachineFence?: (event: MachineFenceEvent) => void;
		runsServerWorkspaces?: boolean;
	},
) => {
	const syncErrors = createWorkspaceSyncErrorResponder({ log, onSyncFailure });
	const readSeated = readSeatedIn({ store, sessions });
	const seated = seatedIn({ rooms, sessions });

	const downloadObject = async (
		c: Context,
		key: string,
		headers: Record<string, string>,
	) => {
		const object = await objectStore.streamObject(key);
		if (object === undefined) return notFound(c);
		if (object.bytes !== undefined) {
			headers["content-length"] = String(object.bytes);
		}
		return new Response(object.body, {
			headers: {
				...headers,
				"x-content-type-options": "nosniff",
				"cache-control": "private",
			},
		});
	};

	const artifactRedirectAt = version("4.2.0");

	const downloadArtifact = async (
		c: Context,
		deliveryId: DeliveryId,
		allowRedirect = false,
	) => {
		const artifactId = ArtifactId.safeParse(c.req.param("artifactId"));
		if (!artifactId.success) return notFound(c);
		const row = await store.roomArtifact(deliveryId, artifactId.data);
		if (row === undefined || !isFileRoomArtifactRow(row)) return notFound(c);
		const disposition = contentDispositionAttachment(row.name);
		if (allowRedirect) {
			const url = await objectStore.presignObjectDownload({
				objectKey: row.objectKey,
				contentType: row.mediaType,
				contentDisposition: disposition,
			});
			if (url !== undefined) return c.redirect(url, 307);
		}
		return downloadObject(c, row.objectKey, {
			"content-type": row.mediaType,
			"content-disposition": disposition,
		});
	};

	const authenticatedMachine = createMachineAuthenticator({
		store,
		peerIdentityResolver,
		log,
		onFence: onMachineFence,
	});

	const ownedWorkspace = (
		handler: (
			c: Context,
			machine: MachineRecord,
			workspace: WorkspaceRecord,
		) => Response | Promise<Response>,
	) =>
		authenticatedMachine(async (c, machine) => {
			const workspaceId = WorkspaceId.safeParse(c.req.param("workspaceId"));
			if (!workspaceId.success) return notFound(c);
			const workspace = await store.workspace(workspaceId.data);
			if (
				workspace === undefined ||
				workspace.hostKind !== "machine" ||
				workspace.machineId !== machine.id
			) {
				return notFound(c);
			}
			return handler(c, machine, workspace);
		});

	// --- Web artifact & workspace routes ---

	mount(
		app,
		webApi.uploadArtifact,
		seated(async (c, { room, member }) => {
			const name = ArtifactName.parse(
				artifactNameFromHeader(c.req.header(artifactNameHeader)),
			);
			const mediaType = mediaTypeFromHeader(c.req.header("content-type"));
			const summary = summaryFromHeader(c.req.header(artifactSummaryHeader));
			const bytes = new Uint8Array(await c.req.arrayBuffer());
			if (bytes.byteLength > artifactLimits.maxBytes) {
				return fail(
					c,
					413,
					"invalid_request",
					"Artifact exceeds the 100 MB size limit.",
				);
			}
			const artifact = await publishRoomArtifact({
				store,
				objectStore,
				append: (events) => room.append(events),
				inTransaction: (work) =>
					room.transaction(() => work((events) => room.append(events))),
				deliveryId: room.delivery.id,
				name,
				mediaType,
				bytes,
				createdBy: member.id,
				runId: null,
				workspaceId: null,
				summary,
				nowIso: new Date().toISOString(),
			});
			return c.json({ artifact } satisfies UploadedArtifact, 201);
		}),
	);

	mount(
		app,
		webApi.downloadArtifact,
		readSeated((c, { delivery }) => {
			const sent = c.req.header(contractHeader) ?? c.req.query(contractQuery);
			const allowRedirect =
				compareVersions(versionOf(sent), artifactRedirectAt) >= 0;
			return downloadArtifact(c, delivery.id, allowRedirect);
		}),
	);

	mountPromoteImageRoute(app, { store, objectStore, dataDir, seated });

	mount(
		app,
		webApi.acceptArtifact,
		withBody(
			seated,
			AcceptArtifactRequest,
			async (c, body, { room, member }) => {
				const artifactId = ArtifactId.safeParse(c.req.param("artifactId"));
				if (!artifactId.success) return notFound(c);
				const outcome = await room.transaction(async () => {
					const decision = acceptArtifact(
						room.state(),
						member,
						artifactId.data,
						body,
					);
					if (!decision.ok) return decision;
					await room.append(decision.events);
					const accepted = decision.events[0];
					if (accepted?.kind !== "artifact.accepted") {
						return {
							ok: false as const,
							rejection: { kind: "artifact_not_found" as const },
						};
					}
					return {
						ok: true as const,
						artifactId: accepted.artifactId,
						lineageKey: accepted.lineageKey,
						strategy: accepted.strategy,
					};
				});
				if (!outcome.ok) return refuse(c, outcome.rejection);
				return c.json(
					{
						artifactId: outcome.artifactId,
						lineageKey: outcome.lineageKey,
						strategy: outcome.strategy,
					} satisfies AcceptedArtifactResponse,
					200,
				);
			},
		),
	);

	mountEditionRoutes(app, seated);

	mount(
		app,
		webApi.updateWorkspacePolicy,
		withBody(
			seated,
			UpdateWorkspacePolicyRequest,
			async (c, body, { room }) => {
				const workspaceId = WorkspaceId.safeParse(c.req.param("workspaceId"));
				if (!workspaceId.success) return notFound(c);
				const outcome = await room.transaction(async () => {
					const existing = await store.workspace(workspaceId.data);
					if (
						existing === undefined ||
						existing.deliveryId !== room.delivery.id
					) {
						return {
							ok: false as const,
							rejection: { kind: "workspace_not_found" as const },
						};
					}
					const updated = await store.updateWorkspacePolicy({
						id: existing.id,
						syncMode: body.syncMode,
						updatedAt: new Date().toISOString(),
					});
					if (updated === undefined) {
						return {
							ok: false as const,
							rejection: { kind: "workspace_not_found" as const },
						};
					}
					if (room.state().workspaces.has(existing.id)) {
						const decision = updateWorkspacePolicy(
							room.state(),
							existing.id,
							body.syncMode,
						);
						if (!decision.ok) return decision;
						await room.append(decision.events);
					} else {
						await room.append([
							workspaceUpdatedEvent(updated, {
								lastSyncedAt: updated.lastSyncedAt,
							}),
						]);
					}
					return {
						ok: true as const,
						workspaceId: updated.id,
						syncMode: updated.syncMode,
					};
				});
				if (!outcome.ok) return refuse(c, outcome.rejection);
				return c.json(
					{
						workspaceId: outcome.workspaceId,
						syncMode: outcome.syncMode,
					} satisfies WorkspacePolicyResponse,
					200,
				);
			},
		),
	);

	mount(
		app,
		webApi.syncWorkspace,
		withBody(
			seated,
			RequestWorkspaceSyncRequest,
			async (c, body, { room, member }) => {
				const workspaceId = WorkspaceId.safeParse(c.req.param("workspaceId"));
				if (!workspaceId.success) return notFound(c);
				const workspace = await store.workspace(workspaceId.data);
				if (
					workspace === undefined ||
					workspace.deliveryId !== room.delivery.id
				) {
					return notFound(c);
				}
				const syncId = newId.workspaceSync();
				const nowIso = new Date().toISOString();
				if (workspace.hostKind === "server") {
					const publishWakeup = async () => {
						await eventStream
							.publishControl({
								kind: "run.wakeup",
								hostKind: "server",
								machineId: null,
							})
							.catch(() => undefined);
					};
					const enqueueServerSync = async () => {
						const enqueued = await store.enqueueOrClaimServerWorkspaceSync({
							id: syncId,
							workspaceId: workspace.id,
							deliveryId: room.delivery.id,
							direction: body.direction,
							requestedBy: member.id,
							claimOwner: eventStream.nodeId,
							createdAt: nowIso,
							claimImmediately: false,
						});
						if (enqueued.kind === "not_found") return notFound(c);
						await publishWakeup();
						return c.json(
							{
								syncId,
								status: "queued",
							} satisfies WorkspaceSyncResponse,
							202,
						);
					};
					if (!runsServerWorkspaces) {
						return await enqueueServerSync();
					}
					const executionWs = executionWorkspace({
						id: workspace.id,
						rootPath: serverWorkspaceRoot(dataDir, workspace.id),
					});
					const locked = await tryWithServerWorkspaceLock(
						executionWs.rootPath,
						async (): Promise<Response> => {
							const admission = await store.enqueueOrClaimServerWorkspaceSync({
								id: syncId,
								workspaceId: workspace.id,
								deliveryId: room.delivery.id,
								direction: body.direction,
								requestedBy: member.id,
								claimOwner: eventStream.nodeId,
								createdAt: nowIso,
								claimImmediately: true,
							});
							if (admission.kind === "not_found") return notFound(c);
							if (admission.kind === "queued") {
								await publishWakeup();
								return c.json(
									{
										syncId,
										status: "queued",
									} satisfies WorkspaceSyncResponse,
									202,
								);
							}
							const sync = admission.sync;
							const syncController = new AbortController();
							const assertSyncClaimActive = async () => {
								if (syncController.signal.aborted) {
									throw new WorkspaceSyncAbortedError();
								}
								const renewed = await store.renewServerWorkspaceSync({
									syncId: sync.id,
									claimOwner: eventStream.nodeId,
									claimEpoch: sync.claimEpoch,
									updatedAt: new Date().toISOString(),
								});
								if (renewed === undefined) {
									syncController.abort();
									throw new WorkspaceSyncAbortedError();
								}
							};
							const settleInlineSync = async (ok: boolean, error?: string) => {
								const settled = await store
									.completeServerWorkspaceSync({
										syncId: sync.id,
										claimOwner: eventStream.nodeId,
										claimEpoch: sync.claimEpoch,
										ok,
										...(error === undefined ? {} : { error }),
										updatedAt: new Date().toISOString(),
									})
									.catch(() => undefined);
								if (settled !== undefined) {
									if (!ok && error !== undefined) {
										const latest = await store
											.workspace(workspace.id)
											.catch(() => undefined);
										if (
											latest !== undefined &&
											latest.deliveryId === room.delivery.id
										) {
											await room
												.append([
													workspaceUpdatedEvent(latest, {
														lastSyncError: formatSyncError(error),
													}),
												])
												.catch(() => undefined);
										}
									}
									await publishWakeup();
								}
							};
							const renewTimer = setInterval(() => {
								void store
									.renewServerWorkspaceSync({
										syncId: sync.id,
										claimOwner: eventStream.nodeId,
										claimEpoch: sync.claimEpoch,
										updatedAt: new Date().toISOString(),
									})
									.then((renewed) => {
										if (renewed === undefined) {
											syncController.abort();
										}
									})
									.catch(() => undefined);
							}, 5_000);
							renewTimer.unref();
							try {
								await assertSyncClaimActive();
								const latest = await store.workspace(workspace.id);
								if (
									latest === undefined ||
									latest.deliveryId !== room.delivery.id
								) {
									await settleInlineSync(false, "Server workspace not found.");
									return notFound(c);
								}
								let current = latest;
								if (body.direction === "pull" || body.direction === "both") {
									await pullServerWorkspace({
										store,
										objectStore,
										workspace: current,
										executionWs,
										signal: syncController.signal,
										assertActive: assertSyncClaimActive,
									});
								}
								const syncIso = new Date().toISOString();
								if (body.direction === "push" || body.direction === "both") {
									const pushed = await publishOutboxAndPushServerWorkspace({
										store,
										objectStore,
										append: (events) => room.append(events),
										inTransaction: (work) =>
											room.transaction(() =>
												work((events) => room.append(events)),
											),
										signal: syncController.signal,
										assertActive: assertSyncClaimActive,
										syncId: sync.id,
										workspace: current,
										executionWs,
										agentId: current.memberId,
										runId: null,
										publishOutbox: true,
										pushDesk: true,
										forceCommit: true,
										nowIso: syncIso,
									});
									current = pushed.workspace;
								} else {
									await room.transaction(async () => {
										await assertSyncClaimActive();
										await room.append([
											workspaceUpdatedEvent(current, {
												lastSyncedAt: syncIso,
												lastSyncError: null,
											}),
										]);
									});
								}
								await settleInlineSync(true);
								return c.json(
									{
										syncId,
										status: "completed",
										remoteRevision: current.remoteRevision,
									} satisfies WorkspaceSyncResponse,
									200,
								);
							} catch (error) {
								return await syncErrors.handleInline(
									c,
									error,
									workspace.id,
									sync.id,
									syncController.signal.aborted,
									(message) => settleInlineSync(false, message),
								);
							} finally {
								clearInterval(renewTimer);
							}
						},
					);
					if (!locked.acquired) {
						return await enqueueServerSync();
					}
					return locked.value;
				}
				if (workspace.machineId === null) return notFound(c);
				await store.enqueueWorkspaceSync({
					id: syncId,
					workspaceId: workspace.id,
					deliveryId: room.delivery.id,
					machineId: workspace.machineId,
					direction: body.direction,
					requestedBy: member.id,
					createdAt: nowIso,
				});
				await eventStream.publishControl({
					kind: "run.wakeup",
					hostKind: "machine",
					machineId: workspace.machineId,
				});
				return c.json(
					{
						syncId,
						status: "queued",
					} satisfies WorkspaceSyncResponse,
					202,
				);
			},
		),
	);

	// --- Machine workspace & artifact routes ---

	mount(
		app,
		machineApi.workspaceManifest,
		ownedWorkspace(async (c, _machine, workspace) => {
			const blobDownloadUrls = await presignManifestBlobUrls(
				objectStore,
				workspace,
			);
			return c.json({
				workspaceId: workspace.id,
				revision: workspace.remoteRevision,
				files: [...workspace.manifest],
				updatedAt: workspace.updatedAt,
				...(blobDownloadUrls === undefined ? {} : { blobDownloadUrls }),
			} satisfies WorkspaceManifest);
		}),
	);

	const parseRunFenceHeaders = (
		c: Context,
	):
		| { ok: true; runId: RunId | null; runEpoch: number | undefined }
		| { ok: false; response: Response } => {
		const rawRun = c.req.header(artifactRunHeader);
		if (rawRun === undefined || rawRun.trim() === "") {
			return { ok: true, runId: null, runEpoch: undefined };
		}
		const parsedRun = RunId.safeParse(rawRun.trim());
		if (!parsedRun.success) {
			return {
				ok: false,
				response: fail(c, 400, "invalid_request", "Invalid run id header."),
			};
		}
		const rawEpoch = c.req.header(machineRunEpochHeader);
		let runEpoch: number | undefined;
		if (rawEpoch !== undefined && rawEpoch.trim() !== "") {
			const trimmedEpoch = rawEpoch.trim();
			if (!/^[1-9]\d*$/.test(trimmedEpoch)) {
				return {
					ok: false,
					response: fail(
						c,
						400,
						"invalid_request",
						"Invalid run epoch header.",
					),
				};
			}
			runEpoch = Number(trimmedEpoch);
		}
		return { ok: true, runId: parsedRun.data, runEpoch };
	};

	const assertMachineRunActive = async (
		machine: MachineRecord,
		workspace: WorkspaceRecord,
		runId: RunId,
		runEpoch: number | undefined,
	) => {
		const live = await store.durableRun(runId);
		if (
			live === undefined ||
			live.deliveryId !== workspace.deliveryId ||
			live.agentId !== workspace.memberId ||
			live.machineId !== machine.id ||
			live.status === "finished" ||
			live.cancelRequested ||
			(runEpoch !== undefined && live.leaseEpoch !== runEpoch)
		) {
			throw new WorkspaceSyncAbortedError();
		}
	};

	mount(
		app,
		machineApi.commitWorkspaceManifest,
		ownedWorkspace(async (c, machine, workspace) => {
			const fence = parseRunFenceHeaders(c);
			if (!fence.ok) return fence.response;
			const body = await parseBody(c, CommitWorkspaceManifestRequest);
			if (!body.ok) return body.response;
			const totalBytes = body.value.files.reduce(
				(sum, file) => sum + file.bytes,
				0,
			);
			if (totalBytes > artifactLimits.maxWorkspaceTotalBytes) {
				return syncErrors.fail(
					c,
					workspace.id,
					"scan_limit",
					413,
					"invalid_request",
					"Workspace total size exceeds limit.",
				);
			}
			try {
				const outcome = await rooms.withRoom(workspace.deliveryId, (room) =>
					room.transaction(async () => {
						if (fence.runId !== null) {
							await assertMachineRunActive(
								machine,
								workspace,
								fence.runId,
								fence.runEpoch,
							);
						}
						const committed = await store.commitWorkspaceManifest({
							id: workspace.id,
							expectedRevision: body.value.expectedRevision,
							files: body.value.files,
							syncedAt: new Date().toISOString(),
						});
						if (!committed.ok) return committed;
						const updated = committed.workspace;
						await room.append([
							workspaceUpdatedEvent(updated, {
								lastSyncedAt: updated.lastSyncedAt,
								lastSyncError: null,
							}),
						]);
						return committed;
					}),
				);
				if (outcome === undefined) return notFound(c);
				if (!outcome.ok) {
					if (outcome.kind === "not-found") return notFound(c);
					return syncErrors.fail(
						c,
						workspace.id,
						"manifest_conflict",
						409,
						"invalid_request",
						`Workspace manifest conflict: expected revision ${body.value.expectedRevision}, current revision is ${outcome.currentRevision ?? 0}.`,
					);
				}
				const updated = outcome.workspace;
				return c.json({
					workspaceId: updated.id,
					revision: updated.remoteRevision,
					files: [...updated.manifest],
					updatedAt: updated.updatedAt,
				} satisfies WorkspaceManifest);
			} catch (error) {
				return syncErrors.handleConflict(c, error, workspace.id);
			}
		}),
	);

	mount(
		app,
		machineApi.downloadWorkspaceBlob,
		ownedWorkspace(async (c, _machine, workspace) => {
			const sha256 = Sha256.safeParse(c.req.param("sha256"));
			if (!sha256.success) return notFound(c);
			return downloadObject(
				c,
				objectStore.workspaceBlobKey(workspace.id, sha256.data),
				{ "content-type": "application/octet-stream" },
			);
		}),
	);

	mount(
		app,
		machineApi.uploadWorkspaceBlob,
		ownedWorkspace(async (c, _machine, workspace) => {
			const sha256 = Sha256.safeParse(c.req.param("sha256"));
			if (!sha256.success) return notFound(c);
			const bytes = new Uint8Array(await c.req.arrayBuffer());
			if (bytes.byteLength > artifactLimits.maxBytes) {
				return fail(
					c,
					413,
					"invalid_request",
					"Workspace blob exceeds the 100 MB size limit.",
				);
			}
			const actual = createHash("sha256").update(bytes).digest("hex");
			if (actual !== sha256.data) {
				return fail(
					c,
					400,
					"invalid_request",
					"Uploaded blob SHA-256 does not match the path parameter.",
				);
			}
			await objectStore.putObject(
				objectStore.workspaceBlobKey(workspace.id, sha256.data),
				bytes,
				"application/octet-stream",
			);
			return c.json(
				{
					sha256: sha256.data,
					bytes: bytes.byteLength,
				} satisfies UploadedWorkspaceBlob,
				200,
			);
		}),
	);

	mount(
		app,
		machineApi.workspaceArtifacts,
		ownedWorkspace(async (c, _machine, workspace) => {
			const idsParam = c.req.query("ids");
			if (idsParam !== undefined) {
				const rawIds =
					idsParam === ""
						? []
						: idsParam
								.split(",")
								.map((item) => item.trim())
								.filter((item) => item !== "");
				if (rawIds.length > 100) {
					return fail(
						c,
						400,
						"invalid_request",
						"At most 100 artifact ids may be requested.",
					);
				}
				const seen = new Set<ArtifactId>();
				const rows: FileRoomArtifactRowRecord[] = [];
				for (const rawId of rawIds) {
					const parsed = ArtifactId.safeParse(rawId);
					if (!parsed.success) {
						return fail(
							c,
							400,
							"invalid_request",
							"Invalid artifact id in ids query.",
						);
					}
					if (seen.has(parsed.data)) continue;
					seen.add(parsed.data);
					const row = await store.roomArtifact(
						workspace.deliveryId,
						parsed.data,
					);
					if (row !== undefined && isFileRoomArtifactRow(row)) rows.push(row);
				}
				return c.json({
					artifacts: await resolveJobArtifactsWithUrls(objectStore, rows),
				} satisfies JobArtifactList);
			}
			const rows = await store.latestRoomArtifacts(workspace.deliveryId);
			return c.json({
				artifacts: await resolveJobArtifactsWithUrls(objectStore, rows),
			} satisfies JobArtifactList);
		}),
	);

	mount(
		app,
		machineApi.downloadWorkspaceArtifact,
		ownedWorkspace((c, _machine, workspace) =>
			downloadArtifact(c, workspace.deliveryId),
		),
	);

	mount(
		app,
		machineApi.publishWorkspaceArtifact,
		ownedWorkspace(async (c, machine, workspace) => {
			const fence = parseRunFenceHeaders(c);
			if (!fence.ok) return fence.response;
			const { runId, runEpoch } = fence;
			const rawIdempotency = c.req.header(machineIdempotencyKeyHeader);
			let idempotencyKey: string | undefined;
			if (rawIdempotency !== undefined && rawIdempotency.trim() !== "") {
				const trimmedKey = rawIdempotency.trim();
				if (trimmedKey.length > 200) {
					return fail(
						c,
						400,
						"invalid_request",
						"Idempotency key header exceeds 200 characters.",
					);
				}
				idempotencyKey = trimmedKey;
			}
			const name = ArtifactName.parse(
				artifactNameFromHeader(c.req.header(artifactNameHeader)),
			);
			const mediaType = mediaTypeFromHeader(c.req.header("content-type"));
			const summary = summaryFromHeader(c.req.header(artifactSummaryHeader));
			const bytes = new Uint8Array(await c.req.arrayBuffer());
			if (bytes.byteLength > artifactLimits.maxBytes) {
				return fail(
					c,
					413,
					"invalid_request",
					"Artifact exceeds the 100 MB size limit.",
				);
			}
			const assertActive =
				runId === null
					? undefined
					: () => assertMachineRunActive(machine, workspace, runId, runEpoch);
			try {
				const artifact = await publishRoomArtifact({
					store,
					objectStore,
					append: (events) =>
						rooms.withRoom(workspace.deliveryId, (room) => room.append(events)),
					inTransaction: (work) =>
						rooms.withRoom(workspace.deliveryId, (room) =>
							room.transaction(() => work((events) => room.append(events))),
						),
					assertActive,
					idempotencyKey,
					deliveryId: workspace.deliveryId,
					name,
					mediaType,
					bytes,
					createdBy: workspace.memberId,
					runId,
					workspaceId: workspace.id,
					summary,
					nowIso: new Date().toISOString(),
				});
				return c.json({ artifact } satisfies PublishedWorkspaceArtifact, 201);
			} catch (error) {
				return syncErrors.handleConflict(c, error, workspace.id);
			}
		}),
	);

	mountDirectTransferRoutes(app, {
		store,
		rooms,
		objectStore,
		seated,
		ownedWorkspace,
		parseRunFenceHeaders,
		assertMachineRunActive,
		syncErrors,
	});

	mount(
		app,
		machineApi.completeWorkspaceSync,
		authenticatedMachine(async (c, machine) => {
			const syncId = WorkspaceSyncId.safeParse(c.req.param("syncId"));
			if (!syncId.success) return notFound(c);
			const body = await parseBody(c, CompleteWorkspaceSyncRequest);
			if (!body.ok) return body.response;
			const nowIso = new Date().toISOString();
			const completed = await store.completeWorkspaceSync({
				syncId: syncId.data,
				machineId: machine.id,
				ok: body.value.ok,
				error: body.value.ok ? undefined : body.value.error,
				updatedAt: nowIso,
			});
			if (completed === undefined) return notFound(c);
			const workspace = await store.workspace(completed.workspaceId);
			if (workspace !== undefined) {
				const event = body.value.ok
					? workspaceUpdatedEvent(workspace, {
							remoteRevision:
								body.value.remoteRevision ?? workspace.remoteRevision,
							lastSyncedAt: nowIso,
							lastSyncError: null,
						})
					: workspaceUpdatedEvent(workspace, {
							lastSyncError: formatSyncError(body.value.error),
						});
				await rooms.withRoom(workspace.deliveryId, (room) =>
					room.append([event]),
				);
			}
			return c.body(null, 204);
		}),
	);
};
