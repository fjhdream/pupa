import type { Logger } from "../log.ts";
import {
	isTailnetFqdn,
	isTailnetIp,
	isTailnetIpv4,
	isTailnetIpv6,
	isTailnetShortName,
	normalizeHostname,
} from "../loopback.ts";
import { extractHostFromAddress, type LocalApiClient } from "./localapi.ts";
import {
	type FunnelExposureMatch,
	type PeerIdentityResolver,
	type ServerExposure,
	TailscaleExposureError,
	TailscaleFunnelForbiddenError,
	type TailscaleNodeIdentity,
	type TailscaleServeConfig,
} from "./types.ts";

const normalizeHostPort = (hostPort: string): string => {
	const { host, port } = extractHostFromAddress(hostPort);
	const normHost = normalizeHostname(host);
	if (port === undefined) return normHost;
	return normHost.includes(":")
		? `[${normHost}]:${port}`
		: `${normHost}:${port}`;
};

const shortNameOfFqdn = (fqdn: string | undefined): string | undefined => {
	if (fqdn === undefined || fqdn === "") return undefined;
	const firstLabel = normalizeHostname(fqdn).split(".")[0];
	if (firstLabel === undefined || !isTailnetShortName(firstLabel)) {
		return undefined;
	}
	return firstLabel;
};

const dedupeHosts = (hosts: readonly (string | undefined)[]): string[] => {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of hosts) {
		if (raw === undefined) continue;
		const norm = normalizeHostname(raw);
		if (norm === "" || seen.has(norm)) continue;
		seen.add(norm);
		out.push(norm);
	}
	return out;
};

export const detectFunnelExposures = (
	config: TailscaleServeConfig | null | undefined,
	targetHostPort?: string,
): FunnelExposureMatch[] => {
	if (config === null || config === undefined) return [];
	const normalizedTarget =
		targetHostPort !== undefined
			? normalizeHostPort(targetHostPort)
			: undefined;
	const matches: FunnelExposureMatch[] = [];

	const collectMap = (
		scope: string,
		allowFunnel: Record<string, boolean> | undefined,
	) => {
		if (allowFunnel === undefined) return;
		for (const [hostPort, enabled] of Object.entries(allowFunnel)) {
			if (enabled !== true) continue;
			if (
				normalizedTarget !== undefined &&
				normalizeHostPort(hostPort) !== normalizedTarget
			) {
				continue;
			}
			matches.push({ scope, hostPort });
		}
	};

	collectMap("persistent", config.AllowFunnel);

	if (config.Foreground !== undefined) {
		for (const [sessionId, fgConfig] of Object.entries(config.Foreground)) {
			collectMap(`foreground:${sessionId}`, fgConfig?.AllowFunnel);
		}
	}

	return matches;
};

export const createUntrustedLoopbackPeerResolver = (
	channel: "loopback-direct" | "loopback-proxy",
): PeerIdentityResolver => ({
	channel,
	trustable: false,
	resolve: async () => undefined,
});

export type KernelTailnetPeerResolverOptions = {
	readonly cacheTtlMs?: number;
	readonly maxEntries?: number;
	readonly now?: () => number;
};

