import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { DeliveryId } from "../../packages/contract/src/ids.ts";
import type { Sha256 } from "../../packages/contract/src/workspaces.ts";
import type { Logger } from "../runtime/log.ts";
import { isLoopbackHostname, isTailnetIp } from "../runtime/loopback.ts";
import type {
	PeerIdentityResolver,
	TailscaleNodeIdentity,
} from "../runtime/tailscale/index.ts";
import type { DiscoveredPeerCandidate } from "./discovery.ts";
import type { NodeAdvertisement } from "./identity.ts";
import type { MeshOp } from "./ops.ts";
import {
	type MeshStreamFrame,
	meshApiPrefix,
	meshBlobNameHeader,
	meshBlobShaHeader,
	meshInfoResponseSchema,
	meshNodeHeader,
	meshStreamFrameSchema,
	meshSyncRequestSchema,
	meshSyncResponseSchema,
} from "./protocol.ts";
import type { MeshStore, StoredMeshPeer } from "./store.ts";

export interface PeerRemoteInfo {
	readonly remoteAddress: string | undefined;
	readonly remotePort: number | undefined;
}

export const meshRequestPeerInfo = new WeakMap<Request, PeerRemoteInfo>();

export interface MeshSyncCallbacks {
	readonly onOpsChanged: (
		affectedDeliveries: readonly DeliveryId[],
		insertedOps: readonly MeshOp[],
	) => void;
	readonly onPeersChanged: () => void;
}

export interface MeshSyncEngine {
	readonly peerApp: Hono;
	broadcastLocalOp(op: MeshOp): void;
	broadcastLocalAdvertisement(): void;
	updateCandidates(candidates: readonly DiscoveredPeerCandidate[]): void;
	syncWithUrl(peerUrl: string): Promise<StoredMeshPeer | undefined>;
	syncAllPeers(): Promise<void>;
	ensureBlob(sha256: Sha256, preferredPeerUrl?: string): Promise<boolean>;
	stop(): Promise<void>;
}

interface CandidateTracker {
	urls: readonly string[];
	activeUrl: string | undefined;
	nodeId: string | undefined;
	failures: number;
	nextAttemptAt: number;
	streamAbort: AbortController | undefined;
	streamRunning: boolean;
}

const sha256Pattern = /^[0-9a-f]{64}$/;
const syncBatchLimit = 250;
const maxSyncRounds = 20;
const peerProbeTimeoutMs = 5_000;
const blobFetchTimeoutMs = 30_000;

function formatSseFrame(frame: MeshStreamFrame): string {
	return `data: ${JSON.stringify(frame)}\n\n`;
}

function peerBackoffMs(failures: number): number {
	return Math.min(1_000 * 2 ** Math.min(failures, 6), 60_000);
}

function isAllowedNetworkPeer(remoteAddress: string | undefined): boolean {
	if (remoteAddress === undefined || remoteAddress.trim() === "") {
		return false;
	}
	return isLoopbackHostname(remoteAddress) || isTailnetIp(remoteAddress);
}

