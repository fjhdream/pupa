import http from "node:http";
import https from "node:https";
import {
	abortReasonOf,
	type MachineRequestClass,
	MachineTransportNetworkError,
	MachineTransportTimeoutError,
	prepareRequestBody,
	type RequestTimeoutProfile,
	sendRequest,
} from "./transport-request.ts";

export {
	type MachineRequestClass,
	MachineTransportNetworkError,
	MachineTransportTimeoutError,
	type MachineTransportTimeoutPhase,
	type RequestTimeoutProfile,
} from "./transport-request.ts";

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

export interface MachineFetchInit extends Omit<RequestInit, "redirect"> {
	requestClass?: MachineRequestClass;
	waitMs?: number;
	timeoutOverride?: Partial<RequestTimeoutProfile>;
	/** The only choice: the machine's token goes to the server it was made for. */
	redirect?: "error";
}

export interface MachineTransport {
	readonly kind: "http-pool" | "custom";
	fetch(input: string | URL, init?: MachineFetchInit): Promise<Response>;
	resetPool(reason: string): void;
	close(): Promise<void>;
}

export interface FetchMachineTransportOptions {
	readonly timeouts?: Partial<MachineTimeoutTable>;
	readonly onPoolReset?: (reason: string) => void;
}

export interface PooledMachineTransportOptions
	extends FetchMachineTransportOptions {
	readonly keepAliveTimeoutMs?: number;
	readonly maxSockets?: number;
}

export function isRedirectTransportError(error: unknown): boolean {
	if (!(error instanceof TypeError)) return false;
	if (/redirect/i.test(error.message)) return true;
	const cause = error.cause;
	return cause instanceof Error && /redirect/i.test(cause.message);
}

export function isRetryableTransportError(error: unknown): boolean {
	if (error instanceof MachineTransportTimeoutError) return error.retryable;
	if (error instanceof MachineTransportNetworkError) return error.retryable;
	if (error instanceof TypeError) return true;
	return error instanceof DOMException && error.name === "TimeoutError";
}

/** Finds the time limits of each request from the table and what it asks for. */
function createTimeouts(overrides: Partial<MachineTimeoutTable> | undefined) {
	const table = { ...defaultMachineTimeouts, ...overrides };
	return (
		requestClass: MachineRequestClass,
		{ waitMs, timeoutOverride }: MachineFetchInit = {},
	): RequestTimeoutProfile => ({
		...table[requestClass],
		// The server holds a pull open for as long as it was asked to.
		...(requestClass === "pull" &&
		waitMs !== undefined &&
		Number.isFinite(waitMs) &&
		waitMs >= 0 &&
		overrides?.pull === undefined
			? { headersMs: waitMs + 4_000, totalMs: waitMs + 5_000 }
			: {}),
		...timeoutOverride,
	});
}

type TransportLane = "control" | "data";

function laneOf(requestClass: MachineRequestClass): TransportLane {
	return requestClass === "blob-transfer" ? "data" : "control";
}

/** The keep-alive sockets of one lane, replaced as a whole on a reset. */
function createLane(maxSockets: number, keepAliveTimeoutMs?: number) {
	function makeAgents() {
		const options: http.AgentOptions = {
			keepAlive: true,
			keepAliveMsecs: 1_000,
			maxSockets,
			...(keepAliveTimeoutMs === undefined
				? {}
				: { timeout: keepAliveTimeoutMs }),
		};
		return { http: new http.Agent(options), https: new https.Agent(options) };
	}
	function destroy() {
		agents.http.destroy();
		agents.https.destroy();
	}
	let agents = makeAgents();
	return {
		agents: () => agents,
		reset: () => {
			destroy();
			agents = makeAgents();
		},
		destroy,
	};
}

export function createPooledMachineTransport({
	timeouts,
	maxSockets = 16,
	keepAliveTimeoutMs,
	onPoolReset,
}: PooledMachineTransportOptions = {}): MachineTransport {
	const timeoutsOf = createTimeouts(timeouts);
	const lanes = {
		control: createLane(Math.max(4, maxSockets), keepAliveTimeoutMs),
		data: createLane(maxSockets, keepAliveTimeoutMs),
	};
	let closed = false;

	function reset(targets: readonly TransportLane[], reason: string) {
		if (closed) return;
		for (const target of targets) {
			lanes[target].reset();
		}
		onPoolReset?.(reason);
	}

	async function pooledFetch(
		input: string | URL,
		init: MachineFetchInit = {},
	): Promise<Response> {
		const url = input instanceof URL ? input : new URL(input);
		const requestClass = init.requestClass ?? "control-post";
		const headers = new Headers(init.headers);
		const body = await prepareRequestBody(init.body, headers);
		const signal = init.signal ?? undefined;
		if (closed) {
			throw new MachineTransportNetworkError("Machine transport is closed.");
		}
		if (signal?.aborted) {
			throw abortReasonOf(signal);
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			throw new TypeError(`Unsupported protocol: ${url.protocol}`);
		}
		const target = laneOf(requestClass);
		const agents = lanes[target].agents();
		const wasReset = () => !closed && lanes[target].agents() !== agents;
		return sendRequest({
			url,
			method: (init.method ?? "GET").toUpperCase(),
			headers,
			body,
			requestClass,
			profile: timeoutsOf(requestClass, init),
			signal,
			pool: {
				agent: url.protocol === "https:" ? agents.https : agents.http,
				wasReset,
				evict: (reason) => {
					if (wasReset()) return;
					reset(target === "control" ? ["control", "data"] : ["data"], reason);
				},
			},
		});
	}

	return Object.freeze({
		kind: "http-pool" as const,
		fetch: pooledFetch,
		resetPool: (reason: string) => reset(["control", "data"], reason),
		close: async () => {
			closed = true;
			lanes.control.destroy();
			lanes.data.destroy();
		},
	});
}

export function createFetchMachineTransport(
	fetchImpl: typeof fetch,
	{ timeouts, onPoolReset }: FetchMachineTransportOptions = {},
): MachineTransport {
	const timeoutsOf = createTimeouts(timeouts);

	async function wrappedFetch(
		input: string | URL,
		init: MachineFetchInit = {},
	): Promise<Response> {
		const {
			requestClass = "control-post",
			waitMs: _waitMs,
			timeoutOverride: _timeoutOverride,
			...standardInit
		} = init;
		const { totalMs } = timeoutsOf(requestClass, init);
		const callerSignal = init.signal ?? undefined;
		if (callerSignal?.aborted) {
			throw abortReasonOf(callerSignal);
		}
		const timeoutSignal = AbortSignal.timeout(totalMs);
		try {
			return await fetchImpl(input, {
				...standardInit,
				redirect: "error",
				signal:
					callerSignal === undefined
						? timeoutSignal
						: AbortSignal.any([timeoutSignal, callerSignal]),
			});
		} catch (error) {
			if (callerSignal?.aborted || !timeoutSignal.aborted) throw error;
			onPoolReset?.(`timeout:total:${requestClass}`);
			throw new MachineTransportTimeoutError("total", totalMs, requestClass, {
				cause: error,
			});
		}
	}

	return Object.freeze({
		kind: "custom" as const,
		fetch: wrappedFetch,
		resetPool: (reason: string) => onPoolReset?.(reason),
		close: async () => {},
	});
}
