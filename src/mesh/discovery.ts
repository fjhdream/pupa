import type { Logger } from "../runtime/log.ts";
import {
	isTailnetFqdn,
	isTailnetIpv4,
	isTailnetIpv6,
	normalizeHostname,
} from "../runtime/loopback.ts";
import type {
	LocalApiClient,
	LocalApiPeerStatus,
	LocalApiStatus,
	WatchIpnBusHandle,
} from "../runtime/tailscale/index.ts";
import type { TailscaleSelfInfo } from "./identity.ts";
import { defaultMeshPort } from "./protocol.ts";

export interface DiscoveredPeerCandidate {
	readonly key: string;
	readonly urls: readonly string[];
	readonly online: boolean;
	readonly tailscaleStableId?: string;
	readonly tailscaleHostName?: string;
	readonly isSeed: boolean;
}

export interface TailscaleDiscoveryOptions {
	readonly localApi?: LocalApiClient;
	readonly meshPort?: number;
	readonly seedPeers?: readonly string[];
	readonly pollIntervalMs?: number;
	readonly log: Logger;
	readonly onCandidates: (
		candidates: readonly DiscoveredPeerCandidate[],
		selfInfo?: TailscaleSelfInfo,
	) => void;
}

export interface MeshDiscoveryHandle {
	discoverNow(): Promise<readonly DiscoveredPeerCandidate[]>;
	lastSelfInfo(): TailscaleSelfInfo | undefined;
	tailscaleOnline(): boolean;
	stop(): void;
}

function stripTrailingDot(value: string): string {
	return value.endsWith(".") ? value.slice(0, -1) : value;
}