export function createMeshSyncEngine(options: {
	readonly store: MeshStore;
	readonly getLocalAdvertisement: () => NodeAdvertisement;
	readonly peerIdentityResolver?: PeerIdentityResolver;
	readonly requireTailnetPeer?: boolean;
	readonly log: Logger;
	readonly callbacks: MeshSyncCallbacks;
	readonly fetchImpl?: typeof fetch;
	readonly antiEntropyIntervalMs?: number;
}): MeshSyncEngine {
	const {
		store,
		getLocalAdvertisement,
		peerIdentityResolver,
		requireTailnetPeer = false,
		log,
		callbacks,
	} = options;
	const fetchFn = options.fetchImpl ?? fetch;
	const antiEntropyIntervalMs = options.antiEntropyIntervalMs ?? 15_000;

	let stopped = false;
	const streamSubscribers = new Set<(frame: MeshStreamFrame) => void>();
	const streamClosers = new Set<() => void>();
	const trackers = new Map<string, CandidateTracker>();
	const activeSyncs = new Set<string>();
	const pendingBlobFetches = new Map<string, Promise<boolean>>();
	const inFlightTasks = new Set<Promise<unknown>>();
	const shutdownController = new AbortController();
	let fastPushTimer: ReturnType<typeof setTimeout> | undefined;

	function trackTask<T>(task: Promise<T>): Promise<T> {
		inFlightTasks.add(task);
		void task.finally(() => {
			inFlightTasks.delete(task);
		});
		return task;
	}

	function scheduleFastPush(): void {
		if (stopped || fastPushTimer !== undefined) {
			return;
		}
		fastPushTimer = setTimeout(() => {
			fastPushTimer = undefined;
			if (stopped) {
				return;
			}
			for (const peer of store.listPeers()) {
				if (
					peer.online &&
					peer.nodeId !== store.nodeId &&
					peer.meshUrl !== ""
				) {
					void syncWithUrl(peer.meshUrl);
				}
			}
		}, 25);
		fastPushTimer.unref();
	}

	async function verifyIncomingPeer(
		request: Request,
		claimedAd?: NodeAdvertisement,
	): Promise<
		| { readonly ok: true; readonly verified?: TailscaleNodeIdentity }
		| { readonly ok: false; readonly status: 403; readonly reason: string }
	> {
		const remote = meshRequestPeerInfo.get(request);
		if (requireTailnetPeer && !isAllowedNetworkPeer(remote?.remoteAddress)) {
			return {
				ok: false,
				status: 403,
				reason: "Only Tailscale or loopback peers may access the mesh.",
			};
		}

		let verified: TailscaleNodeIdentity | undefined;
		if (
			peerIdentityResolver?.trustable &&
			remote?.remoteAddress !== undefined &&
			isTailnetIp(remote.remoteAddress)
		) {
			verified = await peerIdentityResolver.resolve(
				remote.remoteAddress,
				remote.remotePort,
			);
			if (verified === undefined) {
				return {
					ok: false,
					status: 403,
					reason: "Unable to verify Tailscale peer identity via WhoIs.",
				};
			}
			if (
				claimedAd?.tailscaleStableId !== undefined &&
				claimedAd.tailscaleStableId !== null &&
				claimedAd.tailscaleStableId !== verified.stableId
			) {
				return {
					ok: false,
					status: 403,
					reason: "Advertised Tailscale node ID does not match WireGuard peer.",
				};
			}
		}

		if (claimedAd !== undefined) {
			const stored = store.getPeerByMachineId(claimedAd.machineId);
			if (stored?.revoked) {
				return {
					ok: false,
					status: 403,
					reason: "Peer machine is locally revoked.",
				};
			}
		}

		return { ok: true, ...(verified !== undefined ? { verified } : {}) };
	}

	function broadcastFrame(frame: MeshStreamFrame): void {
		for (const listener of streamSubscribers) {
			try {
				listener(frame);
			} catch (error) {
				log.warn("mesh.stream.subscriber_error", {
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	async function fetchBlobFromUrl(
		peerUrl: string,
		sha256: Sha256,
	): Promise<boolean> {
		if (stopped) {
			return false;
		}
		const controller = new AbortController();
		function onShutdown(): void {
			controller.abort();
		}
		shutdownController.signal.addEventListener("abort", onShutdown);
		const timer = setTimeout(() => controller.abort(), blobFetchTimeoutMs);
		try {
			const response = await fetchFn(
				`${peerUrl}${meshApiPrefix}/blobs/${sha256}`,
				{
					method: "GET",
					headers: { [meshNodeHeader]: store.nodeId },
					signal: controller.signal,
				},
			);
			if (stopped || !response.ok) {
				return false;
			}
			const bytes = new Uint8Array(await response.arrayBuffer());
			if (stopped) {
				return false;
			}
			const actual = createHash("sha256").update(bytes).digest("hex");
			if (actual !== sha256) {
				log.warn("mesh.blob.hash_mismatch", {
					peerUrl,
					expected: sha256,
					actual,
				});
				return false;
			}
			const mediaType =
				response.headers.get("content-type")?.trim() ||
				"application/octet-stream";
			const rawName = response.headers.get(meshBlobNameHeader);
			let filename: string | undefined;
			if (rawName !== null && rawName !== "") {
				try {
					filename = decodeURIComponent(rawName);
				} catch (decodeError) {
					void decodeError;
					filename = rawName;
				}
			}
			if (stopped) {
				return false;
			}
			store.putBlob(bytes, mediaType, filename);
			return true;
		} catch (error) {
			if (!stopped) {
				log.warn("mesh.blob.fetch_failed", {
					peerUrl,
					sha256,
					message: error instanceof Error ? error.message : String(error),
				});
			}
			return false;
		} finally {
			clearTimeout(timer);
			shutdownController.signal.removeEventListener("abort", onShutdown);
		}
	}

	function ensureBlob(
		sha256: Sha256,
		preferredPeerUrl?: string,
	): Promise<boolean> {
		if (stopped) {
			return Promise.resolve(false);
		}
		if (store.hasBlob(sha256)) {
			return Promise.resolve(true);
		}
		const existing = pendingBlobFetches.get(sha256);
		if (existing !== undefined) {
			return existing;
		}
		const task = trackTask(
			(async () => {
				const candidateUrls: string[] = [];
				if (preferredPeerUrl !== undefined && preferredPeerUrl !== "") {
					candidateUrls.push(preferredPeerUrl);
				}
				if (stopped) {
					return false;
				}
				for (const peer of store.listPeers()) {
					if (
						peer.online &&
						peer.nodeId !== store.nodeId &&
						peer.meshUrl !== "" &&
						!candidateUrls.includes(peer.meshUrl)
					) {
						candidateUrls.push(peer.meshUrl);
					}
				}
				for (const url of candidateUrls) {
					if (stopped) {
						return false;
					}
					if (await fetchBlobFromUrl(url, sha256)) {
						return true;
					}
				}
				return false;
			})().finally(() => {
				pendingBlobFetches.delete(sha256);
			}),
		);
		pendingBlobFetches.set(sha256, task);
		return task;
	}

	function scheduleBlobFetches(
		shas: readonly Sha256[],
		preferredPeerUrl?: string,
	): void {
		for (const sha of shas) {
			void ensureBlob(sha, preferredPeerUrl);
		}
	}

	function applyIngestedOps(
		ops: readonly MeshOp[],
		sourcePeerUrl?: string,
	): number {
		if (stopped || ops.length === 0) {
			return 0;
		}
		const result = store.ingestRemoteOps(ops);
		if (result.missingBlobShas.length > 0) {
			scheduleBlobFetches(result.missingBlobShas, sourcePeerUrl);
		}
		if (result.inserted.length > 0) {
			callbacks.onOpsChanged(result.affectedDeliveries, result.inserted);
		}
		return result.inserted.length;
	}

	const peerApp = new Hono();

	peerApp.get(`${meshApiPrefix}/info`, async (c) => {
		const check = await verifyIncomingPeer(c.req.raw);
		if (!check.ok) {
			return c.json({ error: check.reason }, check.status);
		}
		return c.json({
			node: getLocalAdvertisement(),
			vectorClock: store.vectorClock(),
		});
	});

	peerApp.post(`${meshApiPrefix}/sync`, async (c) => {
		let parsedBody: unknown;
		try {
			parsedBody = await c.req.json();
		} catch (error) {
			void error;
			return c.json({ error: "Invalid JSON payload." }, 400);
		}
		const parsed = meshSyncRequestSchema.safeParse(parsedBody);
		if (!parsed.success) {
			return c.json({ error: "Malformed mesh sync request." }, 400);
		}
		const check = await verifyIncomingPeer(c.req.raw, parsed.data.from);
		if (!check.ok) {
			return c.json({ error: check.reason }, check.status);
		}

		const remoteAd: NodeAdvertisement =
			check.verified !== undefined
				? {
						...parsed.data.from,
						tailscaleStableId: check.verified.stableId,
						tailscaleNodeKey: check.verified.nodeKey,
						tailscaleUserLogin:
							check.verified.userLogin ?? parsed.data.from.tailscaleUserLogin,
					}
				: parsed.data.from;

		if (remoteAd.nodeId !== store.nodeId) {
			const existing = store.getPeerByNodeId(remoteAd.nodeId);
			if (existing === undefined || !existing.revoked) {
				store.upsertPeer(remoteAd, true);
				callbacks.onPeersChanged();
				if (remoteAd.meshUrl !== "") {
					const symmetricKey = `peer:${remoteAd.nodeId}`;
					const alreadyTracked = [...trackers.values()].some(
						(t) =>
							t.nodeId === remoteAd.nodeId || t.activeUrl === remoteAd.meshUrl,
					);
					if (!alreadyTracked && !trackers.has(symmetricKey)) {
						trackers.set(symmetricKey, {
							urls: [remoteAd.meshUrl],
							activeUrl: remoteAd.meshUrl,
							nodeId: remoteAd.nodeId,
							failures: 0,
							nextAttemptAt: Date.now() + antiEntropyIntervalMs,
							streamAbort: undefined,
							streamRunning: false,
						});
						subscribePeerStream(symmetricKey, remoteAd.meshUrl);
					}
				}
			}
		}

		applyIngestedOps(parsed.data.pushOps, remoteAd.meshUrl);
		const missing = store.opsMissingFor(
			parsed.data.vectorClock,
			syncBatchLimit,
		);
		return c.json({
			from: getLocalAdvertisement(),
			vectorClock: store.vectorClock(),
			missingOps: missing.ops,
			hasMore: missing.hasMore,
		});
	});

	peerApp.get(`${meshApiPrefix}/stream`, async (c) => {
		const check = await verifyIncomingPeer(c.req.raw);
		if (!check.ok) {
			return c.json({ error: check.reason }, check.status);
		}
		const encoder = new TextEncoder();
		let sendFrame: ((frame: MeshStreamFrame) => void) | undefined;
		let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
		let closeStream: (() => void) | undefined;

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				let streamClosed = false;
				closeStream = () => {
					if (streamClosed) {
						return;
					}
					streamClosed = true;
					if (heartbeatTimer !== undefined) {
						clearInterval(heartbeatTimer);
						heartbeatTimer = undefined;
					}
					if (sendFrame !== undefined) {
						streamSubscribers.delete(sendFrame);
					}
					if (closeStream !== undefined) {
						streamClosers.delete(closeStream);
					}
					try {
						controller.close();
					} catch (closeError) {
						void closeError;
					}
				};
				streamClosers.add(closeStream);
				sendFrame = (frame) => {
					if (streamClosed) {
						return;
					}
					try {
						controller.enqueue(encoder.encode(formatSseFrame(frame)));
					} catch (error) {
						void error;
						closeStream?.();
					}
				};
				streamSubscribers.add(sendFrame);
				sendFrame({ kind: "node", node: getLocalAdvertisement() });
				heartbeatTimer = setInterval(() => {
					sendFrame?.({ kind: "heartbeat", at: new Date().toISOString() });
				}, 20_000);
				heartbeatTimer.unref();
				c.req.raw.signal.addEventListener("abort", () => {
					closeStream?.();
				});
			},
			cancel() {
				closeStream?.();
			},
		});

		return new Response(stream, {
			headers: {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
				connection: "keep-alive",
			},
		});
	});

	peerApp.on(["HEAD", "GET"], `${meshApiPrefix}/blobs/:sha256`, async (c) => {
		const check = await verifyIncomingPeer(c.req.raw);
		if (!check.ok) {
			return c.json({ error: check.reason }, check.status);
		}
		const sha256 = c.req.param("sha256");
		if (!sha256Pattern.test(sha256)) {
			return c.json({ error: "Invalid blob hash." }, 400);
		}
		const blob = store.getBlob(sha256);
		if (blob === undefined) {
			return c.json({ error: "Blob not found." }, 404);
		}
		const headers = new Headers({
			"content-type": blob.meta.mediaType,
			"content-length": String(blob.meta.bytes),
			"cache-control": "public, max-age=31536000, immutable",
			[meshBlobShaHeader]: blob.meta.sha256,
		});
		if (blob.meta.filename !== null) {
			headers.set(meshBlobNameHeader, encodeURIComponent(blob.meta.filename));
		}
		if (c.req.method === "HEAD") {
			return new Response(null, { status: 200, headers });
		}
		return new Response(new Uint8Array(blob.bytes), { status: 200, headers });
	});

	async function probePeerInfo(peerUrl: string): Promise<
		| {
				readonly node: NodeAdvertisement;
				readonly clock: Record<string, number>;
		  }
		| undefined
	> {
		if (stopped) {
			return undefined;
		}
		const controller = new AbortController();
		function onShutdown(): void {
			controller.abort();
		}
		shutdownController.signal.addEventListener("abort", onShutdown);
		const timer = setTimeout(() => controller.abort(), peerProbeTimeoutMs);
		try {
			const response = await fetchFn(`${peerUrl}${meshApiPrefix}/info`, {
				method: "GET",
				headers: { [meshNodeHeader]: store.nodeId },
				signal: controller.signal,
			});
			if (stopped || !response.ok) {
				return undefined;
			}
			const parsed = meshInfoResponseSchema.safeParse(await response.json());
			if (stopped || !parsed.success) {
				return undefined;
			}
			if (parsed.data.node.nodeId === store.nodeId) {
				return undefined;
			}
			return { node: parsed.data.node, clock: parsed.data.vectorClock };
		} catch (error) {
			void error;
			return undefined;
		} finally {
			clearTimeout(timer);
			shutdownController.signal.removeEventListener("abort", onShutdown);
		}
	}

	function syncWithUrl(peerUrl: string): Promise<StoredMeshPeer | undefined> {
		if (stopped || activeSyncs.has(peerUrl)) {
			return Promise.resolve(undefined);
		}
		activeSyncs.add(peerUrl);
		return trackTask(
			(async () => {
				try {
					const info = await probePeerInfo(peerUrl);
					if (stopped || info === undefined) {
						return undefined;
					}
					const existing = store.getPeerByNodeId(info.node.nodeId);
					if (existing?.revoked) {
						return undefined;
					}

					let remoteClock = info.clock;
					let remoteAd: NodeAdvertisement = {
						...info.node,
						meshUrl: peerUrl,
					};
					let storedPeer = store.upsertPeer(remoteAd, true);
					callbacks.onPeersChanged();

					for (let round = 0; round < maxSyncRounds; round += 1) {
						if (stopped) {
							break;
						}
						const toPush = store.opsMissingFor(remoteClock, syncBatchLimit);
						const controller = new AbortController();
						function onShutdown(): void {
							controller.abort();
						}
						shutdownController.signal.addEventListener("abort", onShutdown);
						const timer = setTimeout(() => controller.abort(), 15_000);
						let response: Response;
						try {
							response = await fetchFn(`${peerUrl}${meshApiPrefix}/sync`, {
								method: "POST",
								headers: {
									"content-type": "application/json",
									[meshNodeHeader]: store.nodeId,
								},
								body: JSON.stringify({
									from: getLocalAdvertisement(),
									vectorClock: store.vectorClock(),
									pushOps: toPush.ops,
								}),
								signal: controller.signal,
							});
						} finally {
							clearTimeout(timer);
							shutdownController.signal.removeEventListener(
								"abort",
								onShutdown,
							);
						}
						if (stopped || !response.ok) {
							break;
						}
						const parsed = meshSyncResponseSchema.safeParse(
							await response.json(),
						);
						if (stopped || !parsed.success) {
							break;
						}
						remoteAd = { ...parsed.data.from, meshUrl: peerUrl };
						storedPeer = store.upsertPeer(remoteAd, true);
						remoteClock = parsed.data.vectorClock;
						applyIngestedOps(parsed.data.missingOps, peerUrl);
						if (!toPush.hasMore && !parsed.data.hasMore) {
							break;
						}
					}

					return storedPeer;
				} catch (error) {
					if (!stopped) {
						log.warn("mesh.sync.peer_failed", {
							peerUrl,
							message: error instanceof Error ? error.message : String(error),
						});
					}
					return undefined;
				} finally {
					activeSyncs.delete(peerUrl);
				}
			})(),
		);
	}

	function subscribePeerStream(key: string, peerUrl: string): void {
		const tracker = trackers.get(key);
		if (tracker === undefined || tracker.streamRunning || stopped) {
			return;
		}
		tracker.streamRunning = true;
		const abort = new AbortController();
		tracker.streamAbort = abort;

		void trackTask(
			(async () => {
				try {
					const response = await fetchFn(`${peerUrl}${meshApiPrefix}/stream`, {
						method: "GET",
						headers: {
							accept: "text/event-stream",
							[meshNodeHeader]: store.nodeId,
						},
						signal: abort.signal,
					});
					if (stopped || !response.ok || response.body === null) {
						return;
					}
					const reader = response.body.getReader();
					abort.signal.addEventListener("abort", () => {
						void reader.cancel().catch((cancelErr) => {
							void cancelErr;
						});
					});
					const decoder = new TextDecoder();
					let buffer = "";
					while (!stopped && !abort.signal.aborted) {
						const chunk = await reader.read();
						if (stopped || chunk.done) {
							break;
						}
						buffer += decoder.decode(chunk.value, { stream: true });
						let boundary = buffer.indexOf("\n\n");
						while (boundary !== -1) {
							const block = buffer.slice(0, boundary);
							buffer = buffer.slice(boundary + 2);
							for (const line of block.split("\n")) {
								if (!line.startsWith("data:")) {
									continue;
								}
								const raw = line.slice(5).trim();
								if (raw === "") {
									continue;
								}
								try {
									const parsed = meshStreamFrameSchema.safeParse(
										JSON.parse(raw),
									);
									if (stopped || !parsed.success) {
										continue;
									}
									const frame = parsed.data;
									if (frame.kind === "op") {
										applyIngestedOps([frame.op], peerUrl);
									} else if (
										frame.kind === "node" &&
										frame.node.nodeId !== store.nodeId
									) {
										const existing = store.getPeerByNodeId(frame.node.nodeId);
										if (existing === undefined || !existing.revoked) {
											store.upsertPeer(
												{ ...frame.node, meshUrl: peerUrl },
												true,
											);
											callbacks.onPeersChanged();
										}
									}
								} catch (parseError) {
									void parseError;
								}
							}
							boundary = buffer.indexOf("\n\n");
						}
					}
				} catch (error) {
					if (!stopped && !abort.signal.aborted) {
						log.warn("mesh.stream.disconnected", {
							peerUrl,
							message: error instanceof Error ? error.message : String(error),
						});
					}
				} finally {
					tracker.streamRunning = false;
					if (tracker.streamAbort === abort) {
						tracker.streamAbort = undefined;
					}
					if (!stopped && tracker.nodeId !== undefined) {
						store.setPeerOnline(tracker.nodeId, false);
						callbacks.onPeersChanged();
					}
				}
			})(),
		);
	}

	async function syncTracker(
		key: string,
		tracker: CandidateTracker,
		force: boolean,
	): Promise<void> {
		if (stopped) {
			return;
		}
		const nowMs = Date.now();
		if (!force && nowMs < tracker.nextAttemptAt) {
			return;
		}
		const candidatesToTry =
			tracker.activeUrl !== undefined
				? [
						tracker.activeUrl,
						...tracker.urls.filter((url) => url !== tracker.activeUrl),
					]
				: tracker.urls;

		for (const url of candidatesToTry) {
			const synced = await syncWithUrl(url);
			if (synced !== undefined) {
				tracker.activeUrl = url;
				tracker.nodeId = synced.nodeId;
				tracker.failures = 0;
				tracker.nextAttemptAt = Date.now() + antiEntropyIntervalMs;
				subscribePeerStream(key, url);
				return;
			}
		}

		tracker.failures += 1;
		tracker.nextAttemptAt = Date.now() + peerBackoffMs(tracker.failures);
		if (!stopped && tracker.nodeId !== undefined) {
			store.setPeerOnline(tracker.nodeId, false);
			callbacks.onPeersChanged();
		}
	}

	function updateCandidates(
		candidates: readonly DiscoveredPeerCandidate[],
	): void {
		const seenKeys = new Set<string>();
		for (const candidate of candidates) {
			seenKeys.add(candidate.key);
			let tracker = trackers.get(candidate.key);
			if (tracker === undefined) {
				tracker = {
					urls: candidate.urls,
					activeUrl: undefined,
					nodeId: undefined,
					failures: 0,
					nextAttemptAt: 0,
					streamAbort: undefined,
					streamRunning: false,
				};
				trackers.set(candidate.key, tracker);
			} else {
				tracker.urls = candidate.urls;
			}
			if (!candidate.online) {
				tracker.streamAbort?.abort();
				if (tracker.nodeId !== undefined) {
					store.setPeerOnline(tracker.nodeId, false);
					callbacks.onPeersChanged();
				}
				continue;
			}
			void syncTracker(candidate.key, tracker, false);
		}
		for (const [key, tracker] of trackers.entries()) {
			if (!seenKeys.has(key)) {
				tracker.streamAbort?.abort();
				if (tracker.nodeId !== undefined) {
					store.setPeerOnline(tracker.nodeId, false);
					callbacks.onPeersChanged();
				}
				trackers.delete(key);
			}
		}
	}

	async function syncAllPeers(): Promise<void> {
		const tasks: Array<Promise<void>> = [];
		for (const [key, tracker] of trackers.entries()) {
			tasks.push(syncTracker(key, tracker, true));
		}
		await Promise.all(tasks);
	}

	let antiEntropyTimer: ReturnType<typeof setInterval> | undefined;
	if (antiEntropyIntervalMs > 0) {
		antiEntropyTimer = setInterval(() => {
			for (const [key, tracker] of trackers.entries()) {
				void syncTracker(key, tracker, false);
			}
		}, antiEntropyIntervalMs);
		antiEntropyTimer.unref();
	}

	return {
		peerApp,
		broadcastLocalOp(op: MeshOp): void {
			broadcastFrame({ kind: "op", op });
			scheduleFastPush();
		},
		broadcastLocalAdvertisement(): void {
			broadcastFrame({ kind: "node", node: getLocalAdvertisement() });
		},
		updateCandidates,
		syncWithUrl,
		syncAllPeers,
		ensureBlob,
		async stop(): Promise<void> {
			stopped = true;
			shutdownController.abort();
			if (fastPushTimer !== undefined) {
				clearTimeout(fastPushTimer);
				fastPushTimer = undefined;
			}
			if (antiEntropyTimer !== undefined) {
				clearInterval(antiEntropyTimer);
				antiEntropyTimer = undefined;
			}
			for (const closeFn of [...streamClosers]) {
				closeFn();
			}
			for (const tracker of trackers.values()) {
				tracker.streamAbort?.abort();
			}
			trackers.clear();
			streamSubscribers.clear();
			streamClosers.clear();
			await Promise.allSettled([...inFlightTasks]);
		},
	};
}
