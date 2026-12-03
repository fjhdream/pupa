export type TimingSpan = {
	name: string;
	durMs: number;
	desc?: string;
};

const spansByRequest = new WeakMap<Request, TimingSpan[]>();

export const isServerTimingEnabled = (): boolean =>
	process.env.PUPA_SERVER_TIMING !== "0";

export const initRequestTiming = (request: Request): void => {
	if (!isServerTimingEnabled()) return;
	spansByRequest.set(request, []);
};

export const recordTiming = (
	request: Request,
	name: string,
	durMs: number,
	desc?: string,
): void => {
	const spans = spansByRequest.get(request);
	if (spans === undefined) return;
	spans.push(desc === undefined ? { name, durMs } : { name, durMs, desc });
};

const measureSpan = async <T>(
	spans: TimingSpan[],
	name: string,
	work: () => Promise<T>,
	desc?: (result: T) => string | undefined,
): Promise<T> => {
	const startedAt = performance.now();
	let label: string | undefined;
	try {
		const result = await work();
		label = desc?.(result);
		return result;
	} finally {
		const durMs = performance.now() - startedAt;
		spans.push(
			label === undefined ? { name, durMs } : { name, durMs, desc: label },
		);
	}
};

export const timeSpan = <T>(
	request: Request,
	name: string,
	work: () => Promise<T>,
	desc?: (result: T) => string | undefined,
): Promise<T> => {
	const spans = spansByRequest.get(request);
	return spans === undefined ? work() : measureSpan(spans, name, work, desc);
};

export const timeSync = <T>(
	request: Request,
	name: string,
	work: () => T,
	desc?: (result: T) => string | undefined,
): T => {
	const spans = spansByRequest.get(request);
	if (spans === undefined) return work();
	const startedAt = performance.now();
	let label: string | undefined;
	try {
		const result = work();
		label = desc?.(result);
		return result;
	} finally {
		const durMs = performance.now() - startedAt;
		spans.push(
			label === undefined ? { name, durMs } : { name, durMs, desc: label },
		);
	}
};

const safeToken = (value: string): string =>
	value.replace(/[^!#$%&'*+\-.^_`|~0-9A-Za-z]/g, "_");

const quoteDesc = (value: string): string =>
	value
		.replace(/[\r\n\0]/g, " ")
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"');

export const formatServerTiming = (request: Request): string | undefined => {
	const spans = spansByRequest.get(request);
	if (spans === undefined || spans.length === 0) return undefined;
	return spans
		.map((span) => {
			const name = safeToken(span.name);
			const dur = Math.max(
				0,
				Number.isFinite(span.durMs) ? span.durMs : 0,
			).toFixed(2);
			return span.desc === undefined || span.desc === ""
				? `${name};dur=${dur}`
				: `${name};desc="${quoteDesc(span.desc)}";dur=${dur}`;
		})
		.join(", ");
};