function formatHostForUrl(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function extractSelfInfo(
	status: LocalApiStatus,
): TailscaleSelfInfo | undefined {
	const self = status.Self;
	if (self === undefined || self === null) {
		return undefined;
	}
	const dnsName =
		self.DNSName !== undefined && self.DNSName.trim() !== ""
			? stripTrailingDot(self.DNSName.trim())
			: undefined;
	const tailnetName =
		status.CurrentTailnet?.Name?.trim() ||
		status.CurrentTailnet?.MagicDNSSuffix?.trim() ||
		status.MagicDNSSuffix?.trim() ||
		undefined;
	const ips = (self.TailscaleIPs ?? []).filter(
		(ip) => isTailnetIpv4(ip) || isTailnetIpv6(ip),
	);
	return {
		...(self.ID !== undefined && self.ID !== "" ? { stableId: self.ID } : {}),
		...(self.PublicKey !== undefined && self.PublicKey !== ""
			? { nodeKey: self.PublicKey }
			: {}),
		...(self.HostName !== undefined && self.HostName !== ""
			? { hostName: self.HostName }
			: {}),
		...(dnsName !== undefined ? { dnsName } : {}),
		...(tailnetName !== undefined ? { tailnetName } : {}),
		tailscaleIps: ips,
	};
}

export function candidateUrlsForTailscalePeer(
	peer: LocalApiPeerStatus,
	meshPort: number,
): readonly string[] {
	const urls: string[] = [];
	const seen = new Set<string>();
	function push(url: string): void {
		if (!seen.has(url)) {
			seen.add(url);
			urls.push(url);
		}
	}

	const rawDns = peer.DNSName?.trim();
	if (rawDns !== undefined && rawDns !== "") {
		const dns = normalizeHostname(stripTrailingDot(rawDns));
		if (isTailnetFqdn(dns)) {
			push(`https://${dns}:${meshPort}`);
		}
	}

	const ips = peer.TailscaleIPs ?? [];
	const ipv4 = ips.find((ip) => isTailnetIpv4(ip));
	const ipv6 = ips.find((ip) => isTailnetIpv6(ip));
	if (ipv4 !== undefined) {
		push(`http://${ipv4}:${meshPort}`);
	}
	if (ipv6 !== undefined) {
		push(`http://${formatHostForUrl(ipv6)}:${meshPort}`);
	}
	return urls;
}

function normalizeSeedUrl(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (trimmed === "") {
		return undefined;
	}
	const parsed = URL.parse(trimmed);
	if (
		parsed === null ||
		(parsed.protocol !== "http:" && parsed.protocol !== "https:")
	) {
		return undefined;
	}
	return parsed.origin;
}

export function startMeshDiscovery(
	options: TailscaleDiscoveryOptions,
): MeshDiscoveryHandle {
	const meshPort = options.meshPort ?? defaultMeshPort;
	const pollIntervalMs = options.pollIntervalMs ?? 15_000;
	const seedUrls = (options.seedPeers ?? [])
		.map(normalizeSeedUrl)
		.filter((url): url is string => url !== undefined);

	let stopped = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let ipnController: AbortController | undefined;
	let ipnHandle: WatchIpnBusHandle | undefined;
	let currentSelfInfo: TailscaleSelfInfo | undefined;
	let isTailscaleRunning = false;

	async function discoverNow(): Promise<readonly DiscoveredPeerCandidate[]> {
		if (stopped) {
			return [];
		}
		const candidates: DiscoveredPeerCandidate[] = [];
		const seenKeys = new Set<string>();

		for (const url of seedUrls) {
			const key = `seed:${url}`;
			seenKeys.add(key);
			candidates.push({
				key,
				urls: [url],
				online: true,
				isSeed: true,
			});
		}

		if (options.localApi !== undefined) {
			try {
				const status = await options.localApi.status({ peers: true });
				isTailscaleRunning = status.BackendState === "Running";
				currentSelfInfo = extractSelfInfo(status);
				const selfId = status.Self?.ID;
				const selfKey = status.Self?.PublicKey;
				const peers = status.Peer ?? {};
				for (const [peerMapKey, peer] of Object.entries(peers)) {
					if (
						(selfId !== undefined && peer.ID === selfId) ||
						(selfKey !== undefined && peer.PublicKey === selfKey)
					) {
						continue;
					}
					const urls = candidateUrlsForTailscalePeer(peer, meshPort);
					if (urls.length === 0) {
						continue;
					}
					const key = `ts:${peer.ID ?? peer.PublicKey ?? peerMapKey}`;
					if (seenKeys.has(key)) {
						continue;
					}
					seenKeys.add(key);
					candidates.push({
						key,
						urls,
						online: peer.Online !== false,
						...(peer.ID !== undefined ? { tailscaleStableId: peer.ID } : {}),
						...(peer.HostName !== undefined
							? { tailscaleHostName: peer.HostName }
							: {}),
						isSeed: false,
					});
				}
			} catch (error) {
				isTailscaleRunning = false;
				options.log.warn("mesh.discovery.tailscale_status_failed", {
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}

		options.onCandidates(candidates, currentSelfInfo);
		return candidates;
	}

	async function startIpnWatch(): Promise<void> {
		if (options.localApi === undefined || stopped) {
			return;
		}
		ipnController = new AbortController();
		try {
			ipnHandle = await options.localApi.watchIpnBus({
				mask: 0,
				signal: ipnController.signal,
				onEvent(event) {
					if (stopped) {
						return;
					}
					if (
						"NetMap" in event ||
						"State" in event ||
						"Prefs" in event ||
						"BrowseToURL" in event
					) {
						void discoverNow();
					}
				},
			});
			void ipnHandle.closed.catch((error) => {
				if (!stopped) {
					options.log.warn("mesh.discovery.ipn_bus_closed", {
						message: error instanceof Error ? error.message : String(error),
					});
				}
			});
		} catch (error) {
			if (!stopped) {
				options.log.warn("mesh.discovery.ipn_watch_failed", {
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	if (pollIntervalMs > 0) {
		timer = setInterval(() => {
			void discoverNow();
		}, pollIntervalMs);
		timer.unref();
	}
	void startIpnWatch();

	return {
		discoverNow,
		lastSelfInfo(): TailscaleSelfInfo | undefined {
			return currentSelfInfo;
		},
		tailscaleOnline(): boolean {
			return isTailscaleRunning;
		},
		stop(): void {
			stopped = true;
			if (timer !== undefined) {
				clearInterval(timer);
				timer = undefined;
			}
			ipnController?.abort();
		},
	};
}
