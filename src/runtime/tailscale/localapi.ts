import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { isTailnetIp, normalizeHostname } from "../loopback.ts";
import {
	type LocalApiCertPair,
	type LocalApiDerpMap,
	LocalApiDerpMapSchema,
	type LocalApiPingResponse,
	LocalApiPingResponseSchema,
	type LocalApiStatus,
	LocalApiStatusSchema,
	LocalApiWhoIsResponseSchema,
	TailscaleLocalApiError,
	type TailscaleNodeIdentity,
	type TailscaleServeConfig,
	TailscaleServeConfigSchema,
} from "./types.ts";

export type LocalApiEndpoint =
	| { readonly kind: "unix"; readonly socketPath: string }
	| {
			readonly kind: "http";
			readonly host: string;
			readonly port: number;
			readonly authHeader?: string;
	  };

export type LocalApiRequest = {
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly body?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly signal?: AbortSignal;
};

export type LocalApiResponse = {
	readonly status: number;
	readonly headers: Readonly<Record<string, string | string[] | undefined>>;
	readonly body: string;
};

export type LocalApiStreamResponse = {
	readonly status: number;
	readonly headers: Readonly<Record<string, string | string[] | undefined>>;
	readonly stream: AsyncIterable<string>;
	readonly close: () => void;
};

export type LocalApiTransport = {
	request(req: LocalApiRequest): Promise<LocalApiResponse>;
	stream(req: LocalApiRequest): Promise<LocalApiStreamResponse>;
};

export type WatchIpnBusOptions = {
	readonly mask: number;
	readonly signal: AbortSignal;
	readonly onEvent: (msg: Record<string, unknown>) => void;
};

export type WatchIpnBusHandle = {
	readonly sessionId: string;
	readonly closed: Promise<void>;
};

export type LocalApiClient = {
	status(opts?: {
		peers?: boolean;
		signal?: AbortSignal;
	}): Promise<LocalApiStatus>;
	whois(
		addr: string,
		signal?: AbortSignal,
	): Promise<TailscaleNodeIdentity | undefined>;
	derpMap(signal?: AbortSignal): Promise<LocalApiDerpMap>;
	ping(
		ip: string,
		type?: "disco" | "TSMP" | "ICMP",
		signal?: AbortSignal,
	): Promise<LocalApiPingResponse>;
	getServeConfig(signal?: AbortSignal): Promise<TailscaleServeConfig>;
	setServeConfig(
		config: TailscaleServeConfig,
		signal?: AbortSignal,
	): Promise<void>;
	getCertPair(fqdn: string, signal?: AbortSignal): Promise<LocalApiCertPair>;
	watchIpnBus(options: WatchIpnBusOptions): Promise<WatchIpnBusHandle>;
};

export type DiscoverLocalApiOptions = {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly homeDir?: string;
	readonly existsSync?: (path: string) => boolean;
	readonly readFileSync?: (path: string, encoding: BufferEncoding) => string;
	readonly readdirSync?: (path: string) => string[];
};

const SAME_USER_PROOF_RE = /^sameuserproof-(\d+)$/;
const UNIX_SOCKET_CANDIDATES = [
	"/var/run/tailscale/tailscaled.sock",
	"/run/tailscale/tailscaled.sock",
] as const;

const parsePort = (raw: string): number | undefined => {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const port = Number(trimmed);
	return Number.isInteger(port) && port >= 1 && port <= 65535
		? port
		: undefined;
};

const basicAuthFromProof = (proof: string): string =>
	`Basic ${Buffer.from(`:${proof}`).toString("base64")}`;

const tryReadMacOsEndpointDir = (
	dir: string,
	fsOps: {
		existsSync: (path: string) => boolean;
		readFileSync: (path: string, encoding: BufferEncoding) => string;
		readdirSync: (path: string) => string[];
	},
): LocalApiEndpoint | undefined => {
	const ipnPortPath = join(dir, "ipnport");
	if (fsOps.existsSync(ipnPortPath)) {
		try {
			const port = parsePort(fsOps.readFileSync(ipnPortPath, "utf8"));
			if (port !== undefined) {
				const proofPath = join(dir, `sameuserproof-${port}`);
				if (fsOps.existsSync(proofPath)) {
					const proof = fsOps.readFileSync(proofPath, "utf8").trim();
					if (proof !== "") {
						return {
							kind: "http",
							host: "127.0.0.1",
							port,
							authHeader: basicAuthFromProof(proof),
						};
					}
				}
			}
		} catch {}
	}

	if (!fsOps.existsSync(dir)) return undefined;
	try {
		for (const entry of fsOps.readdirSync(dir)) {
			const match = SAME_USER_PROOF_RE.exec(entry);
			if (match === null) continue;
			const port = parsePort(match[1] ?? "");
			if (port === undefined) continue;
			const proof = fsOps.readFileSync(join(dir, entry), "utf8").trim();
			if (proof !== "") {
				return {
					kind: "http",
					host: "127.0.0.1",
					port,
					authHeader: basicAuthFromProof(proof),
				};
			}
		}
	} catch {}

	return undefined;
};

