import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import {
	type Http2Bindings,
	type HttpBindings,
	type ServerType,
	serve,
} from "@hono/node-server";
import { createLogger, type Logger } from "../runtime/log.ts";
import { isLoopbackHostname } from "../runtime/loopback.ts";
import {
	createLocalApiClient,
	createTailscaleDirectExposure,
	createTailscaleForegroundServeExposure,
	discoverLocalApiEndpoint,
	type ServerExposure,
	TailscaleExposureError,
	TailscaleFunnelForbiddenError,
} from "../runtime/tailscale/index.ts";
import { type AppOptions, createApp } from "./app.ts";
import { requestPeerInfo } from "./machine-tailscale.ts";
import type { TailscaleOverlayConfig } from "./mode.ts";

export type Fetch = (
	request: Request,
	env: HttpBindings | Http2Bindings,
) => Response | Promise<Response>;

export type RunningServer = {
	url: string;
	publicUrl?: string;
	close(): Promise<void>;
};

const formatUrlHost = (host: string): string =>
	host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

const resolveTailscaleExposure = async (
	config: TailscaleOverlayConfig,
	port: number,
	log: Logger,
	onFatalHealthError: (error: Error) => void,
): Promise<ServerExposure> => {
	let localApi = config.localApi;
	if (localApi === undefined) {
		const endpoint = discoverLocalApiEndpoint();
		if (endpoint === undefined) {
			throw new TailscaleExposureError(
				"daemon_not_running",
				"Tailscale LocalAPI endpoint was not found. Ensure Tailscale is installed and running, or set TAILSCALE_SOCKET.",
			);
		}
		localApi = createLocalApiClient(endpoint);
	}
	if (config.mode === "serve") {
		return createTailscaleForegroundServeExposure({
			localApi,
			httpsPort: config.httpsPort,
			forbidAnyFunnel: config.forbidAnyFunnel,
			log,
			onFatalHealthError,
		});
	}
	return createTailscaleDirectExposure({
		localApi,
		port: config.port ?? port,
		allowTailnetHttp: config.allowTailnetHttp,
		preferIpv6: config.preferIpv6,
	});
};

