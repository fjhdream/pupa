import http from "node:http";
import https from "node:https";
import type net from "node:net";

export type MachineRequestClass =
	| "heartbeat"
	| "heartbeat-retry"
	| "pull"
	| "hurry"
	| "control-post"
	| "sync-meta"
	| "blob-transfer";

export interface RequestTimeoutProfile {
	readonly connectMs: number;
	readonly headersMs: number;
	readonly bodyIdleMs?: number;
	readonly totalMs: number;
}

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

export type RequestBody =
	| { kind: "none" }
	| { kind: "buffer"; buffer: Buffer }
	| { kind: "stream"; stream: ReadableStream<Uint8Array> };

/** The pool one request takes its socket from. */
export interface RequestPool {
	readonly agent: http.Agent | https.Agent;
	/** True once a reset destroyed the sockets this request could have. */
	wasReset(): boolean;
	/** Destroys the pooled sockets. After one went silent, the others may be dead too. */
	evict(reason: string): void;
}

export interface SingleRequest {
	readonly url: URL;
	readonly method: string;
	readonly headers: Headers;
	readonly body: RequestBody;
	readonly requestClass: MachineRequestClass;
	readonly profile: RequestTimeoutProfile;
	readonly signal: AbortSignal | undefined;
	readonly pool: RequestPool;
}

const nullBodyStatuses = new Set([101, 204, 205, 304]);

function isRedirectStatus(status: number): boolean {
	return status >= 300 && status < 400 && status !== 304;
}

export function abortReasonOf(signal: AbortSignal): unknown {
	return (
		signal.reason ??
		new DOMException("The operation was aborted.", "AbortError")
	);
}

function toResponseHeaders(rawHeaders: readonly string[]): Headers {
	const headers = new Headers();
	for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
		const name = rawHeaders[i];
		const value = rawHeaders[i + 1];
		if (name === undefined || value === undefined) continue;
		headers.append(name, value);
	}
	return headers;
}

function toOutgoingHeaders({ headers, method, body }: SingleRequest) {
	const outgoing: Record<string, string> = {};
	headers.forEach((value, key) => {
		outgoing[key] = value;
	});
	if (headers.has("content-length")) return outgoing;
	if (body.kind === "buffer") {
		outgoing["content-length"] = String(body.buffer.byteLength);
	} else if (
		body.kind === "none" &&
		(method === "POST" || method === "PUT" || method === "PATCH") &&
		!headers.has("transfer-encoding")
	) {
		outgoing["content-length"] = "0";
	}
	return outgoing;
}

export async function prepareRequestBody(
	body: RequestInit["body"],
	headers: Headers,
): Promise<RequestBody> {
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
}

function createTimers() {
	const timers = new Map<string, NodeJS.Timeout>();
	function clear(name: string) {
		clearTimeout(timers.get(name));
		timers.delete(name);
	}
	function keep(name: string, timer: NodeJS.Timeout) {
		clear(name);
		timer.unref();
		timers.set(name, timer);
	}
	return {
		clear,
		clearAll: () => {
			for (const name of [...timers.keys()]) {
				clear(name);
			}
		},
		after: (name: string, ms: number, run: () => void) =>
			keep(name, setTimeout(run, ms)),
		every: (name: string, ms: number, run: () => void) =>
			keep(name, setInterval(run, ms)),
	};
}

/**
 * One HTTP request on a pooled socket. Resolves with the response once its
 * headers are in; the body then streams under the same timers and signal.
 */