export const discoverLocalApiEndpoint = (
	options?: DiscoverLocalApiOptions,
): LocalApiEndpoint | undefined => {
	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;
	const homeDir = options?.homeDir ?? homedir();
	const fsOps = {
		existsSync: options?.existsSync ?? existsSync,
		readFileSync:
			options?.readFileSync ??
			((path: string, encoding: BufferEncoding) =>
				readFileSync(path, encoding)),
		readdirSync:
			options?.readdirSync ?? ((path: string) => readdirSync(path) as string[]),
	};

	const socketOverride = env.TAILSCALE_SOCKET?.trim();
	if (socketOverride !== undefined && socketOverride !== "") {
		return { kind: "unix", socketPath: socketOverride };
	}

	if (platform === "darwin") {
		const standalone = tryReadMacOsEndpointDir("/Library/Tailscale", fsOps);
		if (standalone !== undefined) return standalone;

		const groupContainers = join(homeDir, "Library", "Group Containers");
		if (fsOps.existsSync(groupContainers)) {
			try {
				for (const entry of fsOps.readdirSync(groupContainers)) {
					if (
						entry === "io.tailscale.ipn.macos" ||
						entry.endsWith(".io.tailscale.ipn.macos")
					) {
						const containerDir = join(groupContainers, entry);
						const found =
							tryReadMacOsEndpointDir(containerDir, fsOps) ??
							tryReadMacOsEndpointDir(join(containerDir, "shared"), fsOps);
						if (found !== undefined) return found;
					}
				}
			} catch {}
		}
	}

	for (const socketPath of UNIX_SOCKET_CANDIDATES) {
		if (fsOps.existsSync(socketPath)) {
			return { kind: "unix", socketPath };
		}
	}

	return undefined;
};

export const extractHostFromAddress = (
	addr: string,
): { readonly host: string; readonly port?: string } => {
	const trimmed = addr.trim();
	if (trimmed.startsWith("[")) {
		const closeIdx = trimmed.indexOf("]");
		if (closeIdx !== -1) {
			const host = trimmed.slice(1, closeIdx);
			const rest = trimmed.slice(closeIdx + 1);
			if (rest.startsWith(":")) {
				const candidatePort = rest.slice(1);
				if (/^\d+$/.test(candidatePort)) {
					return { host, port: candidatePort };
				}
			}
			return { host };
		}
	}
	const firstColon = trimmed.indexOf(":");
	const lastColon = trimmed.lastIndexOf(":");
	if (firstColon !== -1 && firstColon === lastColon) {
		const candidatePort = trimmed.slice(firstColon + 1);
		if (/^\d+$/.test(candidatePort)) {
			return { host: trimmed.slice(0, firstColon), port: candidatePort };
		}
	}
	return { host: trimmed };
};

const buildRequestOptions = (
	endpoint: LocalApiEndpoint,
	req: LocalApiRequest,
): http.RequestOptions => {
	const headers: Record<string, string> = {
		Host: "local-tailscaled.sock",
		...req.headers,
	};
	if (endpoint.kind === "http" && endpoint.authHeader !== undefined) {
		headers.Authorization = endpoint.authHeader;
	}
	if (req.body !== undefined) {
		headers["Content-Length"] = String(Buffer.byteLength(req.body, "utf8"));
	}
	return endpoint.kind === "unix"
		? {
				socketPath: endpoint.socketPath,
				method: req.method,
				path: req.path,
				headers,
			}
		: {
				host: endpoint.host,
				port: endpoint.port,
				method: req.method,
				path: req.path,
				headers,
			};
};

