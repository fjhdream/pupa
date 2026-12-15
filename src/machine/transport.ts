import http from "node:http";
import https from "node:https";
import type net from "node:net";
import type { Duplex } from "node:stream";

export type MachineRequestClass =
	| "heartbeat"
	| "heartbeat-retry"
	| "pull"
	| "hurry"
	| "control-post"
	| "sync-meta"
	| "blob-transfer";

export type RequestTimeoutProfile = Readonly<{
	connectMs: number;
	headersMs: number;
	bodyIdleMs?: number;
	totalMs: number;
}>;

export type MachineTimeoutTable = Readonly<
	Record<MachineRequestClass, RequestTimeoutProfile>
>;

export const defaultMachineTimeouts: MachineTimeoutTable = Object.freeze({
	heartbeat: Object.freeze({
		connectMs: 2_500,
		headersMs: 3_500,
		totalMs: 3_500,
	}),
	"heartbeat-retry": Object.freeze({
		connectMs: 2_000,
		headersMs: 3_000,
		totalMs: 3_000,
	}),
	pull: Object.freeze({
		connectMs: 2_500,
		headersMs: 8_000,
		totalMs: 9_000,
	}),
	hurry: Object.freeze({
		connectMs: 1_500,
		headersMs: 2_000,
		totalMs: 2_000,
	}),
	"control-post": Object.freeze({
		connectMs: 3_000,
		headersMs: 8_000,
		totalMs: 10_000,
	}),
	"sync-meta": Object.freeze({
		connectMs: 3_000,
		headersMs: 8_000,
		totalMs: 15_000,
	}),
	"blob-transfer": Object.freeze({
		connectMs: 5_000,
		headersMs: 15_000,
		bodyIdleMs: 8_000,
		totalMs: 60_000,
	}),
});

export type MachineTransportTimeoutPhase =
	| "connect"
	| "headers"
	| "body-idle"
	| "total";

export class MachineTransportTimeoutError extends Error {
	override name = "MachineTransportTimeoutError";
	readonly phase: MachineTransportTimeoutPhase;
	readonly timeoutMs: number;
	readonly requestClass: MachineRequestClass;
	readonly retryable = true;

	constructor(
		phase: MachineTransportTimeoutPhase,
		timeoutMs: number,
		requestClass: MachineRequestClass,
		options?: { cause?: unknown },
	) {
		super(
			`Machine transport ${requestClass} timed out during ${phase} after ${timeoutMs}ms`,
			options?.cause !== undefined ? { cause: options.cause } : {},
		);
		this.phase = phase;
		this.timeoutMs = timeoutMs;
		this.requestClass = requestClass;
	}
}

export class MachineTransportNetworkError extends Error {
	override name = "MachineTransportNetworkError";
	readonly retryable = true;
	readonly evictedByPoolReset: boolean;

	constructor(
		message: string,
		options?: { cause?: unknown; evictedByPoolReset?: boolean },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : {},
		);
		this.evictedByPoolReset = options?.evictedByPoolReset ?? false;
	}
}

export type MachineFetchInit = Omit<RequestInit, "redirect"> & {
	requestClass?: MachineRequestClass;
	waitMs?: number;
	timeoutOverride?: Partial<RequestTimeoutProfile>;
	redirect?: "error" | "follow" | "manual";
};

export type MachineTransport = Readonly<{
	kind: "http-pool" | "tailscale-http" | "custom";
	fetch(input: string | URL, init?: MachineFetchInit): Promise<Response>;
	resetPool(reason: string): void;
	close(): Promise<void>;
}>;

export type MachineCreateConnection = NonNullable<
	http.ClientRequestArgs["createConnection"]
>;

export type PooledMachineTransportOptions = Readonly<{
	kind?: "http-pool" | "tailscale-http";
	timeouts?: Partial<MachineTimeoutTable>;
	keepAliveTimeoutMs?: number;
	maxSockets?: number;
	createConnection?: MachineCreateConnection;
	onPoolReset?: (reason: string) => void;
}>;

export type FetchMachineTransportOptions = Readonly<{
	timeouts?: Partial<MachineTimeoutTable>;
	onPoolReset?: (reason: string) => void;
}>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const MAX_REDIRECTS = 20;