export const createKernelTailnetPeerResolver = (
	localApi: Pick<LocalApiClient, "whois">,
	options?: KernelTailnetPeerResolverOptions,
): PeerIdentityResolver => {
	const cacheTtlMs = options?.cacheTtlMs ?? 10_000;
	const maxEntries = Math.max(1, options?.maxEntries ?? 256);
	const now = options?.now ?? Date.now;
	const cache = new Map<
		string,
		{ readonly identity: TailscaleNodeIdentity; readonly expiresAt: number }
	>();

	return {
		channel: "kernel-tailnet",
		trustable: true,
		async resolve(remoteAddress, remotePort) {
			if (remoteAddress === undefined || remoteAddress.trim() === "") {
				return undefined;
			}
			const { host, port } = extractHostFromAddress(remoteAddress);
			if (!isTailnetIp(host)) {
				return undefined;
			}
			const normIp = normalizeHostname(host);
			const currentTime = now();
			const cached = cache.get(normIp);
			if (cached !== undefined) {
				if (cached.expiresAt > currentTime) {
					cache.delete(normIp);
					cache.set(normIp, cached);
					return cached.identity;
				}
				cache.delete(normIp);
			}

			const effectivePort =
				remotePort !== undefined &&
				Number.isInteger(remotePort) &&
				remotePort > 0
					? String(remotePort)
					: port;
			const queryAddr =
				effectivePort !== undefined
					? normIp.includes(":")
						? `[${normIp}]:${effectivePort}`
						: `${normIp}:${effectivePort}`
					: normIp;

			let identity: TailscaleNodeIdentity | undefined;
			try {
				identity = await localApi.whois(queryAddr);
			} catch {
				return undefined;
			}
			if (identity === undefined) return undefined;

			if (cacheTtlMs > 0) {
				if (cache.size >= maxEntries) {
					const oldestKey = cache.keys().next().value;
					if (oldestKey !== undefined) cache.delete(oldestKey);
				}
				cache.set(normIp, {
					identity,
					expiresAt: now() + cacheTtlMs,
				});
			}
			return identity;
		},
	};
};

export type CreateTailscaleForegroundServeOptions = {
	readonly localApi: LocalApiClient;
	readonly httpsPort?: number;
	readonly targetHost?: string;
	readonly allowFunnel?: boolean;
	readonly forbidAnyFunnel?: boolean;
	readonly log?: Logger;
	readonly onFatalHealthError?: (err: Error) => void;
};