export const createNodeLocalApiTransport = (
	endpoint: LocalApiEndpoint,
): LocalApiTransport => ({
	request: (req) =>
		new Promise<LocalApiResponse>((resolve, reject) => {
			if (req.signal?.aborted) {
				reject(
					new TailscaleLocalApiError("aborted", "LocalAPI request aborted", {
						cause: req.signal.reason,
					}),
				);
				return;
			}

			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				req.signal?.removeEventListener("abort", onAbort);
				fn();
			};

			const clientReq = http.request(
				buildRequestOptions(endpoint, req),
				(res) => {
					res.setEncoding("utf8");
					const chunks: string[] = [];
					res.on("data", (chunk: string) => {
						chunks.push(chunk);
					});
					res.on("end", () => {
						finish(() => {
							resolve({
								status: res.statusCode ?? 0,
								headers: res.headers,
								body: chunks.join(""),
							});
						});
					});
					res.on("error", (err) => {
						finish(() => {
							reject(
								new TailscaleLocalApiError(
									req.signal?.aborted ? "aborted" : "unavailable",
									`LocalAPI response stream failed: ${err.message}`,
									{ cause: err },
								),
							);
						});
					});
				},
			);

			const onAbort = () => {
				const err = new TailscaleLocalApiError(
					"aborted",
					"LocalAPI request aborted",
					{ cause: req.signal?.reason },
				);
				clientReq.destroy(err);
				finish(() => reject(err));
			};

			req.signal?.addEventListener("abort", onAbort, { once: true });

			clientReq.on("error", (err) => {
				finish(() => {
					if (err instanceof TailscaleLocalApiError) {
						reject(err);
						return;
					}
					reject(
						new TailscaleLocalApiError(
							req.signal?.aborted ? "aborted" : "unavailable",
							`LocalAPI request failed: ${err.message}`,
							{ cause: err },
						),
					);
				});
			});

			if (req.body !== undefined) {
				clientReq.write(req.body);
			}
			clientReq.end();
		}),

	stream: (req) =>
		new Promise<LocalApiStreamResponse>((resolve, reject) => {
			if (req.signal?.aborted) {
				reject(
					new TailscaleLocalApiError("aborted", "LocalAPI stream aborted", {
						cause: req.signal.reason,
					}),
				);
				return;
			}

			let headersSettled = false;
			const clientReq = http.request(
				buildRequestOptions(endpoint, req),
				(res) => {
					if (headersSettled) {
						res.destroy();
						return;
					}
					headersSettled = true;
					res.setEncoding("utf8");

					const queue: string[] = [];
					let ended = false;
					let streamError: Error | undefined;
					let wake: (() => void) | undefined;

					const notify = () => {
						const fn = wake;
						wake = undefined;
						fn?.();
					};

					const close = () => {
						if (!ended) {
							ended = true;
							notify();
						}
						req.signal?.removeEventListener("abort", onAbort);
						if (!res.destroyed) res.destroy();
						if (!clientReq.destroyed) clientReq.destroy();
					};

					res.on("data", (chunk: string) => {
						queue.push(chunk);
						notify();
					});
					res.on("end", () => {
						ended = true;
						req.signal?.removeEventListener("abort", onAbort);
						notify();
					});
					res.on("close", () => {
						ended = true;
						req.signal?.removeEventListener("abort", onAbort);
						notify();
					});
					res.on("error", (err) => {
						if (!req.signal?.aborted) {
							streamError = err;
						}
						ended = true;
						req.signal?.removeEventListener("abort", onAbort);
						notify();
					});

					const iterable: AsyncIterable<string> = {
						async *[Symbol.asyncIterator]() {
							try {
								for (;;) {
									while (queue.length > 0) {
										const next = queue.shift();
										if (next !== undefined) yield next;
									}
									if (streamError !== undefined) {
										throw new TailscaleLocalApiError(
											"unavailable",
											`LocalAPI stream interrupted: ${streamError.message}`,
											{ cause: streamError },
										);
									}
									if (ended) return;
									await new Promise<void>((r) => {
										wake = r;
									});
								}
							} finally {
								close();
							}
						},
					};

					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						stream: iterable,
						close,
					});
				},
			);

			clientReq.setTimeout(0);

			const onAbort = () => {
				clientReq.destroy();
				if (!headersSettled) {
					headersSettled = true;
					reject(
						new TailscaleLocalApiError("aborted", "LocalAPI stream aborted", {
							cause: req.signal?.reason,
						}),
					);
				}
			};

			req.signal?.addEventListener("abort", onAbort, { once: true });

			clientReq.on("error", (err) => {
				if (!headersSettled) {
					headersSettled = true;
					req.signal?.removeEventListener("abort", onAbort);
					reject(
						new TailscaleLocalApiError(
							req.signal?.aborted ? "aborted" : "unavailable",
							`LocalAPI stream connection failed: ${err.message}`,
							{ cause: err },
						),
					);
				}
			});

			if (req.body !== undefined) {
				clientReq.write(req.body);
			}
			clientReq.end();
		}),
});

const isLocalApiTransport = (
	value: LocalApiEndpoint | LocalApiTransport,
): value is LocalApiTransport => "request" in value && "stream" in value;