const isRedirectStatus = (status: number): boolean =>
	REDIRECT_STATUSES.has(status) ||
	(status >= 300 && status < 400 && status !== 304);

export const isRedirectTransportError = (error: unknown): boolean => {
	if (!(error instanceof TypeError)) return false;
	if (/redirect/i.test(error.message)) return true;
	const cause = error.cause;
	return cause instanceof Error && /redirect/i.test(cause.message);
};

export const isRetryableTransportError = (error: unknown): boolean => {
	if (error instanceof MachineTransportTimeoutError) return error.retryable;
	if (error instanceof MachineTransportNetworkError) return error.retryable;
	if (error instanceof TypeError) return true;
	if (error instanceof DOMException && error.name === "TimeoutError") {
		return true;
	}
	return false;
};

const mergeTimeouts = (
	overrides: Partial<MachineTimeoutTable> | undefined,
): MachineTimeoutTable => {
	if (overrides === undefined) return defaultMachineTimeouts;
	return {
		...defaultMachineTimeouts,
		...overrides,
	};
};

const resolveTimeoutProfile = (
	requestClass: MachineRequestClass,
	table: MachineTimeoutTable,
	hasCustomPullProfile: boolean,
	waitMs: number | undefined,
	override: Partial<RequestTimeoutProfile> | undefined,
): RequestTimeoutProfile => {
	const base = table[requestClass];
	let connectMs = base.connectMs;
	let headersMs = base.headersMs;
	let bodyIdleMs = base.bodyIdleMs;
	let totalMs = base.totalMs;

	if (
		requestClass === "pull" &&
		waitMs !== undefined &&
		Number.isFinite(waitMs) &&
		waitMs >= 0 &&
		!hasCustomPullProfile
	) {
		headersMs = waitMs + 4_000;
		totalMs = waitMs + 5_000;
	}

	if (override !== undefined) {
		if (override.connectMs !== undefined) connectMs = override.connectMs;
		if (override.headersMs !== undefined) headersMs = override.headersMs;
		if (override.bodyIdleMs !== undefined) bodyIdleMs = override.bodyIdleMs;
		if (override.totalMs !== undefined) totalMs = override.totalMs;
	}

	return {
		connectMs,
		headersMs,
		...(bodyIdleMs === undefined ? {} : { bodyIdleMs }),
		totalMs,
	};
};

const abortReasonOf = (signal: AbortSignal): unknown =>
	signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

const toResponseHeaders = (rawHeaders: readonly string[]): Headers => {
	const headers = new Headers();
	for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
		const name = rawHeaders[i];
		const value = rawHeaders[i + 1];
		if (name === undefined || value === undefined) continue;
		headers.append(name, value);
	}
	return headers;
};

const prepareRequestBody = async (
	body: RequestInit["body"],
	headers: Headers,
): Promise<
	| { kind: "none" }
	| { kind: "buffer"; buffer: Buffer }
	| { kind: "stream"; stream: ReadableStream<Uint8Array> }
> => {
	if (body === undefined || body === null) {
		return { kind: "none" };
	}
	if (typeof body === "string") {
		return { kind: "buffer", buffer: Buffer.from(body, "utf8") };
	}
	if (Buffer.isBuffer(body)) {
		return { kind: "buffer", buffer: body };
	}
	if (ArrayBuffer.isView(body)) {
		return {
			kind: "buffer",
			buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength),
		};
	}
	if (body instanceof ArrayBuffer) {
		return { kind: "buffer", buffer: Buffer.from(body) };
	}
	if (body instanceof URLSearchParams) {
		if (!headers.has("content-type")) {
			headers.set(
				"content-type",
				"application/x-www-form-urlencoded;charset=UTF-8",
			);
		}
		return { kind: "buffer", buffer: Buffer.from(body.toString(), "utf8") };
	}
	if (body instanceof Blob) {
		if (body.type !== "" && !headers.has("content-type")) {
			headers.set("content-type", body.type);
		}
		return { kind: "buffer", buffer: Buffer.from(await body.arrayBuffer()) };
	}
	if (body instanceof ReadableStream) {
		return { kind: "stream", stream: body as ReadableStream<Uint8Array> };
	}
	throw new TypeError("Unsupported request body type for MachineTransport.");
};