export const createTailscaleForegroundServeExposure = async ({
	localApi,
	httpsPort = 443,
	targetHost,
	allowFunnel = false,
	forbidAnyFunnel = false,
	log,
	onFatalHealthError,
}: CreateTailscaleForegroundServeOptions): Promise<ServerExposure> => {
	const status = await localApi.status({ peers: false });
	if (status.BackendState !== "Running") {
		throw new TailscaleExposureError(
			"daemon_not_running",
			`Tailscale daemon is not running (BackendState=${status.BackendState}).`,
		);
	}

	const rawFqdn = targetHost ?? status.Self?.DNSName ?? "";
	const fqdn = normalizeHostname(rawFqdn);
	if (!isTailnetFqdn(fqdn)) {
		throw new TailscaleExposureError(
			"missing_dns_name",
			`Tailscale node does not have a valid MagicDNS FQDN (${rawFqdn || "empty"}). Enable MagicDNS and HTTPS certificates in your Tailnet.`,
		);
	}

	const hostPort = `${fqdn}:${httpsPort}`;
	const checkFunnel = (config: TailscaleServeConfig): void => {
		if (allowFunnel) return;
		const exposures = detectFunnelExposures(
			config,
			forbidAnyFunnel ? undefined : hostPort,
		);
		if (exposures.length > 0) {
			throw new TailscaleFunnelForbiddenError(exposures);
		}
	};

	const initialServeConfig = await localApi.getServeConfig();
	checkFunnel(initialServeConfig);

	const selfIps = (status.Self?.TailscaleIPs ?? []).filter((ip) =>
		isTailnetIp(ip),
	);
	const shortName = shortNameOfFqdn(fqdn);
	const allowedHosts = dedupeHosts([fqdn, ...selfIps, shortName]);
	const publicUrl = new URL(
		httpsPort === 443 ? `https://${fqdn}` : `https://${fqdn}:${httpsPort}`,
	);

	let activeSessionId: string | undefined;
	let activeLocalTarget: string | undefined;
	let busController: AbortController | undefined;
	let busClosedPromise: Promise<void> | undefined;
	let busClosed = false;
	let closing = false;
	let closePromise: Promise<void> | undefined;

	const exposure: ServerExposure = {
		kind: "tailscale-serve",
		bindHost: "127.0.0.1",
		publicUrl,
		allowedHosts,
		peerIdentityResolver: createUntrustedLoopbackPeerResolver("loopback-proxy"),

		async activate(localAddress) {
			if (closing) {
				throw new TailscaleExposureError(
					"serve_failed",
					"Cannot activate a closed Tailscale Foreground Serve exposure.",
				);
			}
			const proxyHost =
				localAddress.host === "0.0.0.0" || localAddress.host === "::"
					? "127.0.0.1"
					: normalizeHostname(localAddress.host);
			const formattedProxyHost = proxyHost.includes(":")
				? `[${proxyHost}]`
				: proxyHost;
			const proxyTarget = `http://${formattedProxyHost}:${localAddress.port}`;

			if (
				activeSessionId !== undefined &&
				!busClosed &&
				activeLocalTarget === proxyTarget
			) {
				return;
			}

			const controller = new AbortController();
			const handle = await localApi.watchIpnBus({
				mask: 2,
				signal: controller.signal,
				onEvent: () => {},
			});

			try {
				const currentConfig = await localApi.getServeConfig();
				checkFunnel(currentConfig);

				const nextConfig: TailscaleServeConfig = {
					...currentConfig,
					Foreground: {
						...(currentConfig.Foreground ?? {}),
						[handle.sessionId]: {
							TCP: {
								[String(httpsPort)]: { HTTPS: true },
							},
							Web: {
								[hostPort]: {
									Handlers: {
										"/": { Proxy: proxyTarget },
									},
								},
							},
						},
					},
				};

				await localApi.setServeConfig(nextConfig);
			} catch (err) {
				controller.abort();
				await handle.closed;
				throw err;
			}

			busController = controller;
			activeSessionId = handle.sessionId;
			activeLocalTarget = proxyTarget;
			busClosed = false;
			busClosedPromise = handle.closed.then(() => {
				busClosed = true;
				if (!closing) {
					const err = new TailscaleExposureError(
						"health_failed",
						"Tailscale watch-ipn-bus stream closed unexpectedly; Foreground Serve route was revoked.",
					);
					log?.error("tailscale.serve.bus_closed", {
						httpsPort,
						reason: err.code,
					});
					onFatalHealthError?.(err);
				}
			});

			log?.info("tailscale.serve.activated", {
				httpsPort,
				proxyPort: localAddress.port,
			});
		},

		async checkHealth() {
			if (closing) {
				return { ok: false, reason: "exposure_closed" };
			}
			if (activeSessionId !== undefined && busClosed) {
				return { ok: false, reason: "watch_ipn_bus_disconnected" };
			}
			let currentConfig: TailscaleServeConfig;
			try {
				currentConfig = await localApi.getServeConfig();
			} catch {
				return { ok: false, reason: "localapi_unreachable" };
			}
			if (!allowFunnel) {
				const exposures = detectFunnelExposures(
					currentConfig,
					forbidAnyFunnel ? undefined : hostPort,
				);
				if (exposures.length > 0) {
					const err = new TailscaleFunnelForbiddenError(exposures);
					log?.error("tailscale.serve.funnel_detected", {
						exposureCount: exposures.length,
					});
					onFatalHealthError?.(err);
					return { ok: false, reason: "funnel_forbidden" };
				}
			}
			if (
				activeSessionId !== undefined &&
				currentConfig.Foreground?.[activeSessionId] === undefined
			) {
				return { ok: false, reason: "serve_config_missing" };
			}
			return { ok: true };
		},

		close() {
			if (closePromise !== undefined) return closePromise;
			closing = true;
			const sessionToRemove = activeSessionId;
			const controller = busController;
			const closedPromise = busClosedPromise;
			activeSessionId = undefined;
			activeLocalTarget = undefined;
			busController = undefined;
			busClosedPromise = undefined;

			closePromise = (async () => {
				controller?.abort();
				if (sessionToRemove !== undefined) {
					try {
						const currentConfig = await localApi.getServeConfig();
						if (
							currentConfig.Foreground !== undefined &&
							Object.hasOwn(currentConfig.Foreground, sessionToRemove)
						) {
							const remainingForeground: Record<string, TailscaleServeConfig> =
								{};
							for (const [id, entry] of Object.entries(
								currentConfig.Foreground,
							)) {
								if (id !== sessionToRemove) {
									remainingForeground[id] = entry;
								}
							}
							const nextConfig: TailscaleServeConfig = { ...currentConfig };
							if (Object.keys(remainingForeground).length > 0) {
								nextConfig.Foreground = remainingForeground;
							} else {
								delete nextConfig.Foreground;
							}
							await localApi.setServeConfig(nextConfig);
						}
					} catch {}
				}
				await closedPromise;
			})();
			return closePromise;
		},
	};

	return exposure;
};

