import { isTailnetIp, isTailnetIpv4, normalizeHostname } from "../loopback.ts";
import type { LocalApiClient } from "./localapi.ts";
import type {
	LocalApiDerpMap,
	LocalApiDerpRegion,
	LocalApiPeerStatus,
	LocalApiPingResponse,
	LocalApiStatus,
	TailscalePathState,
} from "./types.ts";

export type TailscalePathProbeOptions = {
	readonly localApi: Pick<LocalApiClient, "status" | "derpMap" | "ping">;
	readonly targetHost: string;
	readonly statusCacheMs?: number;
	readonly derpMapCacheMs?: number;
	readonly pingCacheMs?: number;
	readonly pingTimeoutMs?: number;
	readonly initialBackoffMs?: number;
	readonly maxBackoffMs?: number;
	readonly now?: () => number;
	readonly onPathChange?: (
		next: TailscalePathState,
		previous: TailscalePathState | undefined,
	) => void;
};

export type TailscalePathProbe = {
	probe(options?: {
		allowActivePing?: boolean;
		force?: boolean;
		signal?: AbortSignal;
	}): Promise<TailscalePathState>;
	current(): TailscalePathState | undefined;
	reset(): void;
};

const matchesPeer = (peer: LocalApiPeerStatus, target: string): boolean => {
	if (target === "") return false;
	for (const ip of peer.TailscaleIPs ?? []) {
		if (normalizeHostname(ip) === target) return true;
	}
	if (peer.DNSName !== undefined && peer.DNSName.trim() !== "") {
		const normDns = normalizeHostname(peer.DNSName);
		if (normDns === target) return true;
		if (!target.includes(".") && normDns.split(".")[0] === target) return true;
	}
	if (
		!target.includes(".") &&
		peer.HostName !== undefined &&
		normalizeHostname(peer.HostName) === target
	) {
		return true;
	}
	return false;
};

const selectPeerIp = (
	peer: LocalApiPeerStatus,
	fallbackTarget: string,
): string | undefined => {
	const ips = (peer.TailscaleIPs ?? [])
		.map((ip) => normalizeHostname(ip))
		.filter((ip) => isTailnetIp(ip));
	const v4 = ips.find((ip) => isTailnetIpv4(ip));
	if (v4 !== undefined) return v4;
	if (ips[0] !== undefined) return ips[0];
	return isTailnetIp(fallbackTarget) ? fallbackTarget : undefined;
};

const findRegionByRelayCode = (
	derpMap: LocalApiDerpMap | undefined,
	relay: string,
): LocalApiDerpRegion | undefined => {
	const regions = derpMap?.Regions;
	if (regions === undefined) return undefined;
	const needle = relay.trim().toLowerCase();
	if (needle === "") return undefined;
	const numericId = /^\d+$/.test(needle) ? Number(needle) : undefined;
	for (const region of Object.values(regions)) {
		if (region.RegionCode.trim().toLowerCase() === needle) return region;
		if (numericId !== undefined && region.RegionID === numericId) return region;
	}
	return undefined;
};

const findRegionById = (
	derpMap: LocalApiDerpMap | undefined,
	regionId: number,
): LocalApiDerpRegion | undefined => {
	const regions = derpMap?.Regions;
	if (regions === undefined) return undefined;
	const direct = regions[String(regionId)];
	if (direct !== undefined && direct.RegionID === regionId) return direct;
	for (const region of Object.values(regions)) {
		if (region.RegionID === regionId) return region;
	}
	return undefined;
};

const buildDerpState = (
	regionId: number | undefined,
	region: LocalApiDerpRegion | undefined,
	fallbackCode: string | undefined,
	probedVia: "status" | "ping",
	observedAt: string,
	latencyMs?: number,
): TailscalePathState => {
	const resolvedId = region?.RegionID ?? regionId;
	const isCustomDerp = resolvedId !== undefined && resolvedId >= 900;
	if (isCustomDerp) {
		const customName =
			region?.RegionName.trim() ||
			region?.RegionCode.trim() ||
			fallbackCode?.trim() ||
			`region-${resolvedId}`;
		return {
			kind: "derp",
			derpRegionId: resolvedId,
			customDerpName: customName,
			isCustomDerp: true,
			...(latencyMs !== undefined ? { latencyMs } : {}),
			probedVia,
			observedAt,
		};
	}
	const officialCode =
		region?.RegionCode.trim() ||
		(resolvedId !== undefined ? fallbackCode?.trim() : undefined) ||
		undefined;
	return {
		kind: "derp",
		...(resolvedId !== undefined && resolvedId > 0
			? { derpRegionId: resolvedId }
			: {}),
		...(officialCode !== undefined ? { derpRegionCode: officialCode } : {}),
		isCustomDerp: false,
		...(latencyMs !== undefined ? { latencyMs } : {}),
		probedVia,
		observedAt,
	};
};