export const startServer = async ({
	port,
	wrapFetch = (fetch) => fetch,
	exposureHealthCheckMs = 30_000,
	...options
}: AppOptions & {
	port: number;
	wrapFetch?: (fetch: Fetch) => Fetch;
	exposureHealthCheckMs?: number;
}): Promise<RunningServer> => {
	const log = options.log ?? createLogger();
	let exposure: ServerExposure | undefined =
		options.exposure ?? options.mode.exposure;
	let ownsExposure = false;
	let funnelBlocked = false;
	let isClosing = false;
	let boundAddress: { host: string; port: number } | undefined;
	let recoveringExposure: Promise<void> | undefined;
	let recoveryRetryTimer: ReturnType<typeof setTimeout> | undefined;

	const clearRecoveryRetry = () => {
		if (recoveryRetryTimer !== undefined) {
			clearTimeout(recoveryRetryTimer);
			recoveryRetryTimer = undefined;
		}
	};

	const handleFunnelViolation = (reason: string) => {
		funnelBlocked = true;
		clearRecoveryRetry();
		log.error("tailscale.exposure.funnel_violation", {
			kind: exposure?.kind ?? "unknown",
			reason,
		});
		void exposure?.close().catch(() => undefined);
	};

	const recoverExposure = (): Promise<void> => {
		if (
			isClosing ||
			funnelBlocked ||
			exposure?.activate === undefined ||
			boundAddress === undefined
		) {
			return Promise.resolve();
		}
		if (recoveringExposure !== undefined) return recoveringExposure;
		clearRecoveryRetry();
		const activeExposure = exposure;
		const target = boundAddress;
		const run = (async () => {
			try {
				await activeExposure.activate?.(target);
				if (!isClosing && !funnelBlocked) {
					log.info("tailscale.exposure.recovered", {
						kind: activeExposure.kind,
					});
				}
			} catch (error) {
				if (error instanceof TailscaleFunnelForbiddenError) {
					handleFunnelViolation("funnel_forbidden");
					return;
				}
				if (!isClosing && !funnelBlocked) {
					log.warn("tailscale.exposure.recovery_failed", {
						kind: activeExposure.kind,
						message: error instanceof Error ? error.message : String(error),
					});
					const retryMs =
						exposureHealthCheckMs > 0
							? Math.min(1_000, exposureHealthCheckMs)
							: 1_000;
					recoveryRetryTimer = setTimeout(() => {
						recoveryRetryTimer = undefined;
						void recoverExposure();
					}, retryMs);
					recoveryRetryTimer.unref();
				}
			} finally {
				recoveringExposure = undefined;
			}
		})();
		recoveringExposure = run;
		return run;
	};

	const onFatalHealthError = (error: Error) => {
		log.error("tailscale.exposure.fatal", {
			name: error.name,
			message: error.message,
		});
		if (error instanceof TailscaleFunnelForbiddenError) {
			handleFunnelViolation("funnel_forbidden");
			return;
		}
		void recoverExposure();
	};

	const listenPort =
		options.mode.tailscale?.mode === "direct" &&
		options.mode.tailscale.port !== undefined
			? options.mode.tailscale.port
			: port;

	if (exposure === undefined && options.mode.tailscale !== undefined) {
		exposure = await resolveTailscaleExposure(
			options.mode.tailscale,
			listenPort,
			log,
			onFatalHealthError,
		);
		ownsExposure = true;
	}

	let pupa: Awaited<ReturnType<typeof createApp>>;
	try {
		pupa = await createApp({
			...options,
			...(exposure === undefined ? {} : { exposure }),
			log,
		});
	} catch (error) {
		if (ownsExposure) {
			await exposure?.close().catch(() => undefined);
		}
		throw error;
	}

	const { host, publicUrl } = pupa.listen;
	const listening = Promise.withResolvers<AddressInfo>();
	let server: ServerType;
	let address: AddressInfo;
	const fetchHandler = wrapFetch((request, env) => {
		const socket = env.incoming?.socket;
		requestPeerInfo.set(request, {
			remoteAddress: socket?.remoteAddress,
			remotePort: socket?.remotePort,
		});
		return pupa.app.fetch(request, env);
	});
	try {
		server =
			exposure?.tls !== undefined
				? serve(
						{
							fetch: fetchHandler,
							hostname: host,
							port: listenPort,
							createServer: createHttpsServer,
							serverOptions: {
								cert: exposure.tls.cert,
								key: exposure.tls.key,
							},
						},
						listening.resolve,
					)
				: serve(
						{
							fetch: fetchHandler,
							hostname: host,
							port: listenPort,
						},
						listening.resolve,
					);
		server.once("error", listening.reject);
		address = await listening.promise;
	} catch (error) {
		await pupa.close();
		if (ownsExposure) {
			await exposure?.close().catch(() => undefined);
		}
		throw error;
	}
	server.off("error", listening.reject);

	const drainMs = options.mode.shutdownDrainMs ?? 5_000;
	const closeHttpServer = async (graceMs = drainMs) => {
		await new Promise<void>((resolve) => {
			let settled = false;
			let forceTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (forceTimer !== undefined) {
					clearTimeout(forceTimer);
					forceTimer = undefined;
				}
				resolve();
			};
			server.close(finish);
			if (
				"closeIdleConnections" in server &&
				typeof server.closeIdleConnections === "function"
			) {
				server.closeIdleConnections();
			}
			if (graceMs <= 0) {
				if ("closeAllConnections" in server) server.closeAllConnections();
				return;
			}
			forceTimer = setTimeout(() => {
				forceTimer = undefined;
				if ("closeAllConnections" in server) server.closeAllConnections();
			}, graceMs);
			forceTimer.unref();
		});
	};

	boundAddress = { host, port: address.port };
	if (exposure?.activate !== undefined) {
		try {
			await exposure.activate(boundAddress);
		} catch (error) {
			pupa.beginDrain();
			await closeHttpServer(0);
			await pupa.close();
			if (ownsExposure) {
				await exposure.close().catch(() => undefined);
			}
			throw error;
		}
	}

	let healthTimer: ReturnType<typeof setInterval> | undefined;
	const checkHealth = exposure?.checkHealth?.bind(exposure);
	const refreshTls = exposure?.refreshTls?.bind(exposure);
	if (
		exposure !== undefined &&
		(checkHealth !== undefined || refreshTls !== undefined) &&
		exposureHealthCheckMs > 0
	) {
		const activeExposure = exposure;
		healthTimer = setInterval(() => {
			if (isClosing || funnelBlocked) return;
			if (checkHealth !== undefined) {
				void checkHealth()
					.then((result) => {
						if (isClosing || funnelBlocked || result.ok) return;
						if (result.reason === "funnel_forbidden") {
							handleFunnelViolation(result.reason);
							return;
						}
						if (
							result.reason === "watch_ipn_bus_disconnected" ||
							result.reason === "serve_config_missing"
						) {
							void recoverExposure();
						}
					})
					.catch(() => undefined);
			}
			if (
				refreshTls !== undefined &&
				"setSecureContext" in server &&
				typeof server.setSecureContext === "function"
			) {
				const tlsServer = server;
				void refreshTls()
					.then((renewed) => {
						if (renewed === undefined || isClosing) return;
						tlsServer.setSecureContext({
							cert: renewed.cert,
							key: renewed.key,
						});
						log.info("tailscale.exposure.tls_refreshed", {
							kind: activeExposure.kind,
						});
					})
					.catch((error) => {
						if (isClosing) return;
						log.warn("tailscale.exposure.tls_refresh_failed", {
							kind: activeExposure.kind,
							message: error instanceof Error ? error.message : String(error),
						});
					});
			}
		}, exposureHealthCheckMs);
		healthTimer.unref();
	}

	const scheme = exposure?.tls !== undefined ? "https" : "http";
	const url = `${scheme}://${formatUrlHost(host)}:${address.port}`;
	const effectivePublicUrl = exposure?.publicUrl?.href ?? publicUrl?.href;
	log.info("server.listening", {
		url: effectivePublicUrl ?? url,
		dataDir: options.dataDir,
	});
	if (effectivePublicUrl === undefined && !isLoopbackHostname(host)) {
		log.info("server.public_url_missing", {
			hint: "Without PUPA_PUBLIC_URL the server answers only requests addressed to localhost. Set it to the address people open.",
		});
	}

	let closing: Promise<void> | undefined;
	async function close() {
		isClosing = true;
		pupa.beginDrain();
		clearRecoveryRetry();
		if (healthTimer !== undefined) {
			clearInterval(healthTimer);
			healthTimer = undefined;
		}
		await exposure?.close().catch(() => undefined);
		await closeHttpServer();
		await pupa.close();
	}
	return {
		url,
		...(effectivePublicUrl === undefined
			? {}
			: { publicUrl: effectivePublicUrl }),
		close: () => {
			closing ??= close();
			return closing;
		},
	};
};