const parseJsonBody = <T>(
	raw: string,
	schema: z.ZodType<T>,
	label: string,
): T => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (cause) {
		throw new TailscaleLocalApiError(
			"invalid_response",
			`LocalAPI ${label} returned invalid JSON`,
			{ cause },
		);
	}
	const result = schema.safeParse(parsed);
	if (!result.success) {
		throw new TailscaleLocalApiError(
			"invalid_response",
			`LocalAPI ${label} response failed schema validation: ${result.error.message}`,
		);
	}
	return result.data;
};

const assertOkResponse = (res: LocalApiResponse, label: string): void => {
	if (res.status < 200 || res.status >= 300) {
		const snippet = res.body.trim().slice(0, 200);
		throw new TailscaleLocalApiError(
			"http_error",
			`LocalAPI ${label} returned HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`,
			{ status: res.status, detail: snippet || undefined },
		);
	}
};

export const createLocalApiClient = (
	endpointOrTransport: LocalApiEndpoint | LocalApiTransport,
): LocalApiClient => {
	const transport = isLocalApiTransport(endpointOrTransport)
		? endpointOrTransport
		: createNodeLocalApiTransport(endpointOrTransport);

	return {
		async status(opts) {
			const path =
				opts?.peers === false
					? "/localapi/v0/status?peers=false"
					: "/localapi/v0/status";
			const res = await transport.request({
				method: "GET",
				path,
				signal: opts?.signal,
			});
			assertOkResponse(res, "status");
			return parseJsonBody(res.body, LocalApiStatusSchema, "status");
		},

		async whois(addr, signal) {
			const { host, port } = extractHostFromAddress(addr);
			if (!isTailnetIp(host)) {
				return undefined;
			}
			const normHost = normalizeHostname(host);
			const queryAddr =
				port !== undefined
					? normHost.includes(":")
						? `[${normHost}]:${port}`
						: `${normHost}:${port}`
					: normHost;
			const res = await transport.request({
				method: "GET",
				path: `/localapi/v0/whois?addr=${encodeURIComponent(queryAddr)}`,
				signal,
			});
			if (res.status === 404) {
				return undefined;
			}
			assertOkResponse(res, "whois");
			const data = parseJsonBody(
				res.body,
				LocalApiWhoIsResponseSchema,
				"whois",
			);
			const node = data.Node;
			if (
				node === null ||
				node === undefined ||
				typeof node.StableID !== "string" ||
				node.StableID.trim() === "" ||
				typeof node.Key !== "string" ||
				node.Key.trim() === ""
			) {
				return undefined;
			}
			const tags = (node.Tags ?? []).filter((tag) => tag.trim() !== "");
			const isTagged = tags.length > 0;
			const dnsName = node.Name?.trim().replace(/\.$/, "") || undefined;
			const tailnetId = node.StableTailnetID?.trim() || undefined;
			const userLogin =
				!isTagged && data.UserProfile?.LoginName?.trim()
					? data.UserProfile.LoginName.trim()
					: undefined;
			const tailscaleIps = (node.Addresses ?? [])
				.map((cidr) => cidr.split("/")[0]?.trim() ?? "")
				.filter((ip) => ip !== "");

			return {
				stableId: node.StableID.trim(),
				nodeKey: node.Key.trim(),
				tags,
				isTagged,
				...(dnsName !== undefined ? { dnsName } : {}),
				...(tailnetId !== undefined ? { tailnetId } : {}),
				...(userLogin !== undefined ? { userLogin } : {}),
				tailscaleIps,
			};
		},

		async derpMap(signal) {
			const res = await transport.request({
				method: "GET",
				path: "/localapi/v0/derpmap",
				signal,
			});
			assertOkResponse(res, "derpmap");
			return parseJsonBody(res.body, LocalApiDerpMapSchema, "derpmap");
		},

		async ping(ip, type = "disco", signal) {
			const cleanIp = normalizeHostname(ip);
			const res = await transport.request({
				method: "POST",
				path: `/localapi/v0/ping?ip=${encodeURIComponent(cleanIp)}&type=${encodeURIComponent(type)}`,
				signal,
			});
			assertOkResponse(res, "ping");
			const parsed = parseJsonBody(
				res.body,
				LocalApiPingResponseSchema,
				"ping",
			);
			if (parsed.Err !== undefined && parsed.Err.trim() !== "") {
				throw new TailscaleLocalApiError(
					"daemon_error",
					`LocalAPI ping failed: ${parsed.Err.trim()}`,
					{ status: res.status, detail: parsed.Err.trim() },
				);
			}
			return parsed;
		},

		async getServeConfig(signal) {
			const res = await transport.request({
				method: "GET",
				path: "/localapi/v0/serve-config",
				signal,
			});
			assertOkResponse(res, "serve-config");
			const trimmed = res.body.trim();
			if (trimmed === "" || trimmed === "null") {
				return {};
			}
			return parseJsonBody(trimmed, TailscaleServeConfigSchema, "serve-config");
		},

		async setServeConfig(config, signal) {
			const res = await transport.request({
				method: "POST",
				path: "/localapi/v0/serve-config",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(config),
				signal,
			});
			assertOkResponse(res, "set serve-config");
		},

		async getCertPair(fqdn, signal) {
			const cleanFqdn = normalizeHostname(fqdn);
			if (cleanFqdn === "") {
				throw new TailscaleLocalApiError(
					"invalid_response",
					"Cannot fetch TLS certificate for empty hostname",
				);
			}
			const crtRes = await transport.request({
				method: "GET",
				path: `/localapi/v0/cert/${encodeURIComponent(cleanFqdn)}?type=crt`,
				signal,
			});
			assertOkResponse(crtRes, "cert(crt)");
			const keyRes = await transport.request({
				method: "GET",
				path: `/localapi/v0/cert/${encodeURIComponent(cleanFqdn)}?type=key`,
				signal,
			});
			assertOkResponse(keyRes, "cert(key)");

			if (
				!crtRes.body.includes("-----BEGIN CERTIFICATE-----") ||
				!keyRes.body.includes("PRIVATE KEY-----")
			) {
				throw new TailscaleLocalApiError(
					"invalid_response",
					`LocalAPI cert pair for ${cleanFqdn} did not contain valid PEM blocks`,
				);
			}
			return { cert: crtRes.body, key: keyRes.body };
		},

		async watchIpnBus({ mask, signal, onEvent }) {
			const streamRes = await transport.stream({
				method: "GET",
				path: `/localapi/v0/watch-ipn-bus?mask=${encodeURIComponent(String(mask))}`,
				signal,
			});
			if (streamRes.status < 200 || streamRes.status >= 300) {
				streamRes.close();
				throw new TailscaleLocalApiError(
					"http_error",
					`LocalAPI watch-ipn-bus returned HTTP ${streamRes.status}`,
					{ status: streamRes.status },
				);
			}

			let resolveSession: (sessionId: string) => void = () => {};
			let rejectSession: (err: unknown) => void = () => {};
			let sessionSettled = false;

			const sessionPromise = new Promise<string>((resolve, reject) => {
				resolveSession = (id) => {
					if (sessionSettled) return;
					sessionSettled = true;
					resolve(id);
				};
				rejectSession = (err) => {
					if (sessionSettled) return;
					sessionSettled = true;
					reject(err);
				};
			});

			const processLine = (line: string) => {
				const trimmed = line.trim();
				if (trimmed === "") return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(trimmed);
				} catch {
					return;
				}
				if (
					parsed === null ||
					typeof parsed !== "object" ||
					Array.isArray(parsed)
				) {
					return;
				}
				const record = parsed as Record<string, unknown>;
				if (
					!sessionSettled &&
					typeof record.SessionID === "string" &&
					record.SessionID.trim() !== ""
				) {
					resolveSession(record.SessionID.trim());
				}
				try {
					onEvent(record);
				} catch {}
			};

			const closed = (async () => {
				let buffer = "";
				try {
					for await (const chunk of streamRes.stream) {
						buffer += chunk;
						let newlineIdx = buffer.indexOf("\n");
						while (newlineIdx !== -1) {
							const line = buffer.slice(0, newlineIdx);
							buffer = buffer.slice(newlineIdx + 1);
							processLine(line);
							newlineIdx = buffer.indexOf("\n");
						}
					}
					if (buffer.trim() !== "") {
						processLine(buffer);
					}
					if (!sessionSettled) {
						rejectSession(
							new TailscaleLocalApiError(
								signal.aborted ? "aborted" : "invalid_response",
								"LocalAPI watch-ipn-bus closed before sending SessionID",
							),
						);
					}
				} catch (err) {
					if (!sessionSettled) {
						rejectSession(
							err instanceof TailscaleLocalApiError
								? err
								: new TailscaleLocalApiError(
										signal.aborted ? "aborted" : "unavailable",
										`LocalAPI watch-ipn-bus failed: ${err instanceof Error ? err.message : String(err)}`,
										{ cause: err },
									),
						);
					}
				} finally {
					streamRes.close();
				}
			})();

			const sessionId = await sessionPromise;
			return { sessionId, closed };
		},
	};
};
