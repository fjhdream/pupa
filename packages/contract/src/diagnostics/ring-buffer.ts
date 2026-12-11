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

type StoredEntry = {
	id: number;
	key: string;
	record: DiagnosticEventRecord;
};

type CircularRing = {
	readonly capacity: number;
	push: (entry: StoredEntry) => { slot: number; evicted?: StoredEntry };
	getSlot: (slot: number) => StoredEntry | undefined;
	setSlot: (slot: number, entry: StoredEntry) => void;
	entries: () => StoredEntry[];
	latestMatching: (
		predicate: (entry: StoredEntry) => boolean,
	) => StoredEntry | undefined;
	clear: () => void;
};

const createCircularRing = (capacity: number): CircularRing => {
	const safeCap = Math.max(0, Math.floor(capacity));
	const slots: (StoredEntry | undefined)[] = new Array(safeCap);
	let head = 0;
	let size = 0;

	return {
		capacity: safeCap,
		push: (entry) => {
			if (safeCap === 0) return { slot: -1, evicted: entry };
			if (size < safeCap) {
				const slot = (head + size) % safeCap;
				slots[slot] = entry;
				size += 1;
				return { slot };
			}
			const slot = head;
			const evicted = slots[slot];
			slots[slot] = entry;
			head = (head + 1) % safeCap;
			return evicted === undefined ? { slot } : { slot, evicted };
		},
		getSlot: (slot) => (slot >= 0 && slot < safeCap ? slots[slot] : undefined),
		setSlot: (slot, entry) => {
			if (slot >= 0 && slot < safeCap) slots[slot] = entry;
		},
		entries: () => {
			const out: StoredEntry[] = [];
			for (let i = 0; i < size; i += 1) {
				const item = slots[(head + i) % safeCap];
				if (item !== undefined) out.push(item);
			}
			return out;
		},
		latestMatching: (predicate) => {
			for (let i = size - 1; i >= 0; i -= 1) {
				const item = slots[(head + i) % safeCap];
				if (item !== undefined && predicate(item)) return item;
			}
			return undefined;
		},
		clear: () => {
			slots.fill(undefined);
			head = 0;
			size = 0;
		},
	};
};

type CollapseState = {
	id: number;
	slot: number;
	windowStartMs: number;
	isAlert: boolean;
};

const defaultNow = (): number =>
	typeof performance !== "undefined" ? performance.now() : Date.now();

const defaultClock = (): string => new Date().toISOString();

const defaultSilentWindowMs = 5 * 60 * 1000;

export const createDiagnosticRingBuffer = (
	options: DiagnosticRingBufferOptions = {},
): DiagnosticRingBuffer => {
	const alertRing = createCircularRing(options.alertCapacity ?? 64);
	const routineRing = createCircularRing(options.routineCapacity ?? 192);
	const rateWindowMs = Math.max(0, options.rateWindowMs ?? 1000);
	const now = options.now ?? defaultNow;
	const clock = options.clock ?? defaultClock;

	const lastByKey = new Map<string, CollapseState>();
	let nextId = 1;
	let totalRecorded = 0;
	let droppedByOverflow = 0;
	let collapsedByRateLimit = 0;

	const record = (input: DiagnosticEventInput): void => {
		totalRecorded += 1;
		const isAlert = input.level !== "info";
		const ring = isAlert ? alertRing : routineRing;
		const monoMs = input.monoMs ?? now();
		const at = input.at ?? clock();
		const fields = input.fields ?? {};
		const key = `${input.level}:${input.domain}\0${input.event}`;

		if (rateWindowMs > 0) {
			const prevState = lastByKey.get(key);
			if (
				prevState !== undefined &&
				prevState.isAlert === isAlert &&
				monoMs >= prevState.windowStartMs &&
				monoMs - prevState.windowStartMs < rateWindowMs
			) {
				const existing = ring.getSlot(prevState.slot);
				if (existing !== undefined && existing.id === prevState.id) {
					collapsedByRateLimit += 1;
					const nextCount = (existing.record.repeatCount ?? 1) + 1;
					const updatedRecord: DiagnosticEventRecord = {
						at,
						monoMs,
						level: existing.record.level,
						domain: existing.record.domain,
						event: existing.record.event,
						...(input.traceId !== undefined
							? { traceId: input.traceId }
							: existing.record.traceId !== undefined
								? { traceId: existing.record.traceId }
								: {}),
						repeatCount: nextCount,
						fields,
					};
					ring.setSlot(prevState.slot, {
						id: existing.id,
						key: existing.key,
						record: updatedRecord,
					});
					return;
				}
			}
		}

		const id = nextId;
		nextId += 1;
		const entry: StoredEntry = {
			id,
			key,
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

		const { slot, evicted } = ring.push(entry);
		if (evicted !== undefined) {
			droppedByOverflow += 1;
			const tracked = lastByKey.get(evicted.key);
			if (tracked !== undefined && tracked.id === evicted.id) {
				lastByKey.delete(evicted.key);
			}
		}
		if (slot >= 0) {
			lastByKey.set(key, { id, slot, windowStartMs: monoMs, isAlert });
		}
	};

	const stats = (): DiagnosticRingStats => ({
		alertCapacity: alertRing.capacity,
		routineCapacity: routineRing.capacity,
		totalRecorded,
		droppedByOverflow,
		collapsedByRateLimit,
	});

	const snapshot = (): readonly DiagnosticEventRecord[] => {
		const combined = [...alertRing.entries(), ...routineRing.entries()];
		combined.sort((a, b) => a.record.monoMs - b.record.monoMs || a.id - b.id);
		return combined.map((entry) => entry.record);
	};

	const latestSilentAlert = (
		withinMs: number = defaultSilentWindowMs,
	): DiagnosticEventRecord | undefined => {
		const currentMs = now();
		const match = alertRing.latestMatching((entry) => {
			if (entry.record.fields.visibility === "ui-visible") return false;
			return currentMs - entry.record.monoMs <= withinMs;
		});
		return match?.record;
	};

	const clear = (): void => {
		alertRing.clear();
		routineRing.clear();
		lastByKey.clear();
		totalRecorded = 0;
		droppedByOverflow = 0;
		collapsedByRateLimit = 0;
	};

	return { record, stats, snapshot, latestSilentAlert, clear };
};
