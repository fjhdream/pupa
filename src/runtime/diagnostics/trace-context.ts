import { AsyncLocalStorage } from "node:async_hooks";
import {
	parseEdgeRequestId,
	parseOtelTraceId,
} from "../../../packages/contract/src/diagnostics/index.ts";
import {
	newId,
	type RequestId,
	TraceId,
} from "../../../packages/contract/src/ids.ts";

export type ActiveOtelContext = Readonly<{
	traceId: string;
	spanId: string;
}>;

export type ServerTraceContext = Readonly<{
	traceId: TraceId;
	requestId: RequestId;
	otelTraceId?: string;
	edgeRequestId?: string;
	route?: string;
	method?: string;
}>;

export type RequestTraceMeta = Readonly<{
	route?: string;
	method?: string;
	incomingTraceId?: string;
	otelTraceId?: string;
	edgeRequestId?: string;
}>;

export type DiagnosticIdentityMode = "strict" | "internal-team";

const traceAls = new AsyncLocalStorage<ServerTraceContext>();
const requestTraceMap = new WeakMap<Request, ServerTraceContext>();
let otelContextReader: (() => ActiveOtelContext | undefined) | undefined;

export function registerOtelContextReader(
	reader: (() => ActiveOtelContext | undefined) | undefined,
): void {
	otelContextReader = reader;
}

export function currentOtelContext(): ActiveOtelContext | undefined {
	try {
		return otelContextReader?.();
	} catch {
		return undefined;
	}
}

export const parseIncomingTraceId = (raw: string | undefined): TraceId => {
	const parsed = TraceId.safeParse(raw);
	return parsed.success ? parsed.data : newId.trace();
};

export const runWithRequestTrace = <T>(
	req: Request,
	meta: RequestTraceMeta,
	fn: (ctx: ServerTraceContext) => Promise<T>,
): Promise<T> => {
	const otelTraceId =
		parseOtelTraceId(meta.otelTraceId) ??
		parseOtelTraceId(currentOtelContext()?.traceId);
	const edgeRequestId = parseEdgeRequestId(meta.edgeRequestId);
	const ctx: ServerTraceContext = {
		traceId: parseIncomingTraceId(meta.incomingTraceId),
		requestId: newId.request(),
		...(otelTraceId === undefined ? {} : { otelTraceId }),
		...(edgeRequestId === undefined ? {} : { edgeRequestId }),
		...(meta.route === undefined ? {} : { route: meta.route }),
		...(meta.method === undefined ? {} : { method: meta.method }),
	};
	requestTraceMap.set(req, ctx);
	return traceAls.run(ctx, () => fn(ctx));
};

export const currentTraceContext = (
	req?: Request,
): ServerTraceContext | undefined =>
	traceAls.getStore() ??
	(req === undefined ? undefined : requestTraceMap.get(req));

export const bindTraceSnapshot = <Fn extends (...args: never[]) => unknown>(
	fn: Fn,
): Fn => {
	const runInSnapshot = AsyncLocalStorage.snapshot();
	return ((...args: Parameters<Fn>) =>
		runInSnapshot(
			fn as (...a: Parameters<Fn>) => ReturnType<Fn>,
			...args,
		)) as Fn;
};

export const runWithExplicitTrace = <T>(traceId: TraceId, fn: () => T): T => {
	const otelTraceId = parseOtelTraceId(currentOtelContext()?.traceId);
	return traceAls.run(
		{
			traceId,
			requestId: newId.request(),
			...(otelTraceId === undefined ? {} : { otelTraceId }),
		},
		fn,
	);
};

export const diagnosticIdentityModeFromEnv = (
	env: NodeJS.ProcessEnv = process.env,
): DiagnosticIdentityMode =>
	env.PUPA_DIAG_IDENTITY_MODE?.trim().toLowerCase() === "internal-team"
		? "internal-team"
		: "strict";
