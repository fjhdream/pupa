export type PhaseName =
	| "readFeedFrame"
	| "reduceRoom"
	| "feedFlush"
	| "reactCommit"
	| "timelineLayout";

export type PhaseSummary = {
	count: number;
	totalMs: number;
	maxMs: number;
	p50Ms: number;
	p95Ms: number;
};

export type PerfSnapshot = {
	bootMs: number;
	marks: Record<string, number>;
	measures: Record<string, number>;
	phases: Record<PhaseName, PhaseSummary>;
};

export type PupaPerfHandle = {
	snapshot: () => PerfSnapshot;
	reset: () => void;
	setDetailed: (detailed: boolean) => void;
	setDisabled: (disabled: boolean) => void;
};

declare global {
	interface Window {
		__pupaPerf?: PupaPerfHandle;
	}
}

type PerfGlobal = typeof globalThis & {
	__pupaPerf?: PupaPerfHandle;
};

type UserTimingApi = {
	now?: () => number;
	mark?: (name: string) => unknown;
	measure?: (
		name: string,
		startOrOptions?: string | { start?: number; duration?: number },
		endMark?: string,
	) => unknown;
	clearMarks?: (name?: string) => void;
	clearMeasures?: (name?: string) => void;
};

type PhaseBucket = {
	count: number;
	totalMs: number;
	maxMs: number;
	samples: Float64Array;
	cursor: number;
	filled: number;
};

const PHASE_NAMES: readonly PhaseName[] = [
	"readFeedFrame",
	"reduceRoom",
	"feedFlush",
	"reactCommit",
	"timelineLayout",
];

const RING_CAPACITY = 256;
const PHASE_MEASURE_THRESHOLD_MS = 0.5;
const PHASE_MEASURE_CLEAR_EVERY = 64;

const BOOT_MARKS: ReadonlySet<string> = new Set([
	"pupa:boot",
	"pupa:session-ready",
	"pupa:deliveries-ready",
]);

const BOOT_MEASURES: ReadonlySet<string> = new Set([
	"pupa:boot-to-session",
	"pupa:session-to-deliveries",
]);

const perfApi = (): UserTimingApi | undefined => {
	const value: unknown = Reflect.get(globalThis, "performance");
	return typeof value === "object" && value !== null
		? (value as UserTimingApi)
		: undefined;
};

const now = (): number => {
	const perf = perfApi();
	return typeof perf?.now === "function" ? perf.now() : Date.now();
};

const makeBucket = (): PhaseBucket => ({
	count: 0,
	totalMs: 0,
	maxMs: 0,
	samples: new Float64Array(RING_CAPACITY),
	cursor: 0,
	filled: 0,
});

const buckets: Record<PhaseName, PhaseBucket> = {
	readFeedFrame: makeBucket(),
	reduceRoom: makeBucket(),
	feedFlush: makeBucket(),
	reactCommit: makeBucket(),
	timelineLayout: makeBucket(),
};

const initialBootMs = now();
const marks = new Map<string, number>();
const measures = new Map<string, number>();
let detailed = false;
let disabled = false;
let emittedPhaseMeasures = 0;

const clampDuration = (raw: number): number =>
	Number.isFinite(raw) && raw > 0 ? raw : 0;

const clearPhaseMeasures = (perf: UserTimingApi | undefined): void => {
	if (perf === undefined || typeof perf.clearMeasures !== "function") return;
	for (const name of PHASE_NAMES) {
		try {
			perf.clearMeasures(`pupa:phase:${name}`);
		} catch {}
	}
};

const percentile = (sorted: Float64Array, p: number): number => {
	const n = sorted.length;
	if (n === 0) return 0;
	const index = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
	return sorted[index] ?? 0;
};

const summarizeBucket = (bucket: PhaseBucket): PhaseSummary => {
	if (bucket.filled === 0) {
		return { count: 0, totalMs: 0, maxMs: 0, p50Ms: 0, p95Ms: 0 };
	}
	const sorted = bucket.samples.slice(0, bucket.filled).sort();
	return {
		count: bucket.count,
		totalMs: bucket.totalMs,
		maxMs: bucket.maxMs,
		p50Ms: percentile(sorted, 0.5),
		p95Ms: percentile(sorted, 0.95),
	};
};

