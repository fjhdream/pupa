const phaseNames = [
	"readFeedFrame",
	"reduceRoom",
	"feedFlush",
	"reactCommit",
	"timelineLayout",
] as const;

export type PhaseName = (typeof phaseNames)[number];

export interface PhaseSummary {
	count: number;
	totalMs: number;
	maxMs: number;
	p50Ms: number;
	p95Ms: number;
}

export interface PerfSnapshot {
	bootMs: number;
	marks: Record<string, number>;
	measures: Record<string, number>;
	phases: Record<PhaseName, PhaseSummary>;
}

export interface PupaPerfHandle {
	snapshot: () => PerfSnapshot;
	reset: () => void;
	setDetailed: (detailed: boolean) => void;
	setDisabled: (disabled: boolean) => void;
}

declare global {
	interface Window {
		__pupaPerf?: PupaPerfHandle;
	}
}

interface PhaseBucket {
	count: number;
	totalMs: number;
	maxMs: number;
	/** The newest durations, written round and round. */
	readonly samples: Float64Array;
}

const ringCapacity = 256;
const phaseMeasureThresholdMs = 0.5;
const phaseMeasureClearEvery = 64;

// A room starts over, the page does not.
const bootNames: ReadonlySet<string> = new Set([
	"pupa:boot",
	"pupa:session-ready",
	"pupa:deliveries-ready",
	"pupa:boot-to-session",
	"pupa:session-to-deliveries",
]);

const initialBootMs = performance.now();
const marks = new Map<string, number>();
const measures = new Map<string, number>();
const buckets = new Map<PhaseName, PhaseBucket>();
let detailed = false;
let disabled = false;
let emittedPhaseMeasures = 0;

/** Also shows a number in the browser's profiler, where there is one. */
function profile(report: () => void) {
	try {
		report();
	} catch {
		// The numbers kept here do not depend on it.
	}
}

function clampDuration(raw: number) {
	return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function clearPhaseMeasures() {
	for (const name of phaseNames) {
		profile(() => performance.clearMeasures(`pupa:phase:${name}`));
	}
}

function summarizePhase(name: PhaseName): PhaseSummary {
	const { count, totalMs, maxMs, samples } = bucketOf(name);
	const sorted = samples.slice(0, count).sort();
	const percentile = (p: number) =>
		sorted[Math.ceil(p * sorted.length) - 1] ?? 0;
	return {
		count,
		totalMs,
		maxMs,
		p50Ms: percentile(0.5),
		p95Ms: percentile(0.95),
	};
}

function bucketOf(name: PhaseName) {
	const bucket = buckets.get(name) ?? {
		count: 0,
		totalMs: 0,
		maxMs: 0,
		samples: new Float64Array(ringCapacity),
	};
	buckets.set(name, bucket);
	return bucket;
}

export function perfNow() {
	return disabled ? 0 : performance.now();
}

export function setDetailed(value: boolean) {
	detailed = value;
}

export function setDisabled(value: boolean) {
	disabled = value;
}

export function mark(name: string) {
	if (disabled) return 0;
	const at = performance.now();
	marks.set(name, at);
	profile(() => performance.mark(name));
	return at;
}

export function measure(name: string, startMark: string, endMark?: string) {
	if (disabled) return undefined;
	const start = marks.get(startMark);
	const end = endMark === undefined ? performance.now() : marks.get(endMark);
	if (start === undefined || end === undefined) return undefined;
	const duration = clampDuration(end - start);
	measures.set(name, duration);
	profile(() => performance.measure(name, startMark, endMark));
	return duration;
}

export function recordPhase(
	phase: PhaseName,
	startMs: number,
	endMs = performance.now(),
) {
	if (disabled) return 0;
	const duration = clampDuration(endMs - startMs);
	const bucket = bucketOf(phase);
	bucket.samples[bucket.count % ringCapacity] = duration;
	bucket.count += 1;
	bucket.totalMs += duration;
	bucket.maxMs = Math.max(bucket.maxMs, duration);

	if (detailed || duration >= phaseMeasureThresholdMs) {
		profile(() => {
			performance.measure(`pupa:phase:${phase}`, {
				start: Math.max(0, startMs),
				duration,
			});
			emittedPhaseMeasures += 1;
			if (emittedPhaseMeasures % phaseMeasureClearEvery === 0) {
				clearPhaseMeasures();
			}
		});
	}
	return duration;
}

export function resetPerfPhases() {
	buckets.clear();
	emittedPhaseMeasures = 0;
	clearPhaseMeasures();
}

export function resetRoomPerf() {
	resetPerfPhases();
	for (const name of [...marks.keys(), ...measures.keys()]) {
		if (bootNames.has(name)) continue;
		marks.delete(name);
		measures.delete(name);
		profile(() => {
			performance.clearMarks(name);
			performance.clearMeasures(name);
		});
	}
}

export function snapshotPerf(): PerfSnapshot {
	return {
		bootMs: marks.get("pupa:boot") ?? initialBootMs,
		marks: Object.fromEntries(marks),
		measures: Object.fromEntries(measures),
		phases: Object.fromEntries(
			phaseNames.map((name) => [name, summarizePhase(name)]),
		) as Record<PhaseName, PhaseSummary>,
	};
}

export function installPerfHandle(): PupaPerfHandle {
	const handle: PupaPerfHandle = {
		snapshot: snapshotPerf,
		reset: resetPerfPhases,
		setDetailed,
		setDisabled,
	};
	const page = globalThis as typeof globalThis & {
		__pupaPerf?: PupaPerfHandle;
	};
	page.__pupaPerf = handle;
	return handle;
}
