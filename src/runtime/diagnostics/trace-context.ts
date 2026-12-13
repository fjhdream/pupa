import { AsyncLocalStorage } from "node:async_hooks";
import {
	newId,
	type RequestId,
	TraceId,
} from "../../../packages/contract/src/ids.ts";

export type ServerTraceContext = Readonly<{
	traceId: TraceId;
	requestId: RequestId;
	route?: string;
	method?: string;
}>;

export type RequestTraceMeta = Readonly<{
	route?: string;
	method?: string;
	incomingTraceId?: string;
}>;

export type DiagnosticIdentityMode = "strict" | "internal-team";

const traceAls = new AsyncLocalStorage<ServerTraceContext>();
const requestTraceMap = new WeakMap<Request, ServerTraceContext>();

export const parseIncomingTraceId = (raw: string | undefined): TraceId => {
	const parsed = TraceId.safeParse(raw);
	return parsed.success ? parsed.data : newId.trace();
};

export const runWithRequestTrace = <T>(
	req: Request,
	meta: RequestTraceMeta,
	fn: (ctx: ServerTraceContext) => Promise<T>,
): Promise<T> => {
	const ctx: ServerTraceContext = {
		traceId: parseIncomingTraceId(meta.incomingTraceId),
		requestId: newId.request(),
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

export const runWithExplicitTrace = <T>(traceId: TraceId, fn: () => T): T =>
	traceAls.run({ traceId, requestId: newId.request() }, fn);

export const diagnosticIdentityModeFromEnv = (
	env: NodeJS.ProcessEnv = process.env,
): DiagnosticIdentityMode =>
	env.PUPA_DIAG_IDENTITY_MODE?.trim().toLowerCase() === "internal-team"
		? "internal-team"
		: "strict";
