import type {
	DiagnosticEventInput,
	DiagnosticEventRecord,
	DiagnosticRingStats,
} from "./types.ts";

export type DiagnosticRingBufferOptions = Readonly<{
	alertCapacity?: number;
	routineCapacity?: number;
	rateWindowMs?: number;
	now?: () => number;
	clock?: () => string;
}>;

export type DiagnosticRingBuffer = Readonly<{
	record: (input: DiagnosticEventInput) => void;
	stats: () => DiagnosticRingStats;
	snapshot: () => readonly DiagnosticEventRecord[];
	latestSilentAlert: (withinMs?: number) => DiagnosticEventRecord | undefined;
	clear: () => void;
}>;

type Entry = {
	id: number;
	key: string;
	winMs: number;
	record: DiagnosticEventRecord;
};

const defaultNow = (): number =>
	typeof performance !== "undefined" ? performance.now() : Date.now();
const defaultClock = (): string => new Date().toISOString();

export const createDiagnosticRingBuffer = (
	options: DiagnosticRingBufferOptions = {},
): DiagnosticRingBuffer => {
	const alertCap = Math.max(0, Math.floor(options.alertCapacity ?? 64));
	const routineCap = Math.max(0, Math.floor(options.routineCapacity ?? 192));
	const rateWindowMs = Math.max(0, options.rateWindowMs ?? 1000);
	const now = options.now ?? defaultNow;
	const clock = options.clock ?? defaultClock;

	const alerts: Entry[] = [];
	const routines: Entry[] = [];
	const lastByKey = new Map<string, Entry>();
	let nextId = 1;
	let totalRecorded = 0;
	let droppedByOverflow = 0;
	let collapsedByRateLimit = 0;

	return {
		record(input) {
			totalRecorded += 1;
			const isAlert = input.level !== "info";
			const ring = isAlert ? alerts : routines;
			const cap = isAlert ? alertCap : routineCap;
			const monoMs = input.monoMs ?? now();
			const at = input.at ?? clock();
			const fields = input.fields ?? {};
			const key = `${input.level}:${input.domain}\0${input.event}`;

			if (rateWindowMs > 0) {
				const prev = lastByKey.get(key);
				if (
					prev !== undefined &&
					monoMs >= prev.winMs &&
					monoMs - prev.winMs < rateWindowMs
				) {
					collapsedByRateLimit += 1;
					const traceId = input.traceId ?? prev.record.traceId;
					prev.id = nextId++;
					prev.record = {
						at,
						monoMs,
						level: prev.record.level,
						domain: prev.record.domain,
						event: prev.record.event,
						...(traceId !== undefined ? { traceId } : {}),
						repeatCount: (prev.record.repeatCount ?? 1) + 1,
						fields,
					};
					if (ring[ring.length - 1] !== prev) {
						const idx = ring.indexOf(prev);
						if (idx !== -1) {
							ring.splice(idx, 1);
							ring.push(prev);
						}
					}
					return;
				}
			}

			if (cap === 0) {
				droppedByOverflow += 1;
				return;
			}
			const entry: Entry = {
				id: nextId++,
				key,
				winMs: monoMs,
				record: {
					at,
					monoMs,
					level: input.level,
					domain: input.domain,
					event: input.event,
					...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
					fields,
				},
			};
			if (ring.length >= cap) {
				const evicted = ring.shift();
				droppedByOverflow += 1;
				if (evicted !== undefined && lastByKey.get(evicted.key) === evicted) {
					lastByKey.delete(evicted.key);
				}
			}
			ring.push(entry);
			lastByKey.set(key, entry);
		},

		stats: () => ({
			alertCapacity: alertCap,
			routineCapacity: routineCap,
			totalRecorded,
			droppedByOverflow,
			collapsedByRateLimit,
		}),

		snapshot: () =>
			[...alerts, ...routines]
				.sort((a, b) => a.record.monoMs - b.record.monoMs || a.id - b.id)
				.map((e) => e.record),

		latestSilentAlert(withinMs = 300_000) {
			const cur = now();
			let best: Entry | undefined;
			for (const entry of alerts) {
				const rec = entry.record;
				if (
					rec.fields.visibility !== "ui-visible" &&
					cur - rec.monoMs <= withinMs &&
					(best === undefined ||
						rec.monoMs > best.record.monoMs ||
						(rec.monoMs === best.record.monoMs && entry.id > best.id))
				) {
					best = entry;
				}
			}
			return best?.record;
		},

		clear() {
			alerts.length = 0;
			routines.length = 0;
			lastByKey.clear();
			totalRecorded = 0;
			droppedByOverflow = 0;
			collapsedByRateLimit = 0;
		},
	};
};