class PooledHttpAgent extends http.Agent {
	private readonly customCreateConnection: MachineCreateConnection | undefined;

	constructor(
		options: http.AgentOptions,
		customCreateConnection?: MachineCreateConnection,
	) {
		super(options);
		this.customCreateConnection = customCreateConnection;
	}

	override createConnection(
		options: http.ClientRequestArgs,
		callback?: (err: Error | null, stream: Duplex) => void,
	): Duplex | null | undefined {
		if (this.customCreateConnection !== undefined) {
			return this.customCreateConnection(options, callback ?? (() => {}));
		}
		return super.createConnection(options, callback);
	}
}

class PooledHttpsAgent extends https.Agent {
	private readonly customCreateConnection: MachineCreateConnection | undefined;

	constructor(
		options: https.AgentOptions,
		customCreateConnection?: MachineCreateConnection,
	) {
		super(options);
		this.customCreateConnection = customCreateConnection;
	}

	override createConnection(
		options: https.RequestOptions,
		callback?: (err: Error | null, stream: Duplex) => void,
	): Duplex | null | undefined {
		if (this.customCreateConnection !== undefined) {
			return this.customCreateConnection(options, callback ?? (() => {}));
		}
		return super.createConnection(options, callback);
	}
}

export const createPooledMachineTransport = (
	options?: PooledMachineTransportOptions,
): MachineTransport => {
	const kind = options?.kind ?? "http-pool";
	const timeouts = mergeTimeouts(options?.timeouts);
	const hasCustomPullProfile = options?.timeouts?.pull !== undefined;
	const maxSockets = options?.maxSockets ?? 16;
	const keepAliveTimeoutMs = options?.keepAliveTimeoutMs;
	const customCreateConnection = options?.createConnection;
	const onPoolReset = options?.onPoolReset;

	type TransportLane = "control" | "data";
	type LanePool = {
		readonly maxSockets: number;
		agents: { httpAgent: PooledHttpAgent; httpsAgent: PooledHttpsAgent };
		generation: number;
		lastResetReason: string;
	};

	const laneOf = (requestClass: MachineRequestClass): TransportLane =>
		requestClass === "blob-transfer" ? "data" : "control";

	const makeAgents = (laneMaxSockets: number) => {
		const agentOptions: http.AgentOptions = {
			keepAlive: true,
			keepAliveMsecs: 1_000,
			maxSockets: laneMaxSockets,
			...(keepAliveTimeoutMs === undefined
				? {}
				: { timeout: keepAliveTimeoutMs }),
		};
		return {
			httpAgent: new PooledHttpAgent(agentOptions, customCreateConnection),
			httpsAgent: new PooledHttpsAgent(agentOptions, customCreateConnection),
		};
	};

	const controlMaxSockets = Math.max(4, maxSockets);
	const lanes: Record<TransportLane, LanePool> = {
		control: {
			maxSockets: controlMaxSockets,
			agents: makeAgents(controlMaxSockets),
			generation: 0,
			lastResetReason: "",
		},
		data: {
			maxSockets,
			agents: makeAgents(maxSockets),
			generation: 0,
			lastResetReason: "",
		},
	};
	let closed = false;

	const isCollateralReset = (
		lane: TransportLane,
		generation: number,
	): boolean => {
		const state = lanes[lane];
		return (
			!closed &&
			generation !== state.generation &&
			(state.lastResetReason.startsWith("timeout:") ||
				state.lastResetReason === "heartbeat_failed")
		);
	};

	const resetLane = (target: TransportLane | "all", reason: string) => {
		if (closed) return;
		const targets: readonly TransportLane[] =
			target === "all" ? ["control", "data"] : [target];
		for (const lane of targets) {
			const state = lanes[lane];
			const previous = state.agents;
			state.generation += 1;
			state.lastResetReason = reason;
			state.agents = makeAgents(state.maxSockets);
			previous.httpAgent.destroy();
			previous.httpsAgent.destroy();
		}
		onPoolReset?.(reason);
	};

	const resetPool = (reason: string) => {
		resetLane("all", reason);
	};

	const close = async () => {
		if (closed) return;
		closed = true;
		for (const lane of ["control", "data"] as const) {
			const state = lanes[lane];
			state.generation += 1;
			state.agents.httpAgent.destroy();
			state.agents.httpsAgent.destroy();
		}
	};

	const executeSingle = async (
		url: URL,
		method: string,
		headers: Headers,
		preparedBody: Awaited<ReturnType<typeof prepareRequestBody>>,
		requestClass: MachineRequestClass,
		profile: RequestTimeoutProfile,
		redirect: "error" | "follow" | "manual",
		callerSignal: AbortSignal | undefined,
	): Promise<Response> => {
		if (closed) {
			throw new MachineTransportNetworkError("Machine transport is closed.");
		}
		if (callerSignal?.aborted) {
			throw abortReasonOf(callerSignal);
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			throw new TypeError(`Unsupported protocol: ${url.protocol}`);
		}

		const isHttps = url.protocol === "https:";
		const lane = laneOf(requestClass);
		const laneState = lanes[lane];
		const myGeneration = laneState.generation;
		const agent = isHttps
			? laneState.agents.httpsAgent
			: laneState.agents.httpAgent;

		const outgoingHeaders: Record<string, string> = {};
		headers.forEach((value, key) => {
			outgoingHeaders[key] = value;
		});
		if (preparedBody.kind === "buffer") {
			if (!headers.has("content-length")) {
				outgoingHeaders["content-length"] = String(
					preparedBody.buffer.byteLength,
				);
			}
		} else if (
			preparedBody.kind === "none" &&
			(method === "POST" || method === "PUT" || method === "PATCH") &&
			!headers.has("content-length") &&
			!headers.has("transfer-encoding")
		) {
			outgoingHeaders["content-length"] = "0";
		}

		const evictIfCurrent = (reason: string) => {
			if (!closed && myGeneration === laneState.generation) {
				resetLane(lane === "control" ? "all" : "data", reason);
			}
		};

		return new Promise<Response>((resolve, reject) => {
			let settled = false;
			let headersReceived = false;
			let requestFinished = false;
			let socketAssigned = false;
			let streamController:
				| ReadableStreamDefaultController<Uint8Array>
				| undefined;
			let streamClosedOrErrored = false;
			let streamCancelled = false;
			let responseEnded = false;
			let activeResponse: http.IncomingMessage | undefined;
			let bodyReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
			let handledFailure = false;

			let connectTimer: ReturnType<typeof setTimeout> | undefined;
			let headersTimer: ReturnType<typeof setTimeout> | undefined;
			let uploadIdleTimer: ReturnType<typeof setInterval> | undefined;
			let bodyIdleTimer: ReturnType<typeof setTimeout> | undefined;
			let totalTimer: ReturnType<typeof setTimeout> | undefined;

			const clearConnectTimer = () => {
				if (connectTimer !== undefined) {
					clearTimeout(connectTimer);
					connectTimer = undefined;
				}
			};
			const clearHeadersTimer = () => {
				if (headersTimer !== undefined) {
					clearTimeout(headersTimer);
					headersTimer = undefined;
				}
			};
			const clearUploadIdleTimer = () => {
				if (uploadIdleTimer !== undefined) {
					clearInterval(uploadIdleTimer);
					uploadIdleTimer = undefined;
				}
			};
			const clearBodyIdleTimer = () => {
				if (bodyIdleTimer !== undefined) {
					clearTimeout(bodyIdleTimer);
					bodyIdleTimer = undefined;
				}
			};
			const clearTotalTimer = () => {
				if (totalTimer !== undefined) {
					clearTimeout(totalTimer);
					totalTimer = undefined;
				}
			};
			const clearAllTimers = () => {
				clearConnectTimer();
				clearHeadersTimer();
				clearUploadIdleTimer();
				clearBodyIdleTimer();
				clearTotalTimer();
			};

			const cleanupAbortListener = () => {
				callerSignal?.removeEventListener("abort", onCallerAbort);
			};

			const cancelRequestBodyReader = () => {
				const reader = bodyReader;
				bodyReader = undefined;
				if (reader !== undefined) {
					void reader.cancel().catch(() => {});
				}
			};

			const failRequest = (error: unknown, shouldEvictReason?: string) => {
				if (handledFailure) return;
				handledFailure = true;
				clearAllTimers();
				cleanupAbortListener();
				cancelRequestBodyReader();
				if (shouldEvictReason !== undefined) {
					evictIfCurrent(shouldEvictReason);
				}
				if (!settled) {
					settled = true;
					req.destroy();
					activeResponse?.destroy();
					reject(error);
					return;
				}
				if (!streamClosedOrErrored) {
					streamClosedOrErrored = true;
					try {
						streamController?.error(error);
					} catch {}
				}
				activeResponse?.destroy();
				req.destroy();
			};

			const armBodyIdleTimer = () => {
				clearBodyIdleTimer();
				if (
					profile.bodyIdleMs === undefined ||
					handledFailure ||
					responseEnded ||
					streamCancelled ||
					streamClosedOrErrored
				) {
					return;
				}
				const idleMs = profile.bodyIdleMs;
				bodyIdleTimer = setTimeout(() => {
					bodyIdleTimer = undefined;
					failRequest(
						new MachineTransportTimeoutError("body-idle", idleMs, requestClass),
						`timeout:body-idle:${requestClass}`,
					);
				}, idleMs);
				bodyIdleTimer.unref();
			};

			const onCallerAbort = () => {
				const reason =
					callerSignal !== undefined
						? abortReasonOf(callerSignal)
						: new DOMException("The operation was aborted.", "AbortError");
				failRequest(reason);
			};

			if (callerSignal !== undefined) {
				callerSignal.addEventListener("abort", onCallerAbort, { once: true });
			}

			const rawHostname = url.hostname;
			const hostname =
				rawHostname.startsWith("[") && rawHostname.endsWith("]")
					? rawHostname.slice(1, -1)
					: rawHostname;

			const requestOptions: http.RequestOptions = {
				protocol: url.protocol,
				hostname,
				port: url.port !== "" ? Number(url.port) : isHttps ? 443 : 80,
				path: `${url.pathname}${url.search}`,
				method,
				headers: outgoingHeaders,
				agent,
			};

			const req = isHttps
				? https.request(requestOptions)
				: http.request(requestOptions);

			const armHeadersTimer = () => {
				if (handledFailure || headersReceived || headersTimer !== undefined) {
					return;
				}
				headersTimer = setTimeout(() => {
					headersTimer = undefined;
					failRequest(
						new MachineTransportTimeoutError(
							"headers",
							profile.headersMs,
							requestClass,
						),
						`timeout:headers:${requestClass}`,
					);
				}, profile.headersMs);
				headersTimer.unref();
			};

			const armUploadIdleMonitor = (socket: net.Socket) => {
				if (
					preparedBody.kind === "none" ||
					profile.bodyIdleMs === undefined ||
					requestFinished ||
					headersReceived ||
					handledFailure ||
					uploadIdleTimer !== undefined
				) {
					return;
				}
				const idleMs = profile.bodyIdleMs;
				let lastBytesWritten = socket.bytesWritten;
				let lastProgressAt = Date.now();
				const pollMs = Math.max(50, Math.min(1_000, Math.floor(idleMs / 4)));
				uploadIdleTimer = setInterval(() => {
					if (requestFinished || headersReceived || handledFailure) {
						clearUploadIdleTimer();
						return;
					}
					if (socket.bytesWritten > lastBytesWritten) {
						lastBytesWritten = socket.bytesWritten;
						lastProgressAt = Date.now();
						return;
					}
					if (Date.now() - lastProgressAt >= idleMs) {
						clearUploadIdleTimer();
						failRequest(
							new MachineTransportTimeoutError(
								"body-idle",
								idleMs,
								requestClass,
							),
							`timeout:body-idle:${requestClass}`,
						);
					}
				}, pollMs);
				uploadIdleTimer.unref();
			};

			const armConnectTimer = () => {
				if (handledFailure || headersReceived || connectTimer !== undefined) {
					return;
				}
				connectTimer = setTimeout(() => {
					connectTimer = undefined;
					failRequest(
						new MachineTransportTimeoutError(
							"connect",
							profile.connectMs,
							requestClass,
						),
						`timeout:connect:${requestClass}`,
					);
				}, profile.connectMs);
				connectTimer.unref();
			};

			totalTimer = setTimeout(() => {
				totalTimer = undefined;
				failRequest(
					new MachineTransportTimeoutError(
						"total",
						profile.totalMs,
						requestClass,
					),
					socketAssigned ? `timeout:total:${requestClass}` : undefined,
				);
			}, profile.totalMs);
			totalTimer.unref();

			req.once("finish", () => {
				requestFinished = true;
				clearUploadIdleTimer();
				armHeadersTimer();
			});

			req.on("socket", (socket: net.Socket) => {
				socketAssigned = true;
				if (handledFailure || headersReceived) {
					clearConnectTimer();
					return;
				}
				if (socket.connecting !== true) {
					clearConnectTimer();
					armUploadIdleMonitor(socket);
					return;
				}
				armConnectTimer();
				const connectEvent = isHttps ? "secureConnect" : "connect";
				const onConnected = () => {
					clearConnectTimer();
					armUploadIdleMonitor(socket);
				};
				socket.once(connectEvent, onConnected);
				socket.once("close", () => {
					socket.removeListener(connectEvent, onConnected);
				});
			});

			req.on("error", (err) => {
				if (handledFailure || streamCancelled) return;
				const alreadyReset = !closed && myGeneration !== laneState.generation;
				const evictedByPoolReset = isCollateralReset(lane, myGeneration);
				const networkError = new MachineTransportNetworkError(
					err.message || "Network request failed.",
					{ cause: err, evictedByPoolReset },
				);
				failRequest(
					networkError,
					alreadyReset ? undefined : `network_error:${requestClass}`,
				);
			});

			req.on("response", (res) => {
				activeResponse = res;
				headersReceived = true;
				clearConnectTimer();
				clearUploadIdleTimer();
				clearHeadersTimer();

				if (handledFailure) {
					res.destroy();
					return;
				}

				const status = res.statusCode ?? 200;
				const statusText = res.statusMessage ?? "";
				const responseHeaders = toResponseHeaders(res.rawHeaders);

				if (redirect === "error" && isRedirectStatus(status)) {
					handledFailure = true;
					clearAllTimers();
					cleanupAbortListener();
					cancelRequestBodyReader();
					res.on("error", () => {});
					res.resume();
					if (!settled) {
						settled = true;
						reject(
							new TypeError("Redirect is not allowed", {
								cause: new Error("unexpected redirect"),
							}),
						);
					}
					return;
				}

				const isNullBody = NULL_BODY_STATUSES.has(status) || method === "HEAD";
				const isDeclaredZeroLength =
					!isNullBody && res.headers["content-length"] === "0";

				if (isNullBody || isDeclaredZeroLength) {
					res.on("error", () => {
						clearAllTimers();
						cleanupAbortListener();
					});
					res.once("end", () => {
						responseEnded = true;
						clearAllTimers();
						cleanupAbortListener();
					});
					res.once("close", () => {
						clearAllTimers();
						cleanupAbortListener();
					});
					res.resume();
					if (!settled) {
						settled = true;
						resolve(
							new Response(isNullBody ? null : new Uint8Array(0), {
								status,
								statusText,
								headers: responseHeaders,
							}),
						);
					}
					return;
				}

				let pausedForBackpressure = false;
				const bodyStream = new ReadableStream<Uint8Array>(
					{
						start(controller) {
							streamController = controller;
							armBodyIdleTimer();

							res.on("data", (chunk: Buffer) => {
								if (
									handledFailure ||
									streamCancelled ||
									streamClosedOrErrored
								) {
									return;
								}
								armBodyIdleTimer();
								controller.enqueue(
									new Uint8Array(
										chunk.buffer,
										chunk.byteOffset,
										chunk.byteLength,
									),
								);
								if (
									controller.desiredSize !== null &&
									controller.desiredSize <= 0
								) {
									pausedForBackpressure = true;
									clearBodyIdleTimer();
									res.pause();
								}
							});

							res.once("end", () => {
								responseEnded = true;
								clearAllTimers();
								cleanupAbortListener();
								if (!streamClosedOrErrored && !streamCancelled) {
									streamClosedOrErrored = true;
									try {
										controller.close();
									} catch {}
								}
							});

							res.on("error", (err) => {
								if (handledFailure || streamCancelled) return;
								const alreadyReset =
									!closed && myGeneration !== laneState.generation;
								const evictedByPoolReset = isCollateralReset(
									lane,
									myGeneration,
								);
								const networkError = new MachineTransportNetworkError(
									err.message || "Response stream error.",
									{ cause: err, evictedByPoolReset },
								);
								failRequest(
									networkError,
									alreadyReset ? undefined : `stream_error:${requestClass}`,
								);
							});

							res.once("close", () => {
								if (
									responseEnded ||
									handledFailure ||
									streamCancelled ||
									streamClosedOrErrored
								) {
									clearAllTimers();
									cleanupAbortListener();
									return;
								}
								if (!res.complete) {
									const alreadyReset =
										!closed && myGeneration !== laneState.generation;
									const evictedByPoolReset = isCollateralReset(
										lane,
										myGeneration,
									);
									failRequest(
										new MachineTransportNetworkError(
											"Response stream closed before completion.",
											{ evictedByPoolReset },
										),
										alreadyReset ? undefined : `stream_closed:${requestClass}`,
									);
								} else {
									responseEnded = true;
									clearAllTimers();
									cleanupAbortListener();
									streamClosedOrErrored = true;
									try {
										controller.close();
									} catch {}
								}
							});
						},
						pull() {
							if (
								pausedForBackpressure &&
								!responseEnded &&
								!handledFailure &&
								!streamCancelled
							) {
								pausedForBackpressure = false;
								armBodyIdleTimer();
								res.resume();
							}
						},
						cancel() {
							streamCancelled = true;
							streamClosedOrErrored = true;
							clearAllTimers();
							cleanupAbortListener();
							if (!responseEnded) {
								handledFailure = true;
								res.on("error", () => {});
								res.destroy();
								req.destroy();
							}
						},
					},
					new CountQueuingStrategy({ highWaterMark: 4 }),
				);

				if (!settled) {
					settled = true;
					resolve(
						new Response(bodyStream, {
							status,
							statusText,
							headers: responseHeaders,
						}),
					);
				}
			});

			if (preparedBody.kind === "none") {
				req.end();
			} else if (preparedBody.kind === "buffer") {
				req.end(preparedBody.buffer);
			} else {
				const reader = preparedBody.stream.getReader();
				bodyReader = reader;
				void (async () => {
					try {
						for (;;) {
							if (handledFailure || req.destroyed) break;
							const chunk = await reader.read();
							if (chunk.done) break;
							if (handledFailure || req.destroyed) break;
							const ok = req.write(chunk.value);
							if (!ok && !handledFailure && !req.destroyed) {
								await new Promise<void>((onDrain) => {
									const done = () => {
										req.removeListener("drain", done);
										req.removeListener("close", done);
										req.removeListener("error", done);
										onDrain();
									};
									req.once("drain", done);
									req.once("close", done);
									req.once("error", done);
								});
							}
						}
						if (!handledFailure && !req.destroyed) {
							req.end();
						}
					} catch (error) {
						failRequest(
							new MachineTransportNetworkError(
								error instanceof Error
									? error.message
									: "Request body stream failed.",
								{ cause: error },
							),
						);
					} finally {
						if (bodyReader === reader) bodyReader = undefined;
					}
				})();
			}
		});
	};

	const transportFetch = async (
		input: string | URL,
		init?: MachineFetchInit,
	): Promise<Response> => {
		const initialUrl = input instanceof URL ? input : new URL(input);
		const requestClass: MachineRequestClass =
			init?.requestClass ?? "control-post";
		const redirect = init?.redirect ?? "error";
		const profile = resolveTimeoutProfile(
			requestClass,
			timeouts,
			hasCustomPullProfile,
			init?.waitMs,
			init?.timeoutOverride,
		);
		const callerSignal = init?.signal ?? undefined;
		let currentUrl = initialUrl;
		let currentMethod = (init?.method ?? "GET").toUpperCase();
		const headers = new Headers(init?.headers);
		let preparedBody = await prepareRequestBody(init?.body, headers);

		if (redirect !== "follow") {
			return executeSingle(
				currentUrl,
				currentMethod,
				headers,
				preparedBody,
				requestClass,
				profile,
				redirect,
				callerSignal,
			);
		}

		const startedAt = Date.now();
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			const elapsed = Date.now() - startedAt;
			const remainingTotalMs = Math.max(1, profile.totalMs - elapsed);
			const hopProfile: RequestTimeoutProfile = {
				connectMs: Math.min(profile.connectMs, remainingTotalMs),
				headersMs: Math.min(profile.headersMs, remainingTotalMs),
				...(profile.bodyIdleMs === undefined
					? {}
					: { bodyIdleMs: Math.min(profile.bodyIdleMs, remainingTotalMs) }),
				totalMs: remainingTotalMs,
			};
			const response = await executeSingle(
				currentUrl,
				currentMethod,
				headers,
				preparedBody,
				requestClass,
				hopProfile,
				"manual",
				callerSignal,
			);
			const location = response.headers.get("location");
			if (!isRedirectStatus(response.status) || location === null) {
				return response;
			}
			await response.body?.cancel().catch(() => {});
			if (hop === MAX_REDIRECTS) {
				throw new TypeError("Too many redirects.");
			}
			const nextUrl = new URL(location, currentUrl);
			if (nextUrl.origin !== currentUrl.origin) {
				headers.delete("authorization");
				headers.delete("cookie");
				headers.delete("proxy-authorization");
			}
			if (
				response.status === 303 ||
				((response.status === 301 || response.status === 302) &&
					currentMethod === "POST")
			) {
				currentMethod = "GET";
				preparedBody = { kind: "none" };
				headers.delete("content-length");
				headers.delete("content-type");
			}
			currentUrl = nextUrl;
		}
		throw new TypeError("Too many redirects.");
	};

	return Object.freeze({
		kind,
		fetch: transportFetch,
		resetPool,
		close,
	});
};