export type CreateTailscaleDirectExposureOptions = {
	readonly localApi: LocalApiClient;
	readonly port: number;
	readonly allowTailnetHttp?: boolean;
	readonly preferIpv6?: boolean;
};

export const createTailscaleDirectExposure = async ({
	localApi,
	port,
	allowTailnetHttp = false,
	preferIpv6 = false,
}: CreateTailscaleDirectExposureOptions): Promise<ServerExposure> => {
	const status = await localApi.status({ peers: false });
	if (status.BackendState !== "Running") {
		throw new TailscaleExposureError(
			"daemon_not_running",
			`Tailscale daemon is not running (BackendState=${status.BackendState}).`,
		);
	}

	const selfIps = (status.Self?.TailscaleIPs ?? [])
		.map((ip) => normalizeHostname(ip))
		.filter((ip) => isTailnetIp(ip));
	const ipv4 = selfIps.find((ip) => isTailnetIpv4(ip));
	const ipv6 = selfIps.find((ip) => isTailnetIpv6(ip));
	const bindHost = preferIpv6 ? (ipv6 ?? ipv4) : (ipv4 ?? ipv6);
	if (bindHost === undefined) {
		throw new TailscaleExposureError(
			"missing_tailnet_ip",
			"Tailscale node does not have a valid Tailnet IPv4 or IPv6 address.",
		);
	}

	const rawDnsName = status.Self?.DNSName ?? "";
	const fqdn =
		rawDnsName !== "" && isTailnetFqdn(rawDnsName)
			? normalizeHostname(rawDnsName)
			: undefined;

	let tls: { cert: string; key: string } | undefined;
	let publicUrl: URL;
	if (!allowTailnetHttp) {
		if (fqdn === undefined) {
			throw new TailscaleExposureError(
				"missing_dns_name",
				"Tailscale Direct HTTPS exposure requires a valid MagicDNS FQDN.",
			);
		}
		try {
			tls = await localApi.getCertPair(fqdn);
		} catch (cause) {
			throw new TailscaleExposureError(
				"cert_unavailable",
				`Failed to fetch Tailscale TLS certificate for ${fqdn}.`,
				{ cause },
			);
		}
		publicUrl = new URL(
			port === 443 ? `https://${fqdn}` : `https://${fqdn}:${port}`,
		);
	} else {
		const formattedBind = bindHost.includes(":") ? `[${bindHost}]` : bindHost;
		publicUrl = new URL(
			port === 80
				? `http://${formattedBind}`
				: `http://${formattedBind}:${port}`,
		);
	}

	const shortName = shortNameOfFqdn(fqdn);
	const allowedHosts = dedupeHosts([fqdn, ...selfIps, shortName]);

	return {
		kind: "tailscale-direct",
		bindHost,
		publicUrl,
		allowedHosts,
		peerIdentityResolver: createKernelTailnetPeerResolver(localApi),
		...(tls !== undefined ? { tls } : {}),

		async checkHealth() {
			try {
				const latest = await localApi.status({ peers: false });
				if (latest.BackendState !== "Running") {
					return {
						ok: false,
						reason: `backend_state_${latest.BackendState.toLowerCase()}`,
					};
				}
				return { ok: true };
			} catch {
				return { ok: false, reason: "localapi_unreachable" };
			}
		},

		async close() {},
	};
};
