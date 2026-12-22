import { newTraceId } from "../ids.ts";
import { redactDiagnosticBundle } from "./redact.ts";
import {
	createDiagnosticRingBuffer,
	type DiagnosticRingBuffer,
	type DiagnosticRingBufferOptions,
} from "./ring-buffer.ts";
import type {
	DiagnosticCaptureInput,
	DiagnosticCollectContext,
	DiagnosticContributor,
	DiagnosticContributorError,
	DiagnosticHub,
	DiagnosticRuntime,
	DiagnosticSurface,
	RedactionPolicy,
} from "./types.ts";

export type DiagnosticHubOptions = Readonly<{
	surface: DiagnosticSurface | (() => DiagnosticSurface);
	runtime: DiagnosticRuntime | (() => DiagnosticRuntime);
	defaultPolicy?: RedactionPolicy;
	ringBuffer?: DiagnosticRingBuffer | DiagnosticRingBufferOptions;
	defaultAsyncTimeoutMs?: number;
	clock?: () => string;
}>;

const defaultPolicy: RedactionPolicy = { identityMode: "strict" };

const errorReason = (err: unknown): string =>
	err instanceof Error
		? err.message
			? `${err.name}: ${err.message}`
			: err.name
		: String(err);

const runAsync = async (
	c: DiagnosticContributor,
	timeoutMs: number,
	context: DiagnosticCollectContext,
): Promise<
	| { ok: true; slice: Record<string, unknown> | undefined }
	| { ok: false; reason: string }
> => {
	const collect = c.collectAsync;
	if (!collect) return { ok: true, slice: undefined };
	const ac = new AbortController();
	let timedOut = false;
	const timer = setTimeout(
		() => {
			timedOut = true;
			ac.abort();
		},
		Math.max(1, Math.min(timeoutMs, c.timeoutMs ?? timeoutMs)),
	);
	try {
		const slice = await Promise.race([
			collect(ac.signal, context),
			new Promise<never>((_, rej) =>
				ac.signal.addEventListener("abort", () => rej(new Error("timeout")), {
					once: true,
				}),
			),
		]);
		return { ok: true, slice };
	} catch (err) {
		return { ok: false, reason: timedOut ? "timeout" : errorReason(err) };
	} finally {
		clearTimeout(timer);
	}
};

export const createDiagnosticHub = (
	options: DiagnosticHubOptions,
): DiagnosticHub => {
	const ring: DiagnosticRingBuffer =
		options.ringBuffer !== undefined && "record" in options.ringBuffer
			? options.ringBuffer
			: createDiagnosticRingBuffer(options.ringBuffer);
	const basePolicy = options.defaultPolicy ?? defaultPolicy;
	const defaultTimeout = options.defaultAsyncTimeoutMs ?? 800;
	const clock = options.clock ?? (() => new Date().toISOString());

	const registry: { order: number; c: DiagnosticContributor }[] = [];
	let regOrder = 0;

	const collectSync = (
		extraSlices?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
	) => {
		const contributors = [...registry]
			.sort((a, b) => b.c.priority - a.c.priority || a.order - b.order)
			.map((e) => e.c);
		const slices: Record<string, Readonly<Record<string, unknown>>> = {};
		const errors: DiagnosticContributorError[] = [];
		for (const c of contributors) {
			if (!c.collectSync) continue;
			try {
				const slice = c.collectSync();
				if (slice !== undefined) slices[c.id] = slice;
			} catch (err) {
				errors.push({ id: c.id, reason: errorReason(err) });
			}
		}
		if (extraSlices) Object.assign(slices, extraSlices);
		return { contributors, slices, errors };
	};

	const resolve = <T>(v: T | (() => T)): T =>
		typeof v === "function" ? (v as () => T)() : v;

	const assemble = (
		input: Omit<DiagnosticCaptureInput, "includeAsync" | "asyncTimeoutMs">,
		slices: Record<string, Readonly<Record<string, unknown>>>,
		errors: DiagnosticContributorError[],
	) => {
		const raw = {
			schemaVersion: "1.0" as const,
			generatedAt: clock(),
			redactionVersion: "pupa.redacted.v1" as const,
			surface: resolve(options.surface),
			runtime: resolve(options.runtime),
			causal: {
				...input.causal,
				traceId: input.causal?.traceId ?? newTraceId(),
			},
			fault: input.fault,
			slices,
			ringStats: ring.stats(),
			events: ring.snapshot(),
			...(errors.length > 0 ? { contributorErrors: errors } : {}),
		};
		return {
			raw,
			redacted: redactDiagnosticBundle(raw, input.policy ?? basePolicy),
		};
	};

	const capture: DiagnosticHub["capture"] = async (input) => {
		const { contributors, slices, errors } = collectSync(input.extraSlices);
		if (input.includeAsync !== false) {
			const asyncList = contributors.filter((c) => c.collectAsync);
			if (asyncList.length > 0) {
				const timeoutMs = input.asyncTimeoutMs ?? defaultTimeout;
				const context: DiagnosticCollectContext = { fault: input.fault };
				const settled = await Promise.all(
					asyncList.map(async (c) => ({
						id: c.id,
						res: await runAsync(c, timeoutMs, context),
					})),
				);
				for (const { id, res } of settled) {
					if (!res.ok) errors.push({ id, reason: res.reason });
					else if (res.slice !== undefined) {
						slices[id] = slices[id]
							? { ...slices[id], ...res.slice }
							: res.slice;
					}
				}
			}
		}
		return assemble(input, slices, errors);
	};

	return {
		registerContributor(contributor) {
			const entry = {
				order: ++regOrder,
				c: contributor as DiagnosticContributor,
			};
			registry.push(entry);
			return () => {
				const i = registry.indexOf(entry);
				if (i >= 0) registry.splice(i, 1);
			};
		},
		recordEvent(input) {
			try {
				ring.record(input);
			} catch {}
		},
		latestSilentAlert: (withinMs) => ring.latestSilentAlert(withinMs),
		ringStats: () => ring.stats(),
		clearEvents: () => ring.clear(),
		captureSync(input) {
			const { slices, errors } = collectSync(input.extraSlices);
			return assemble(input, slices, errors);
		},
		capture,
		async emit(sink, input, context) {
			const { redacted } = await capture(input);
			return sink.emit(redacted, context);
		},
	};
};
