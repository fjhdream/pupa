import { newId } from "../ids.ts";
import { redactDiagnosticBundle } from "./redact.ts";
import {
	createDiagnosticRingBuffer,
	type DiagnosticRingBuffer,
	type DiagnosticRingBufferOptions,
} from "./ring-buffer.ts";
import type {
	CausalContext,
	DiagnosticBundle,
	DiagnosticCaptureInput,
	DiagnosticCaptureResult,
	DiagnosticContributor,
	DiagnosticContributorError,
	DiagnosticEventInput,
	DiagnosticHub,
	DiagnosticRuntime,
	DiagnosticSink,
	DiagnosticSurface,
	RedactionPolicy,
	SinkEmitResult,
} from "./types.ts";

export type DiagnosticHubOptions = Readonly<{
	surface: DiagnosticSurface;
	runtime: DiagnosticRuntime | (() => DiagnosticRuntime);
	defaultPolicy?: RedactionPolicy;
	ringBuffer?: DiagnosticRingBuffer | DiagnosticRingBufferOptions;
	defaultAsyncTimeoutMs?: number;
	clock?: () => string;
}>;

const DEFAULT_ASYNC_TIMEOUT_MS = 800;
const defaultPolicy: RedactionPolicy = { identityMode: "strict" };

type RegisteredContributor = {
	token: symbol;
	order: number;
	contributor: DiagnosticContributor;
};

const isRingBuffer = (
	value: DiagnosticRingBuffer | DiagnosticRingBufferOptions | undefined,
): value is DiagnosticRingBuffer =>
	value !== undefined &&
	typeof (value as DiagnosticRingBuffer).record === "function";

const errorReason = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message ? `${error.name}: ${error.message}` : error.name;
	}
	return String(error);
};

const runAsyncContributor = async (
	contributor: DiagnosticContributor,
	timeoutMs: number,
): Promise<
	| { ok: true; slice: Record<string, unknown> | undefined }
	| { ok: false; reason: string }
> => {
	if (contributor.collectAsync === undefined) {
		return { ok: true, slice: undefined };
	}
	const controller = new AbortController();
	let timedOut = false;
	const effectiveMs = Math.max(
		1,
		Math.min(timeoutMs, contributor.timeoutMs ?? timeoutMs),
	);
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, effectiveMs);

	try {
		const slice = await Promise.race([
			contributor.collectAsync(controller.signal),
			new Promise<never>((_, reject) => {
				controller.signal.addEventListener(
					"abort",
					() => reject(new Error("timeout")),
					{ once: true },
				);
			}),
		]);
		return { ok: true, slice };
	} catch (error) {
		return { ok: false, reason: timedOut ? "timeout" : errorReason(error) };
	} finally {
		clearTimeout(timer);
	}
};

