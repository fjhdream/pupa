// A latency histogram with 1% relative precision that merges across
// processes. Values are milliseconds.

const growth = Math.log(1.01);
const floorMs = 0.01;

export type Buckets = Record<number, number>;

export type Histogram = {
	add(ms: number): void;
	merge(other: Buckets): void;
	clear(): void;
	count(): number;
	buckets(): Buckets;
	summary(): Summary;
};

export type Summary = {
	count: number;
	p50: number;
	p95: number;
	p99: number;
	max: number;
};

const indexOf = (ms: number) =>
	ms <= floorMs ? 0 : Math.ceil(Math.log(ms / floorMs) / growth);
const bucketValue = (index: number) => floorMs * Math.exp(index * growth);

export const createHistogram = (): Histogram => {
	const counts = new Map<number, number>();
	let total = 0;
	let max = 0;
	const add = (index: number, times: number) => {
		counts.set(index, (counts.get(index) ?? 0) + times);
		total += times;
		max = Math.max(max, bucketValue(index));
	};
	const quantile = (q: number) => {
		if (total === 0) return Number.NaN;
		const rank = Math.ceil(q * total);
		let seen = 0;
		for (const index of [...counts.keys()].sort((a, b) => a - b)) {
			seen += counts.get(index) ?? 0;
			if (seen >= rank) return bucketValue(index);
		}
		return max;
	};
	return {
		add: (ms) => {
			const index = indexOf(Math.max(0, ms));
			add(index, 1);
		},
		merge: (other) => {
			for (const [index, times] of Object.entries(other)) {
				add(Number(index), times);
			}
		},
		clear: () => {
			counts.clear();
			total = 0;
			max = 0;
		},
		count: () => total,
		buckets: () => Object.fromEntries(counts),
		summary: () => ({
			count: total,
			p50: quantile(0.5),
			p95: quantile(0.95),
			p99: quantile(0.99),
			max: total === 0 ? Number.NaN : max,
		}),
	};
};

export const mergeBuckets = (all: readonly Buckets[]): Histogram => {
	const merged = createHistogram();
	for (const buckets of all) merged.merge(buckets);
	return merged;
};
