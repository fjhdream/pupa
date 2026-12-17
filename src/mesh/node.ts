import { mkdirSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
	type Http2Bindings,
	type HttpBindings,
	type ServerType,
	serve,
} from "@hono/node-server";
import type {
	DeliveryId,
	MachineId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import {
	checkingPrograms,
	programsFromReport,
} from "../../packages/contract/src/programs.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";
import type {
	Machine,
	MachinePrograms,
} from "../../packages/contract/src/web-api.ts";
import type { MachineMount } from "../../packages/contract/src/workspaces.ts";
import { probePrograms } from "../machine/probe.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import { isTailnetIpv4, isTailnetIpv6 } from "../runtime/loopback.ts";
import type { Runners } from "../runtime/runner.ts";
import {
	createKernelTailnetPeerResolver,
	createLocalApiClient,
	detectFunnelExposures,
	discoverLocalApiEndpoint,
	type LocalApiClient,
	type PeerIdentityResolver,
	TailscaleFunnelForbiddenError,
} from "../runtime/tailscale/index.ts";
import { extractSelfInfo, startMeshDiscovery } from "./discovery.ts";
import { createMeshExecutor, type LocalMountDir } from "./executor.ts";
import {
	type LocalNodeIdentity,
	loadOrCreateLocalNodeIdentity,
	meshProtocolVersion,
	type NodeAdvertisement,
	type TailscaleSelfInfo,
} from "./identity.ts";
import type { MeshOp, MeshOpPayload } from "./ops.ts";
import { defaultMeshPort } from "./protocol.ts";
import {
	machineViewFromPeer,
	openMeshStore,
	type StoredMeshPeer,
} from "./store.ts";
import { createMeshSyncEngine, meshRequestPeerInfo } from "./sync.ts";
import { createMeshWebApp } from "./web-api.ts";
import {
	createRoomBroadcaster,
	type MeshWebApiContext,
} from "./web-api-context.ts";

export interface StartMeshNodeOptions {
	readonly dataDir: string;
	readonly workspacesRoot: string;
	readonly webDir?: string;
	readonly runners: Runners;
	readonly probe?: (
		signal: AbortSignal,
	) => Promise<MachineProgramsReport["programs"]>;
	readonly mounts?: readonly LocalMountDir[];
	readonly machineName?: string;
	readonly userDisplayName?: string;
	readonly userEmail?: string;
	readonly meshHost?: string;
	readonly meshPort?: number;
	readonly uiPort?: number;
	readonly enableUi?: boolean;
	readonly seedPeers?: readonly string[];
	readonly localApi?: LocalApiClient | false;
	readonly discoveryPollMs?: number;
	readonly antiEntropyIntervalMs?: number;
	readonly requireTailnetPeer?: boolean;
	readonly log?: Logger;
}

export interface RunningMeshNode {
	readonly nodeId: string;
	readonly machineId: MachineId;
	readonly userId: UserId;
	readonly meshUrl: string;
	readonly uiUrl: string | undefined;
	readonly tailscaleOnline: boolean;
	identity(): LocalNodeIdentity;
	peers(): readonly StoredMeshPeer[];
	syncNow(): Promise<void>;
	connectPeer(url: string): Promise<StoredMeshPeer | undefined>;
	status(): Record<string, unknown>;
	close(): Promise<void>;
}

function formatHostForUrl(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

async function listenHono(options: {
	readonly fetch: (
		request: Request,
		env: HttpBindings | Http2Bindings,
	) => Response | Promise<Response>;
	readonly hostname: string;
	readonly port: number;
	readonly tls?: { readonly cert: string; readonly key: string };
}): Promise<{ readonly server: ServerType; readonly address: AddressInfo }> {
	const listening = Promise.withResolvers<AddressInfo>();
	const server =
		options.tls !== undefined
			? serve(
					{
						fetch: options.fetch,
						hostname: options.hostname,
						port: options.port,
						createServer: createHttpsServer,
						serverOptions: {
							cert: options.tls.cert,
							key: options.tls.key,
						},
					},
					listening.resolve,
				)
			: serve(
					{
						fetch: options.fetch,
						hostname: options.hostname,
						port: options.port,
					},
					listening.resolve,
				);
	server.once("error", listening.reject);
	try {
		const address = await listening.promise;
		server.off("error", listening.reject);
		return { server, address };
	} catch (error) {
		server.off("error", listening.reject);
		throw error;
	}
}

function closeHttpServer(server: ServerType): Promise<void> {
	return new Promise<void>((resolve) => {
		server.close(() => resolve());
		if ("closeAllConnections" in server) {
			server.closeAllConnections();
		}
	});
}

async function resolveTailscaleRuntime(
	provided: LocalApiClient | false | undefined,
	log: Logger,
): Promise<{
	readonly localApi?: LocalApiClient;
	readonly selfInfo?: TailscaleSelfInfo;
	readonly tailscaleOnline: boolean;
	readonly tls?: { readonly cert: string; readonly key: string };
	readonly bindHost?: string;
	readonly publicHost?: string;
}> {
	if (provided === false) {
		return { tailscaleOnline: false };
	}
	let localApi = provided;
	if (localApi === undefined) {
		const endpoint = discoverLocalApiEndpoint();
		if (endpoint === undefined) {
			return { tailscaleOnline: false };
		}
		localApi = createLocalApiClient(endpoint);
	}

	try {
		const status = await localApi.status({ peers: true });
		if (status.BackendState !== "Running") {
			return { localApi, tailscaleOnline: false };
		}

		// Tailscale Funnel is strictly forbidden — Mesh stays private to the Tailnet.
		try {
			const serveConfig = await localApi.getServeConfig();
			const funnels = detectFunnelExposures(serveConfig);
			if (funnels.length > 0) {
				throw new TailscaleFunnelForbiddenError(funnels);
			}
		} catch (error) {
			if (error instanceof TailscaleFunnelForbiddenError) {
				throw error;
			}
			// Ignore getServeConfig errors on restricted daemons where Serve is disabled.
			log.info("mesh.tailscale.serve_config_skipped", {
				message: error instanceof Error ? error.message : String(error),
			});
		}

		let selfInfo = extractSelfInfo(status);
		const ips = selfInfo?.tailscaleIps ?? [];
		const primaryIp =
			ips.find((ip) => isTailnetIpv4(ip)) ??
			ips.find((ip) => isTailnetIpv6(ip));

		// Resolve authenticated Tailscale user login via local WhoIs when possible
		// so all machines owned by the same Tailscale user unify to one UserId.
		if (primaryIp !== undefined && selfInfo !== undefined) {
			try {
				const who = await localApi.whois(primaryIp);
				if (who?.userLogin !== undefined && who.userLogin !== "") {
					selfInfo = {
						...selfInfo,
						userLogin: who.userLogin,
					};
				}
			} catch (whoisError) {
				void whoisError;
			}
		}

		let tls: { readonly cert: string; readonly key: string } | undefined;
		if (selfInfo?.dnsName !== undefined) {
			try {
				const pair = await localApi.getCertPair(selfInfo.dnsName);
				tls = { cert: pair.cert, key: pair.key };
			} catch (certError) {
				log.info("mesh.tailscale.cert_unavailable_using_wireguard_http", {
					dnsName: selfInfo.dnsName,
					message:
						certError instanceof Error ? certError.message : String(certError),
				});
			}
		}

		return {
			localApi,
			selfInfo,
			tailscaleOnline: primaryIp !== undefined,
			...(tls !== undefined ? { tls } : {}),
			...(primaryIp !== undefined ? { bindHost: primaryIp } : {}),
			...(tls !== undefined && selfInfo?.dnsName !== undefined
				? { publicHost: selfInfo.dnsName }
				: primaryIp !== undefined
					? { publicHost: primaryIp }
					: {}),
		};
	} catch (error) {
		if (error instanceof TailscaleFunnelForbiddenError) {
			throw error;
		}
		log.warn("mesh.tailscale.init_fallback_local", {
			message: error instanceof Error ? error.message : String(error),
		});
		return { localApi, tailscaleOnline: false };
	}
}

export async function startMeshNode(
	options: StartMeshNodeOptions,
): Promise<RunningMeshNode> {
	const log = options.log ?? createLogger();
	mkdirSync(options.dataDir, { recursive: true });
	mkdirSync(options.workspacesRoot, { recursive: true });

	const ts = await resolveTailscaleRuntime(options.localApi, log);
	const identityFile = join(options.dataDir, "node-identity.json");
	let localIdentity = loadOrCreateLocalNodeIdentity({
		identityFile,
		machineName: options.machineName,
		userDisplayName: options.userDisplayName,
		userEmail: options.userEmail,
		tailscaleSelf: ts.selfInfo,
	});

	const store = openMeshStore({
		dataDir: options.dataDir,
		nodeId: localIdentity.nodeId,
	});

	const mountList: readonly MachineMount[] = (options.mounts ?? []).map(
		(mount) => ({
			name: mount.name,
			label: mount.label,
		}),
	);
	let localPrograms: MachinePrograms = checkingPrograms();
	let meshUrl = "";

	function currentAdvertisement(): NodeAdvertisement {
		return {
			meshVersion: meshProtocolVersion,
			nodeId: localIdentity.nodeId,
			machineId: localIdentity.machineId,
			machineName: localIdentity.machineName,
			userId: localIdentity.userId,
			userEmail: localIdentity.userEmail,
			userDisplayName: localIdentity.userDisplayName,
			tailnetName: localIdentity.tailnetName,
			tailscaleStableId: localIdentity.tailscaleStableId,
			tailscaleNodeKey: localIdentity.tailscaleNodeKey,
			tailscaleUserLogin: localIdentity.tailscaleUserLogin,
			meshUrl,
			programs: localPrograms,
			mounts: [...mountList],
			createdAt: localIdentity.createdAt,
			observedAt: new Date().toISOString(),
		};
	}

	function localMachineView(): Machine {
		return {
			id: localIdentity.machineId,
			name: localIdentity.machineName,
			online: true,
			programs: localPrograms,
			mounts: [...mountList],
			...(localIdentity.tailscaleStableId !== null
				? {
						tailscaleBinding: {
							mode: "tofu" as const,
							stableId: localIdentity.tailscaleStableId,
							nodeKey: localIdentity.tailscaleNodeKey,
							boundAt: localIdentity.createdAt,
						},
					}
				: {}),
			createdAt: localIdentity.createdAt,
		};
	}

	const broadcaster = createRoomBroadcaster();
	const peerResolver: PeerIdentityResolver | undefined =
		ts.localApi !== undefined && ts.tailscaleOnline
			? createKernelTailnetPeerResolver(ts.localApi)
			: undefined;

	let executorRef: ReturnType<typeof createMeshExecutor> | undefined;

	const syncEngine = createMeshSyncEngine({
		store,
		getLocalAdvertisement: currentAdvertisement,
		peerIdentityResolver: peerResolver,
		requireTailnetPeer: options.requireTailnetPeer ?? ts.tailscaleOnline,
		log,
		antiEntropyIntervalMs: options.antiEntropyIntervalMs,
		callbacks: {
			onOpsChanged(affectedDeliveries) {
				for (const deliveryId of affectedDeliveries) {
					broadcaster.notify(deliveryId);
					executorRef?.reconcileDelivery(deliveryId);
				}
			},
			onPeersChanged() {
				// Peer status updates are read live on /api/machines and /agent-readiness.
			},
		},
	});

	function appendAndBroadcast(
		deliveryId: DeliveryId,
		payload: MeshOpPayload,
	): MeshOp {
		const op = store.appendLocalOp(deliveryId, payload);
		syncEngine.broadcastLocalOp(op);
		broadcaster.notify(deliveryId);
		executorRef?.reconcileDelivery(deliveryId);
		return op;
	}

	const executor = createMeshExecutor({
		store,
		localMachineId: localIdentity.machineId,
		localMachineName: localIdentity.machineName,
		workspacesRoot: options.workspacesRoot,
		mounts: options.mounts,
		runners: options.runners,
		log,
		ensureBlob: (sha256) => syncEngine.ensureBlob(sha256),
		appendAndBroadcast,
	});
	executorRef = executor;

	const peerBindHost = options.meshHost ?? ts.bindHost ?? "127.0.0.1";
	const requestedMeshPort = options.meshPort ?? defaultMeshPort;
	function peerFetch(
		request: Request,
		env: HttpBindings | Http2Bindings,
	): Response | Promise<Response> {
		const socket = env.incoming?.socket;
		meshRequestPeerInfo.set(request, {
			remoteAddress: socket?.remoteAddress,
			remotePort: socket?.remotePort,
		});
		return syncEngine.peerApp.fetch(request, env);
	}

	let peerListener: {
		readonly server: ServerType;
		readonly address: AddressInfo;
	};
	try {
		peerListener = await listenHono({
			fetch: peerFetch,
			hostname: peerBindHost,
			port: requestedMeshPort,
			...(ts.tls !== undefined && options.meshHost === undefined
				? { tls: ts.tls }
				: {}),
		});
	} catch (error) {
		const code =
			error instanceof Error && "code" in error
				? String((error as { code?: unknown }).code)
				: "";
		if (code === "EADDRINUSE" && options.meshPort === undefined) {
			peerListener = await listenHono({
				fetch: peerFetch,
				hostname: peerBindHost,
				port: 0,
				...(ts.tls !== undefined && options.meshHost === undefined
					? { tls: ts.tls }
					: {}),
			});
		} else {
			await syncEngine.stop();
			store.close();
			throw error;
		}
	}

	const usingTls = ts.tls !== undefined && options.meshHost === undefined;
	const announcedHost =
		options.meshHost ?? ts.publicHost ?? peerListener.address.address;
	meshUrl = `${usingTls ? "https" : "http"}://${formatHostForUrl(announcedHost)}:${peerListener.address.port}`;

	const probeController = new AbortController();
	async function runProbe(): Promise<void> {
		try {
			const report =
				options.probe !== undefined
					? await options.probe(probeController.signal)
					: await probePrograms(probeController.signal, undefined, {
							workspacesRoot: options.workspacesRoot,
						});
			if (probeController.signal.aborted) {
				return;
			}
			localPrograms = programsFromReport(report, contractVersion.machine);
			syncEngine.broadcastLocalAdvertisement();
		} catch (error) {
			if (!probeController.signal.aborted) {
				log.warn("mesh.probe.failed", {
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	function listAllMachines(): readonly Machine[] {
		const byId = new Map<MachineId, Machine>();
		const local = localMachineView();
		byId.set(local.id, local);
		for (const peer of store.listPeers()) {
			if (peer.nodeId === localIdentity.nodeId) {
				continue;
			}
			byId.set(peer.machineId, machineViewFromPeer(peer));
		}
		return [...byId.values()];
	}

	const discovery = startMeshDiscovery({
		localApi: ts.localApi,
		meshPort:
			options.meshPort !== undefined && options.meshPort > 0
				? options.meshPort
				: defaultMeshPort,
		seedPeers: options.seedPeers,
		pollIntervalMs: options.discoveryPollMs,
		log,
		onCandidates(candidates, selfInfo) {
			if (selfInfo !== undefined && ts.selfInfo === undefined) {
				localIdentity = loadOrCreateLocalNodeIdentity({
					identityFile,
					machineName: options.machineName,
					userDisplayName: options.userDisplayName,
					userEmail: options.userEmail,
					tailscaleSelf: selfInfo,
				});
			}
			syncEngine.updateCandidates(candidates);
		},
	});

	function getMeshStatus(): Record<string, unknown> {
		return {
			mode: "tailscale-mesh",
			nodeId: localIdentity.nodeId,
			machineId: localIdentity.machineId,
			machineName: localIdentity.machineName,
			userId: localIdentity.userId,
			userDisplayName: localIdentity.userDisplayName,
			tailnetName: localIdentity.tailnetName,
			tailscaleOnline: discovery.tailscaleOnline() || ts.tailscaleOnline,
			meshUrl,
			vectorClock: store.vectorClock(),
			activeRuns: executor.activeRunCount(),
			peers: store.listPeers().map((peer) => ({
				nodeId: peer.nodeId,
				machineId: peer.machineId,
				machineName: peer.machineName,
				userDisplayName: peer.userDisplayName,
				meshUrl: peer.meshUrl,
				online: peer.online,
				lastSeenAt: peer.lastSeenAt,
			})),
		};
	}

	const webApiContext: MeshWebApiContext = {
		store,
		getLocalIdentity: () => localIdentity,
		getLocalMachine: localMachineView,
		listAllMachines,
		getMachineById(id: MachineId): Machine | undefined {
			if (id === localIdentity.machineId) {
				return localMachineView();
			}
			const peer = store.getPeerByMachineId(id);
			return peer === undefined || peer.revoked
				? undefined
				: machineViewFromPeer(peer);
		},
		getPeerByMachineId: (id) => store.getPeerByMachineId(id),
		appendAndBroadcast,
		ensureBlob: (sha256) => syncEngine.ensureBlob(sha256),
		broadcaster,
		syncAllPeers: () => syncEngine.syncAllPeers(),
		connectPeerUrl: (url) => syncEngine.syncWithUrl(url),
		reprobeLocalPrograms: runProbe,
		getMeshStatus,
	};

	let uiListener:
		| { readonly server: ServerType; readonly address: AddressInfo }
		| undefined;
	let uiUrl: string | undefined;

	if (options.enableUi !== false) {
		const webApp = createMeshWebApp(webApiContext, {
			webRoot: options.webDir,
		});
		try {
			uiListener = await listenHono({
				fetch: (request, env) => webApp.fetch(request, env),
				hostname: "127.0.0.1",
				port: options.uiPort ?? 0,
			});
			uiUrl = `http://127.0.0.1:${uiListener.address.port}`;
		} catch (error) {
			discovery.stop();
			await syncEngine.stop();
			await executor.close();
			await closeHttpServer(peerListener.server);
			store.close();
			throw error;
		}
	}

	void runProbe();
	void discovery.discoverNow();
	executor.reconcileAll();

	log.info("mesh.node.started", {
		nodeId: localIdentity.nodeId,
		machineId: localIdentity.machineId,
		machineName: localIdentity.machineName,
		meshUrl,
		...(uiUrl !== undefined ? { uiUrl } : {}),
		tailscaleOnline: ts.tailscaleOnline,
	});

	let closingPromise: Promise<void> | undefined;

	return {
		nodeId: localIdentity.nodeId,
		machineId: localIdentity.machineId,
		userId: localIdentity.userId,
		meshUrl,
		uiUrl,
		tailscaleOnline: ts.tailscaleOnline,
		identity: () => localIdentity,
		peers: () => store.listPeers(),
		async syncNow(): Promise<void> {
			await discovery.discoverNow();
			await syncEngine.syncAllPeers();
		},
		connectPeer: (url) => syncEngine.syncWithUrl(url),
		status: getMeshStatus,
		close(): Promise<void> {
			if (closingPromise !== undefined) {
				return closingPromise;
			}
			closingPromise = (async () => {
				probeController.abort();
				discovery.stop();
				broadcaster.closeAll();
				await syncEngine.stop();
				await executor.close();
				if (uiListener !== undefined) {
					await closeHttpServer(uiListener.server);
				}
				await closeHttpServer(peerListener.server);
				store.close();
			})();
			return closingPromise;
		},
	};
}