export const createDiagnosticHub = (
	options: DiagnosticHubOptions,
): DiagnosticHub => {
	const ring: DiagnosticRingBuffer = isRingBuffer(options.ringBuffer)
		? options.ringBuffer
		: createDiagnosticRingBuffer(options.ringBuffer);
	const basePolicy = options.defaultPolicy ?? defaultPolicy;
	const defaultAsyncTimeoutMs =
		options.defaultAsyncTimeoutMs ?? DEFAULT_ASYNC_TIMEOUT_MS;
	const clock = options.clock ?? (() => new Date().toISOString());

	const registry: RegisteredContributor[] = [];
	let regOrder = 0;

	const sortedContributors = (): DiagnosticContributor[] =>
		[...registry]
			.sort(
				(a, b) =>
					b.contributor.priority - a.contributor.priority || a.order - b.order,
			)
			.map((entry) => entry.contributor);

	const registerContributor = <
		TSlice extends Record<string, unknown> = Record<string, unknown>,
	>(
		contributor: DiagnosticContributor<TSlice>,
	): (() => void) => {
		const token = Symbol(contributor.id);
		regOrder += 1;
		registry.push({
			token,
			order: regOrder,
			contributor: contributor as DiagnosticContributor,
		});
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			const idx = registry.findIndex((entry) => entry.token === token);
			if (idx >= 0) registry.splice(idx, 1);
		};
	};

	const recordEvent = (input: DiagnosticEventInput): void => {
		try {
			ring.record(input);
		} catch {}
	};

	const resolveRuntime = (): DiagnosticRuntime =>
		typeof options.runtime === "function" ? options.runtime() : options.runtime;

	const collectSyncSlices = (
		contributors: readonly DiagnosticContributor[],
		extraSlices?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
	): {
		slices: Record<string, Readonly<Record<string, unknown>>>;
		errors: DiagnosticContributorError[];
	} => {
		const slices: Record<string, Readonly<Record<string, unknown>>> = {};
		const errors: DiagnosticContributorError[] = [];

		for (const contributor of contributors) {
			if (contributor.collectSync === undefined) continue;
			try {
				const slice = contributor.collectSync();
				if (slice !== undefined) slices[contributor.id] = slice;
			} catch (error) {
				errors.push({ id: contributor.id, reason: errorReason(error) });
			}
		}

		if (extraSlices !== undefined) {
			for (const [id, slice] of Object.entries(extraSlices)) {
				slices[id] = slice;
			}
		}

		return { slices, errors };
	};

	const assemble = (
		input: Omit<DiagnosticCaptureInput, "includeAsync" | "asyncTimeoutMs">,
		slices: Record<string, Readonly<Record<string, unknown>>>,
		errors: DiagnosticContributorError[],
	): DiagnosticCaptureResult => {
		const causal: CausalContext = {
			...input.causal,
			traceId: input.causal?.traceId ?? newId.trace(),
		};
		const raw: DiagnosticBundle = {
			schemaVersion: "1.0",
			generatedAt: clock(),
			redactionVersion: "pupa.redacted.v1",
			surface: options.surface,
			runtime: resolveRuntime(),
			causal,
			fault: input.fault,
			slices,
			ringStats: ring.stats(),
			events: ring.snapshot(),
			...(errors.length > 0 ? { contributorErrors: errors } : {}),
		};
		const redacted = redactDiagnosticBundle(raw, input.policy ?? basePolicy);
		return { raw, redacted };
	};

	const captureSync: DiagnosticHub["captureSync"] = (input) => {
		const contributors = sortedContributors();
		const { slices, errors } = collectSyncSlices(
			contributors,
			input.extraSlices,
		);
		return assemble(input, slices, errors);
	};

	const capture: DiagnosticHub["capture"] = async (input) => {
		const contributors = sortedContributors();
		const { slices, errors } = collectSyncSlices(
			contributors,
			input.extraSlices,
		);

		if (input.includeAsync !== false) {
			const asyncContributors = contributors.filter(
				(c) => c.collectAsync !== undefined,
			);
			if (asyncContributors.length > 0) {
				const timeoutMs = input.asyncTimeoutMs ?? defaultAsyncTimeoutMs;
				const settled = await Promise.all(
					asyncContributors.map(async (contributor) => ({
						id: contributor.id,
						result: await runAsyncContributor(contributor, timeoutMs),
					})),
				);
				for (const { id, result } of settled) {
					if (!result.ok) {
						errors.push({ id, reason: result.reason });
					} else if (result.slice !== undefined) {
						const existing = slices[id];
						slices[id] =
							existing !== undefined
								? { ...existing, ...result.slice }
								: result.slice;
					}
				}
			}
		}

		return assemble(input, slices, errors);
	};

	const emit = async <TContext = void>(
		sink: DiagnosticSink<TContext>,
		input: DiagnosticCaptureInput,
		context?: TContext,
	): Promise<SinkEmitResult> => {
		const { redacted } = await capture(input);
		return sink.emit(redacted, context);
	};

	return {
		registerContributor,
		recordEvent,
		latestSilentAlert: (withinMs) => ring.latestSilentAlert(withinMs),
		ringStats: () => ring.stats(),
		clearEvents: () => ring.clear(),
		captureSync,
		capture,
		emit,
	};
};