const toLatencyMs = (seconds: number | undefined): number | undefined => {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
		return undefined;
	}
	return Math.round(seconds * 1000 * 100) / 100;
};

export const createTailscalePathProbe = ({
	localApi,
	targetHost,
	statusCacheMs = 10_000,
	derpMapCacheMs = 600_000,
	pingCacheMs = 30_000,
	pingTimeoutMs = 2_500,
	initialBackoffMs = 30_000,
	maxBackoffMs = 300_000,
	now = Date.now,
	onPathChange,
}: TailscalePathProbeOptions): TailscalePathProbe => {
	const normalizedTarget = normalizeHostname(targetHost);

	let cachedStatus: LocalApiStatus | undefined;
	let cachedStatusAt = Number.NEGATIVE_INFINITY;
	let cachedDerpMap: LocalApiDerpMap | undefined;
	let cachedDerpMapAt = Number.NEGATIVE_INFINITY;
	let lastPingState: TailscalePathState | undefined;
	let lastPingAt = Number.NEGATIVE_INFINITY;
	let consecutivePingFailures = 0;
	let nextPingAllowedAt = 0;
	let lastState: TailscalePathState | undefined;

	const resetBackoff = () => {
		consecutivePingFailures = 0;
		nextPingAllowedAt = 0;
	};

	const recordPingFailure = (timestampMs: number) => {
		consecutivePingFailures += 1;
		const delay = Math.min(
			initialBackoffMs * 2 ** (consecutivePingFailures - 1),
			maxBackoffMs,
		);
		nextPingAllowedAt = timestampMs + delay;
		lastPingState = undefined;
	};

	const getStatus = async (
		force: boolean,
		signal: AbortSignal | undefined,
	): Promise<LocalApiStatus | undefined> => {
		const ts = now();
		if (
			!force &&
			cachedStatus !== undefined &&
			ts - cachedStatusAt < statusCacheMs
		) {
			return cachedStatus;
		}
		try {
			const fresh = await localApi.status({ peers: true, signal });
			cachedStatus = fresh;
			cachedStatusAt = now();
			return fresh;
		} catch {
			return undefined;
		}
	};

	const getDerpMap = async (
		force: boolean,
		signal: AbortSignal | undefined,
	): Promise<LocalApiDerpMap | undefined> => {
		const ts = now();
		if (
			!force &&
			cachedDerpMap !== undefined &&
			ts - cachedDerpMapAt < derpMapCacheMs
		) {
			return cachedDerpMap;
		}
		try {
			const fresh = await localApi.derpMap(signal);
			cachedDerpMap = fresh;
			cachedDerpMapAt = now();
			return fresh;
		} catch {
			return cachedDerpMap;
		}
	};

	const runActivePing = async (
		peerIp: string,
		signal: AbortSignal | undefined,
	): Promise<LocalApiPingResponse | undefined> => {
		const timeoutController = new AbortController();
		const onExternalAbort = () => timeoutController.abort(signal?.reason);
		if (signal !== undefined) {
			if (signal.aborted) {
				timeoutController.abort(signal.reason);
			} else {
				signal.addEventListener("abort", onExternalAbort, { once: true });
			}
		}
		const timer = setTimeout(() => {
			timeoutController.abort(new Error("Tailscale disco ping timed out"));
		}, pingTimeoutMs);
		try {
			const res = await localApi.ping(
				peerIp,
				"disco",
				timeoutController.signal,
			);
			if (res.Err !== undefined && res.Err.trim() !== "") {
				return undefined;
			}
			return res;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onExternalAbort);
		}
	};

	const finalize = (next: TailscalePathState): TailscalePathState => {
		const previous = lastState;
		const changed =
			previous === undefined ||
			previous.kind !== next.kind ||
			previous.derpRegionId !== next.derpRegionId;
		lastState = next;
		if (changed) {
			onPathChange?.(next, previous);
		}
		return next;
	};

	return {
		async probe(options) {
			const allowActivePing = options?.allowActivePing ?? false;
			const force = options?.force ?? false;
			const signal = options?.signal;
			const observedAt = new Date(now()).toISOString();

			const status = await getStatus(force, signal);
			if (status === undefined) {
				return finalize({
					kind: "unknown",
					isCustomDerp: false,
					probedVia: "none",
					observedAt,
				});
			}

			if (
				status.Self !== undefined &&
				matchesPeer(status.Self, normalizedTarget)
			) {
				return finalize({
					kind: "idle",
					isCustomDerp: false,
					probedVia: "status",
					observedAt,
				});
			}

			const peer = Object.values(status.Peer ?? {}).find((candidate) =>
				matchesPeer(candidate, normalizedTarget),
			);
			if (peer === undefined) {
				return finalize({
					kind: "unknown",
					isCustomDerp: false,
					probedVia: "status",
					observedAt,
				});
			}

			if (peer.Online === false) {
				return finalize({
					kind: "offline",
					isCustomDerp: false,
					probedVia: "status",
					observedAt,
				});
			}

			if ((peer.CurAddr ?? "").trim() !== "") {
				resetBackoff();
				return finalize({
					kind: "direct",
					isCustomDerp: false,
					probedVia: "status",
					observedAt,
				});
			}

			if ((peer.PeerRelay ?? "").trim() !== "") {
				return finalize({
					kind: "peer-relay",
					isCustomDerp: false,
					probedVia: "status",
					observedAt,
				});
			}

			let passive: TailscalePathState;
			const relayCode = (peer.Relay ?? "").trim();
			if (peer.Active === true && relayCode !== "") {
				const derpMap = await getDerpMap(force, signal);
				const region = findRegionByRelayCode(derpMap, relayCode);
				passive = buildDerpState(
					region?.RegionID,
					region,
					relayCode,
					"status",
					observedAt,
				);
			} else if (peer.Active !== true) {
				passive = {
					kind: "idle",
					isCustomDerp: false,
					probedVia: "status",
					observedAt,
				};
			} else {
				passive = {
					kind: "unknown",
					isCustomDerp: false,
					probedVia: "status",
					observedAt,
				};
			}

			if (
				!allowActivePing ||
				(passive.kind !== "idle" && passive.kind !== "derp")
			) {
				return finalize(passive);
			}

			const tsBeforePing = now();
			if (
				!force &&
				lastPingState !== undefined &&
				tsBeforePing - lastPingAt < pingCacheMs
			) {
				return finalize(lastPingState);
			}
			if (tsBeforePing < nextPingAllowedAt) {
				return finalize(passive);
			}

			const peerIp = selectPeerIp(peer, normalizedTarget);
			if (peerIp === undefined) {
				return finalize(passive);
			}

			const pingRes = await runActivePing(peerIp, signal);
			const tsAfterPing = now();
			if (pingRes === undefined) {
				recordPingFailure(tsAfterPing);
				return finalize(passive);
			}

			resetBackoff();
			const pingObservedAt = new Date(tsAfterPing).toISOString();
			const latencyMs = toLatencyMs(pingRes.LatencySeconds);

			let pingState: TailscalePathState;
			if ((pingRes.Endpoint ?? "").trim() !== "") {
				pingState = {
					kind: "direct",
					isCustomDerp: false,
					...(latencyMs !== undefined ? { latencyMs } : {}),
					probedVia: "ping",
					observedAt: pingObservedAt,
				};
			} else if ((pingRes.PeerRelay ?? "").trim() !== "") {
				pingState = {
					kind: "peer-relay",
					isCustomDerp: false,
					...(latencyMs !== undefined ? { latencyMs } : {}),
					probedVia: "ping",
					observedAt: pingObservedAt,
				};
			} else if (
				pingRes.DERPRegionID !== undefined &&
				pingRes.DERPRegionID > 0
			) {
				const derpMap = await getDerpMap(false, signal);
				const region = findRegionById(derpMap, pingRes.DERPRegionID);
				pingState = buildDerpState(
					pingRes.DERPRegionID,
					region,
					pingRes.DERPRegionCode,
					"ping",
					pingObservedAt,
					latencyMs,
				);
			} else {
				pingState = {
					...passive,
					...(latencyMs !== undefined ? { latencyMs } : {}),
					probedVia: "ping",
					observedAt: pingObservedAt,
				};
			}

			lastPingState = pingState;
			lastPingAt = tsAfterPing;
			return finalize(pingState);
		},

		current() {
			return lastState;
		},

		reset() {
			cachedStatus = undefined;
			cachedStatusAt = Number.NEGATIVE_INFINITY;
			cachedDerpMap = undefined;
			cachedDerpMapAt = Number.NEGATIVE_INFINITY;
			lastPingState = undefined;
			lastPingAt = Number.NEGATIVE_INFINITY;
			resetBackoff();
			lastState = undefined;
		},
	};
};