export function sendRequest(request: SingleRequest): Promise<Response> {
	const { url, method, body, requestClass, profile, signal, pool } = request;
	const isHttps = url.protocol === "https:";

	return new Promise<Response>((resolve, reject) => {
		// waiting: no answer yet. answered: the caller has the response, and its
		// body is on the way. done: ended, failed or cancelled.
		let state: "waiting" | "answered" | "done" = "waiting";
		let response: http.IncomingMessage | undefined;
		let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
		let uploadReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		const timers = createTimers();

		const req = (isHttps ? https : http).request({
			protocol: url.protocol,
			// Node takes an IPv6 address without the brackets of the URL.
			hostname: url.hostname.replace(/^\[(.*)\]$/, "$1"),
			port: url.port !== "" ? Number(url.port) : isHttps ? 443 : 80,
			path: `${url.pathname}${url.search}`,
			method,
			headers: toOutgoingHeaders(request),
			agent: pool.agent,
		});

		function finish() {
			state = "done";
			timers.clearAll();
			signal?.removeEventListener("abort", onAbort);
		}

		function fail(error: unknown, evictReason?: string) {
			if (state === "done") return;
			const wasAnswered = state === "answered";
			finish();
			uploadReader?.cancel().catch(() => {
				// The request already failed for its own reason.
			});
			if (evictReason !== undefined) pool.evict(evictReason);
			req.destroy();
			response?.destroy();
			if (wasAnswered) {
				bodyController?.error(error);
			} else {
				reject(error);
			}
		}

		function failOnNetwork(message: string, cause?: unknown) {
			fail(
				new MachineTransportNetworkError(message, {
					cause,
					evictedByPoolReset: pool.wasReset(),
				}),
			);
		}

		function timeOut(phase: MachineTransportTimeoutPhase, ms: number) {
			fail(
				new MachineTransportTimeoutError(phase, ms, requestClass),
				// A request that never got a socket says nothing about the others.
				req.socket === null ? undefined : `timeout:${phase}:${requestClass}`,
			);
		}

		function failAfter(phase: MachineTransportTimeoutPhase, ms: number) {
			timers.after(phase, ms, () => timeOut(phase, ms));
		}

		function onAbort() {
			if (signal !== undefined) fail(abortReasonOf(signal));
		}

		function watchBody() {
			if (profile.bodyIdleMs !== undefined && state !== "done") {
				failAfter("body-idle", profile.bodyIdleMs);
			}
		}

		function watchUpload(socket: net.Socket) {
			const idleMs = profile.bodyIdleMs;
			if (
				body.kind === "none" ||
				idleMs === undefined ||
				req.writableFinished ||
				state !== "waiting"
			) {
				return;
			}
			let lastBytesWritten = socket.bytesWritten;
			let lastProgressAt = Date.now();
			const pollMs = Math.max(50, Math.min(1_000, Math.floor(idleMs / 4)));
			timers.every("upload-idle", pollMs, () => {
				if (socket.bytesWritten > lastBytesWritten) {
					lastBytesWritten = socket.bytesWritten;
					lastProgressAt = Date.now();
				} else if (Date.now() - lastProgressAt >= idleMs) {
					timeOut("body-idle", idleMs);
				}
			});
		}

		function streamOf(res: http.IncomingMessage): ReadableStream<Uint8Array> {
			return new ReadableStream<Uint8Array>(
				{
					start(controller) {
						bodyController = controller;
						watchBody();
						res.on("data", (chunk: Buffer) => {
							if (state === "done") return;
							controller.enqueue(
								new Uint8Array(
									chunk.buffer,
									chunk.byteOffset,
									chunk.byteLength,
								),
							);
							if (
								controller.desiredSize !== null &&
								controller.desiredSize > 0
							) {
								watchBody();
								return;
							}
							// The reader is slow, not the server.
							timers.clear("body-idle");
							res.pause();
						});
						function complete() {
							if (state === "done") return;
							finish();
							controller.close();
						}
						res.once("end", complete);
						res.on("error", (error) =>
							failOnNetwork(error.message || "Response stream error.", error),
						);
						res.once("close", () => {
							if (res.complete) {
								complete();
							} else {
								failOnNetwork("Response stream closed before completion.");
							}
						});
					},
					pull() {
						if (state === "done" || !res.isPaused()) return;
						watchBody();
						res.resume();
					},
					cancel() {
						if (state === "done") return;
						finish();
						res.destroy();
						req.destroy();
					},
				},
				new CountQueuingStrategy({ highWaterMark: 4 }),
			);
		}

		function onResponse(res: http.IncomingMessage) {
			response = res;
			for (const name of ["connect", "upload-idle", "headers"]) {
				timers.clear(name);
			}
			// Without a listener, an error on a body nobody reads would be thrown.
			res.on("error", () => {});
			if (state === "done") {
				res.destroy();
				return;
			}
			const status = res.statusCode ?? 200;
			if (isRedirectStatus(status)) {
				fail(
					new TypeError("Redirect is not allowed", {
						cause: new Error("unexpected redirect"),
					}),
				);
				return;
			}
			state = "answered";
			const init = {
				status,
				statusText: res.statusMessage ?? "",
				headers: toResponseHeaders(res.rawHeaders),
			};
			const hasNoBody = nullBodyStatuses.has(status) || method === "HEAD";
			if (hasNoBody || res.headers["content-length"] === "0") {
				res.once("end", finish);
				res.once("close", finish);
				res.resume();
				resolve(new Response(hasNoBody ? null : new Uint8Array(0), init));
				return;
			}
			resolve(new Response(streamOf(res), init));
		}

		async function upload(stream: ReadableStream<Uint8Array>) {
			const reader = stream.getReader();
			uploadReader = reader;
			try {
				while (!req.destroyed) {
					const chunk = await reader.read();
					if (chunk.done || req.destroyed) break;
					if (!req.write(chunk.value) && !req.destroyed) {
						await new Promise<void>((goOn) => {
							const events = ["drain", "close", "error"];
							function done() {
								for (const event of events) {
									req.removeListener(event, done);
								}
								goOn();
							}
							for (const event of events) {
								req.once(event, done);
							}
						});
					}
				}
				if (!req.destroyed) req.end();
			} catch (error) {
				fail(
					new MachineTransportNetworkError(
						error instanceof Error
							? error.message
							: "Request body stream failed.",
						{ cause: error },
					),
				);
				// The answer may be in already, with the request still half sent.
				req.destroy();
			}
		}

		signal?.addEventListener("abort", onAbort, { once: true });
		failAfter("total", profile.totalMs);
		req.once("finish", () => {
			timers.clear("upload-idle");
			if (state === "waiting") failAfter("headers", profile.headersMs);
		});
		req.on("socket", (socket: net.Socket) => {
			if (state !== "waiting") return;
			if (!socket.connecting) {
				watchUpload(socket);
				return;
			}
			failAfter("connect", profile.connectMs);
			const connectEvent = isHttps ? "secureConnect" : "connect";
			function onConnected() {
				timers.clear("connect");
				watchUpload(socket);
			}
			socket.once(connectEvent, onConnected);
			socket.once("close", () => {
				socket.removeListener(connectEvent, onConnected);
			});
		});
		req.on("error", (error) =>
			failOnNetwork(error.message || "Network request failed.", error),
		);
		req.on("response", onResponse);

		switch (body.kind) {
			case "none":
				req.end();
				break;
			case "buffer":
				req.end(body.buffer);
				break;
			case "stream":
				void upload(body.stream);
				break;
			default: {
				const _exhaustive: never = body;
				return _exhaustive;
			}
		}
	});
}
