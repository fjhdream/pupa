import type {
	DiagnosticBundle,
	DiagnosticEncoder,
	DiagnosticEventRecord,
	DiagnosticFault,
	Redacted,
} from "./types.ts";
import { formatTextUtf8Bytes, truncateUtf8 } from "./utf8.ts";

const DEFAULT_MAX_BYTES = 16_384;

const compactValue = (value: unknown): string => {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const formatStackFrames = (stack: string): string[] => {
	const rawLines = stack
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const appFrames = rawLines.filter(
		(line) =>
			!line.includes("/node_modules/") && !line.includes("\\node_modules\\"),
	);
	return (appFrames.length > 0 ? appFrames : rawLines).slice(0, 8);
};

const formatErrLine = (
	prefix: string,
	err: Record<string, unknown>,
): string => {
	const name = typeof err.name === "string" ? err.name : "Error";
	const message = typeof err.message === "string" ? err.message : "";
	const code = err.code !== undefined ? `[${compactValue(err.code)}]` : "";
	return `${prefix}: ${name}${code}${message ? `: ${message}` : ""}`;
};

const formatFaultError = (error: unknown): string[] => {
	if (!isRecord(error)) {
		return [`error: ${compactValue(error)}`];
	}
	const lines: string[] = [formatErrLine("error", error)];

	let curCause = error.cause;
	for (
		let depth = 0;
		depth < 3 && curCause !== undefined && curCause !== null;
		depth += 1
	) {
		if (isRecord(curCause)) {
			lines.push(formatErrLine("cause", curCause));
			curCause = curCause.cause;
		} else {
			lines.push(`cause: ${compactValue(curCause)}`);
			break;
		}
	}

	if (typeof error.stack === "string" && error.stack.length > 0) {
		const frames = formatStackFrames(error.stack);
		if (frames.length > 0) {
			lines.push("stack_app_frames:");
			for (const frame of frames) lines.push(`  ${frame}`);
		}
	}
	return lines;
};

const formatFaultLine = (fault: DiagnosticFault): string => {
	const parts = [
		`kind=${fault.kind}`,
		`visibility=${fault.visibility}`,
		`class=${fault.faultClass}`,
		`code=${fault.code}`,
	];
	if ("httpStatus" in fault && fault.httpStatus !== undefined) {
		parts.push(`http=${fault.httpStatus}`);
	}
	if (fault.kind === "http") {
		parts.push(`route=${fault.method} ${fault.route}`);
	} else if (fault.kind === "sse") {
		parts.push(`lastSeq=${fault.lastSeq}`);
	} else if (fault.kind === "domain") {
		parts.push(`domain=${fault.domain}`);
	}
	return `fault: ${parts.join(" ")}`;
};

const formatEventLine = (
	ev: DiagnosticEventRecord,
	refMonoMs: number,
	rootTraceId: string,
): string => {
	const relMs = Math.round(ev.monoMs - refMonoMs);
	const sign = relMs >= 0 ? "+" : "";
	const repeat =
		ev.repeatCount !== undefined && ev.repeatCount > 1
			? ` (x${ev.repeatCount})`
			: "";
	const traceTag =
		ev.traceId !== undefined && ev.traceId !== rootTraceId
			? ` trace=${ev.traceId}`
			: "";
	const fieldEntries = Object.entries(ev.fields);
	const fieldStr = fieldEntries
		.map(([k, v]) => `${k}=${compactValue(v)}`)
		.join(" ");
	const base = `t${sign}${relMs}ms | ${ev.level.toUpperCase()} | ${ev.domain} | ${ev.event}${repeat}${traceTag}`;
	const full = fieldStr.length > 0 ? `${base} | ${fieldStr}` : base;
	return truncateUtf8(full, 512, "…");
};

export const encodeClipboardMarkdownKv16KB: DiagnosticEncoder<string> = (
	bundle: Redacted<DiagnosticBundle>,
	options,
): string => {
	const budget = Math.max(
		256,
		Math.floor(options?.maxBytes ?? DEFAULT_MAX_BYTES),
	);
	const scale = Math.min(1, budget / DEFAULT_MAX_BYTES);
	const lines: string[] = [];

	const runtime = bundle.runtime;
	const contractLine = [
		`web=${runtime.contractWeb}`,
		`machine=${runtime.contractMachine}`,
		...(runtime.serverContract !== undefined
			? [`server=${runtime.serverContract}`]
			: []),
		...(runtime.contractSkew !== undefined
			? [`skew=${runtime.contractSkew}`]
			: []),
	].join(" ");

	const headerLines = [
		"=== PUPA DIAGNOSTIC REPORT v1 ===",
		`schema: ${bundle.schemaVersion} | redacted: ${bundle.redactionVersion} | at: ${bundle.generatedAt}`,
		`surface: ${bundle.surface} | mode: ${runtime.mode} | app: ${runtime.appVersion} | contract: ${contractLine}`,
		`env: ${runtime.os} | ${runtime.engine}`,
		formatFaultLine(bundle.fault),
		...(bundle.fault.uiMessageShown !== undefined
			? [`ui_shown: ${bundle.fault.uiMessageShown}`]
			: []),
		`surface_msg: ${bundle.fault.surfaceMessage}`,
		"",
	];
	lines.push(
		truncateUtf8(
			headerLines.join("\n"),
			Math.max(180, Math.floor(1600 * scale)),
			"\n...[HEADER_TRIMMED]\n",
		),
	);

	const causalKv = Object.entries(bundle.causal)
		.filter(([, v]) => v !== undefined)
		.map(([k, v]) => `${k}=${String(v)}`)
		.join(" ");
	const errLines: string[] = [`causal: ${causalKv}`];
	if (
		bundle.fault.kind === "render_crash" &&
		bundle.fault.componentStack !== undefined
	) {
		errLines.push(
			`component_stack: ${bundle.fault.componentStack.replace(/\s+/g, " ").trim()}`,
		);
	}
	if (bundle.fault.error !== undefined) {
		errLines.push(...formatFaultError(bundle.fault.error));
	}
	const causalSection = `## Causal & Error\n${errLines.join("\n")}\n`;
	lines.push(
		truncateUtf8(
			causalSection,
			Math.max(160, Math.floor(2400 * scale)),
			"\n...[SECTION_BUDGET_TRIMMED]\n",
		),
	);

	const primarySlice = bundle.fault.primarySlice;
	const sliceEntries = Object.entries(bundle.slices).sort(([a], [b]) =>
		a === primarySlice ? -1 : b === primarySlice ? 1 : a.localeCompare(b),
	);
	const sliceBlocks: string[] = [];
	let sliceBudgetLeft = Math.max(200, Math.floor(6000 * scale));
	for (const [name, data] of sliceEntries) {
		const isPrimary = name === primarySlice;
		const kv = Object.entries(data)
			.map(([k, v]) => `${k}: ${compactValue(v)}`)
			.join("\n");
		const block = `[slice:${name}${isPrimary ? " PRIMARY" : ""}]\n${kv}`;
		const alloc = isPrimary
			? Math.min(sliceBudgetLeft, Math.max(200, Math.floor(3600 * scale)))
			: Math.min(sliceBudgetLeft, Math.max(120, Math.floor(1600 * scale)));
		if (alloc < 96) break;
		const trimmed = truncateUtf8(block, alloc, "\n...[slice_trimmed]");
		sliceBlocks.push(trimmed);
		sliceBudgetLeft -= formatTextUtf8Bytes(trimmed) + 2;
	}
	if (
		bundle.contributorErrors !== undefined &&
		bundle.contributorErrors.length > 0 &&
		sliceBudgetLeft >= 80
	) {
		const errBlock = `[contributor_errors]\n${bundle.contributorErrors
			.map((err) => `${err.id}: ${err.reason}`)
			.join("\n")}`;
		sliceBlocks.push(
			truncateUtf8(errBlock, Math.min(sliceBudgetLeft, 512), "\n...[trimmed]"),
		);
	}
	if (sliceBlocks.length > 0) {
		lines.push(`## Domain Slices\n${sliceBlocks.join("\n\n")}\n`);
	}

	const alertEvents = bundle.events
		.filter((ev) => ev.level !== "info")
		.reverse();
	const infoEvents = bundle.events
		.filter((ev) => ev.level === "info")
		.reverse();
	const ordered = [...alertEvents, ...infoEvents];
	let refMonoMs = 0;
	for (const ev of bundle.events) {
		if (ev.monoMs > refMonoMs) refMonoMs = ev.monoMs;
	}

	const footerReserve = 180;
	const usedBeforeEvents = formatTextUtf8Bytes(lines.join("\n"));
	const eventBudget = Math.max(0, budget - usedBeforeEvents - footerReserve);

	const eventHeader = `## Recent Events (alerts pinned first, newest first; recorded=${bundle.ringStats.totalRecorded}, ring_dropped=${bundle.ringStats.droppedByOverflow}, collapsed=${bundle.ringStats.collapsedByRateLimit})`;
	const eventLines: string[] = [eventHeader];
	let eventBytes = formatTextUtf8Bytes(`${eventHeader}\n`);
	let keptAlerts = 0;
	let keptInfo = 0;
	const omittedNoticeReserve = 64;

	for (const ev of ordered) {
		const line = formatEventLine(ev, refMonoMs, bundle.causal.traceId);
		const lb = formatTextUtf8Bytes(`${line}\n`);
		if (eventBytes + lb > Math.max(0, eventBudget - omittedNoticeReserve)) {
			break;
		}
		eventLines.push(line);
		eventBytes += lb;
		if (ev.level !== "info") keptAlerts += 1;
		else keptInfo += 1;
	}

	const omittedAlerts = alertEvents.length - keptAlerts;
	const omittedInfo = infoEvents.length - keptInfo;
	const omittedTotal = omittedAlerts + omittedInfo;
	if (omittedTotal > 0) {
		const notice =
			omittedAlerts > 0
				? `...(${omittedAlerts} alerts, ${omittedInfo} routine events omitted within ${budget}B budget)`
				: `...(${omittedInfo} routine info events omitted within ${budget}B budget)`;
		if (eventBytes + formatTextUtf8Bytes(`${notice}\n`) <= eventBudget) {
			eventLines.push(notice);
		}
	}
	if (eventBudget >= formatTextUtf8Bytes(`${eventHeader}\n`)) {
		lines.push(eventLines.join("\n"));
	}

	const makeFooter = (finalBytes: number): string =>
		`\n--- END PUPA DIAGNOSTIC | bytes=${finalBytes}/${budget} | alerts=${keptAlerts}/${alertEvents.length} | info=${keptInfo}/${infoEvents.length} | omitted=${omittedTotal} ---`;

	const reserve = formatTextUtf8Bytes(makeFooter(budget));
	const body = truncateUtf8(lines.join("\n"), Math.max(0, budget - reserve));
	const bodyBytes = formatTextUtf8Bytes(body);
	const approxTotal =
		bodyBytes + formatTextUtf8Bytes(makeFooter(bodyBytes + reserve));
	const footer = makeFooter(
		bodyBytes + formatTextUtf8Bytes(makeFooter(approxTotal)),
	);
	return truncateUtf8(body + footer, budget);
};