export const createFetchMachineTransport = (
	fetchImpl: typeof fetch,
	options?: FetchMachineTransportOptions,
): MachineTransport => {
	const timeouts = mergeTimeouts(options?.timeouts);
	const hasCustomPullProfile = options?.timeouts?.pull !== undefined;
	const onPoolReset = options?.onPoolReset;

	const resetPool = (reason: string) => {
		onPoolReset?.(reason);
	};

	const transportFetch = async (
		input: string | URL,
		init?: MachineFetchInit,
	): Promise<Response> => {
		const requestClass: MachineRequestClass =
			init?.requestClass ?? "control-post";
		const profile = resolveTimeoutProfile(
			requestClass,
			timeouts,
			hasCustomPullProfile,
			init?.waitMs,
			init?.timeoutOverride,
		);
		const callerSignal = init?.signal ?? undefined;
		if (callerSignal?.aborted) {
			throw abortReasonOf(callerSignal);
		}
		const timeoutSignal = AbortSignal.timeout(profile.totalMs);
		const combinedSignal =
			callerSignal !== undefined
				? AbortSignal.any([timeoutSignal, callerSignal])
				: timeoutSignal;

		const {
			requestClass: _requestClass,
			waitMs: _waitMs,
			timeoutOverride: _timeoutOverride,
			...standardInit
		} = init ?? {};

		try {
			return await fetchImpl(input, {
				...standardInit,
				redirect: standardInit.redirect ?? "error",
				signal: combinedSignal,
			});
		} catch (error) {
			if (callerSignal?.aborted) {
				throw error;
			}
			if (timeoutSignal.aborted) {
				resetPool(`timeout:total:${requestClass}`);
				throw new MachineTransportTimeoutError(
					"total",
					profile.totalMs,
					requestClass,
					{ cause: error },
				);
			}
			throw error;
		}
	};

	return Object.freeze({
		kind: "custom" as const,
		fetch: transportFetch,
		resetPool,
		close: async () => {},
	});
};
