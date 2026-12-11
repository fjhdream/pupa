import type {
	DiagnosticBundle,
	DiagnosticEncoder,
	DiagnosticEventRecord,
	DiagnosticFault,
	Redacted,
} from "./types.ts";
import { formatTextUtf8Bytes, truncateUtf8 } from "./utf8.ts";

type OmittedByBudget = Readonly<{
	maxBytes: number;
	totalEvents: number;
	keptAlerts: number;
	omittedAlerts: number;
	keptInfo: number;
	omittedInfo: number;
	stackTrimmed?: boolean;
	omittedSlices?: readonly string[];
}>;

type IndexedEvent = {
	index: number;
	record: DiagnosticEventRecord;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const compactFaultForBudget = (
	fault: DiagnosticFault,
	maxStackBytes: number,
): { fault: DiagnosticFault; stackTrimmed: boolean } => {
	if (!isRecord(fault.error) || typeof fault.error.stack !== "string") {
		return { fault, stackTrimmed: false };
	}
	const rawStack = fault.error.stack;
	const rawLines = rawStack
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const appFrames = rawLines.filter(
		(line) =>
			!line.includes("/node_modules/") && !line.includes("\\node_modules\\"),
	);
	const selected = (appFrames.length > 0 ? appFrames : rawLines)
		.slice(0, 12)
		.join("\n");
	const bounded = truncateUtf8(selected, maxStackBytes, "\n...[stack_trimmed]");
	if (bounded === rawStack) return { fault, stackTrimmed: false };
	return {
		fault: {
			...fault,
			error: {
				...fault.error,
				stack: bounded,
			},
		},
		stackTrimmed: true,
	};
};

const mergeChronological = (
	alerts: readonly IndexedEvent[],
	infos: readonly IndexedEvent[],
): DiagnosticEventRecord[] =>
	[...alerts, ...infos]
		.sort((a, b) => a.index - b.index)
		.map((item) => item.record);

export const encodeCanonicalJson: DiagnosticEncoder<string> = (
	bundle: Redacted<DiagnosticBundle>,
	options,
): string => {
	const full = JSON.stringify(bundle);
	const maxBytes = options?.maxBytes;
	if (maxBytes === undefined) return full;

	const limit = Math.max(0, Math.floor(maxBytes));
	if (formatTextUtf8Bytes(full) <= limit) return full;

	const { fault: compactFault, stackTrimmed } = compactFaultForBudget(
		bundle.fault,
		Math.max(256, Math.min(2_048, Math.floor(limit * 0.25))),
	);

	const alerts: IndexedEvent[] = [];
	const infos: IndexedEvent[] = [];
	for (let i = 0; i < bundle.events.length; i += 1) {
		const record = bundle.events[i];
		if (record === undefined) continue;
		if (record.level !== "info") alerts.push({ index: i, record });
		else infos.push({ index: i, record });
	}

	const serializeCandidate = (
		keptAlerts: readonly IndexedEvent[],
		keptInfos: readonly IndexedEvent[],
		slices: Readonly<
			Record<string, Readonly<Record<string, unknown>>>
		> = bundle.slices,
		omittedSlices?: readonly string[],
	): string => {
		const omittedByBudget: OmittedByBudget = {
			maxBytes: limit,
			totalEvents: bundle.events.length,
			keptAlerts: keptAlerts.length,
			omittedAlerts: alerts.length - keptAlerts.length,
			keptInfo: keptInfos.length,
			omittedInfo: infos.length - keptInfos.length,
			...(stackTrimmed ? { stackTrimmed: true } : {}),
			...(omittedSlices !== undefined && omittedSlices.length > 0
				? { omittedSlices }
				: {}),
		};
		return JSON.stringify({
			...bundle,
			fault: compactFault,
			slices,
			events: mergeChronological(keptAlerts, keptInfos),
			omittedByBudget,
		});
	};

	const allEventsCompacted = serializeCandidate(alerts, infos);
	if (formatTextUtf8Bytes(allEventsCompacted) <= limit) {
		return allEventsCompacted;
	}

	const allAlertsOnly = serializeCandidate(alerts, []);
	if (formatTextUtf8Bytes(allAlertsOnly) <= limit) {
		let lo = 0;
		let hi = infos.length;
		let best = allAlertsOnly;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			const candidate = serializeCandidate(
				alerts,
				infos.slice(infos.length - mid),
			);
			if (formatTextUtf8Bytes(candidate) <= limit) {
				lo = mid;
				best = candidate;
			} else {
				hi = mid - 1;
			}
		}
		return best;
	}

	const zeroEvents = serializeCandidate([], []);
	if (formatTextUtf8Bytes(zeroEvents) <= limit) {
		let lo = 0;
		let hi = alerts.length;
		let best = zeroEvents;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			const candidate = serializeCandidate(
				alerts.slice(alerts.length - mid),
				[],
			);
			if (formatTextUtf8Bytes(candidate) <= limit) {
				lo = mid;
				best = candidate;
			} else {
				hi = mid - 1;
			}
		}
		return best;
	}

	const primary = bundle.fault.primarySlice;
	const secondaryNames = Object.keys(bundle.slices)
		.filter((name) => name !== primary)
		.sort();
	const remainingSlices: Record<string, Readonly<Record<string, unknown>>> = {
		...bundle.slices,
	};
	const omittedSlices: string[] = [];
	for (const name of secondaryNames) {
		delete remainingSlices[name];
		omittedSlices.push(name);
		const candidate = serializeCandidate(
			[],
			[],
			remainingSlices,
			omittedSlices,
		);
		if (formatTextUtf8Bytes(candidate) <= limit) return candidate;
	}

	if (primary in remainingSlices) {
		delete remainingSlices[primary];
		omittedSlices.push(primary);
	}
	return serializeCandidate([], [], remainingSlices, omittedSlices);
};