export const perfNow = (): number => (disabled ? 0 : now());

export const setDetailed = (value: boolean): void => {
	detailed = value;
};

export const setDisabled = (value: boolean): void => {
	disabled = value;
};

export const mark = (name: string): number => {
	if (disabled) return 0;
	const at = now();
	marks.set(name, at);
	const perf = perfApi();
	if (perf !== undefined && typeof perf.mark === "function") {
		try {
			perf.mark(name);
		} catch {}
	}
	return at;
};

export const measure = (
	name: string,
	startMark: string,
	endMark?: string,
): number | undefined => {
	if (disabled) return undefined;
	const start = marks.get(startMark);
	if (start === undefined) return undefined;
	const end = endMark === undefined ? now() : marks.get(endMark);
	if (end === undefined) return undefined;
	const duration = clampDuration(end - start);
	measures.set(name, duration);
	const perf = perfApi();
	if (perf !== undefined && typeof perf.measure === "function") {
		try {
			if (endMark === undefined) perf.measure(name, startMark);
			else perf.measure(name, startMark, endMark);
		} catch {}
	}
	return duration;
};

export const recordPhase = (
	phase: PhaseName,
	startMs: number,
	endMs?: number,
): number => {
	if (disabled) return 0;
	const dur = clampDuration((endMs ?? now()) - startMs);
	const bucket = buckets[phase];
	bucket.count += 1;
	bucket.totalMs += dur;
	if (dur > bucket.maxMs) bucket.maxMs = dur;
	bucket.samples[bucket.cursor] = dur;
	bucket.cursor = (bucket.cursor + 1) % RING_CAPACITY;
	if (bucket.filled < RING_CAPACITY) bucket.filled += 1;

	if (detailed || dur >= PHASE_MEASURE_THRESHOLD_MS) {
		const perf = perfApi();
		if (perf !== undefined && typeof perf.measure === "function") {
			try {
				perf.measure(`pupa:phase:${phase}`, {
					start: Math.max(0, startMs),
					duration: dur,
				});
				emittedPhaseMeasures += 1;
				if (emittedPhaseMeasures % PHASE_MEASURE_CLEAR_EVERY === 0) {
					clearPhaseMeasures(perf);
				}
			} catch {}
		}
	}
	return dur;
};

export const resetPerfPhases = (): void => {
	for (const name of PHASE_NAMES) {
		const bucket = buckets[name];
		bucket.count = 0;
		bucket.totalMs = 0;
		bucket.maxMs = 0;
		bucket.cursor = 0;
		bucket.filled = 0;
	}
	emittedPhaseMeasures = 0;
	clearPhaseMeasures(perfApi());
};

export const resetRoomPerf = (): void => {
	resetPerfPhases();
	const perf = perfApi();
	for (const name of [...marks.keys()]) {
		if (BOOT_MARKS.has(name)) continue;
		marks.delete(name);
		if (perf !== undefined && typeof perf.clearMarks === "function") {
			try {
				perf.clearMarks(name);
			} catch {}
		}
	}
	for (const name of [...measures.keys()]) {
		if (BOOT_MEASURES.has(name)) continue;
		measures.delete(name);
		if (perf !== undefined && typeof perf.clearMeasures === "function") {
			try {
				perf.clearMeasures(name);
			} catch {}
		}
	}
};

export const snapshotPerf = (): PerfSnapshot => ({
	bootMs: marks.get("pupa:boot") ?? initialBootMs,
	marks: Object.fromEntries(marks),
	measures: Object.fromEntries(measures),
	phases: {
		readFeedFrame: summarizeBucket(buckets.readFeedFrame),
		reduceRoom: summarizeBucket(buckets.reduceRoom),
		feedFlush: summarizeBucket(buckets.feedFlush),
		reactCommit: summarizeBucket(buckets.reactCommit),
		timelineLayout: summarizeBucket(buckets.timelineLayout),
	},
});

export const installPerfHandle = (): PupaPerfHandle => {
	const handle: PupaPerfHandle = {
		snapshot: snapshotPerf,
		reset: resetPerfPhases,
		setDetailed,
		setDisabled,
	};
	(globalThis as PerfGlobal).__pupaPerf = handle;
	return handle;
};
