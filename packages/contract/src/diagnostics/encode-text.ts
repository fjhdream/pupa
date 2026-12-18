import type {
	DiagnosticBundle,
	DiagnosticEncoder,
	DiagnosticEventRecord,
	Redacted,
} from "./types.ts";
import { truncateUtf8, formatTextUtf8Bytes as utf8Bytes } from "./utf8.ts";

const DEFAULT_MAX_BYTES = 16_384;

const compact = (v: unknown): string => {
	if (typeof v === "string") return v;
	try {
		return JSON.stringify(v) ?? String(v);
	} catch {
		return String(v);
	}
};

const isObj = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);

const errLine = (prefix: string, err: Record<string, unknown>): string => {
	const name = typeof err.name === "string" ? err.name : "Error";
	const msg = typeof err.message === "string" ? err.message : "";
	const code = err.code !== undefined ? `[${compact(err.code)}]` : "";
	return `${prefix}: ${name}${code}${msg ? `: ${msg}` : ""}`;
};

const formatError = (error: unknown): string[] => {
	if (!isObj(error)) return [`error: ${compact(error)}`];
	const lines = [errLine("error", error)];
	let cur = error.cause;
	for (let d = 0; d < 3 && cur !== undefined && cur !== null; d += 1) {
		if (!isObj(cur)) {
			lines.push(`cause: ${compact(cur)}`);
			break;
		}
		lines.push(errLine("cause", cur));
		cur = cur.cause;
	}
	if (typeof error.stack === "string" && error.stack) {
		const raw = error.stack
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		const app = raw.filter(
			(l) => !l.includes("/node_modules/") && !l.includes("\\node_modules\\"),
		);
		const frames = (app.length ? app : raw).slice(0, 8);
		if (frames.length) {
			lines.push("stack_app_frames:", ...frames.map((f) => `  ${f}`));
		}
	}
	return lines;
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
	const cap = (min: number, base: number) =>
		Math.max(min, Math.floor(base * scale));
	const { runtime: rt, fault: f } = bundle;
	const lines: string[] = [];

	const contract = `web=${rt.contractWeb} machine=${rt.contractMachine}${rt.serverContract ? ` server=${rt.serverContract}` : ""}${rt.contractSkew ? ` skew=${rt.contractSkew}` : ""}`;
	const httpTag =
		"httpStatus" in f && f.httpStatus !== undefined
			? ` http=${f.httpStatus}`
			: "";
	const extraFault =
		f.kind === "http"
			? ` route=${f.method} ${f.route}`
			: f.kind === "sse"
				? ` lastSeq=${f.lastSeq}`
				: f.kind === "domain"
					? ` domain=${f.domain}`
					: "";

	lines.push(
		truncateUtf8(
			[
				"=== PUPA DIAGNOSTIC REPORT v1 ===",
				`schema: ${bundle.schemaVersion} | redacted: ${bundle.redactionVersion} | at: ${bundle.generatedAt}`,
				`surface: ${bundle.surface} | app: ${rt.appVersion} | contract: ${contract}`,
				`env: ${rt.os} | ${rt.engine}`,
				`fault: kind=${f.kind} visibility=${f.visibility} class=${f.faultClass} code=${f.code}${httpTag}${extraFault}`,
				...(f.uiMessageShown !== undefined
					? [`ui_shown: ${f.uiMessageShown}`]
					: []),
				`surface_msg: ${f.surfaceMessage}`,
				"",
			].join("\n"),
			cap(180, 1600),
			"\n...[HEADER_TRIMMED]\n",
		),
	);

	const hasRequestId = bundle.causal.requestId !== undefined;
	const causalKv = Object.entries(bundle.causal)
		.filter(
			([k, v]) =>
				v !== undefined &&
				(!hasRequestId || (k !== "otelTraceId" && k !== "edgeRequestId")),
		)
		.map(([k, v]) => `${k}=${String(v)}`)
		.join(" ");
	const errLines = [`causal: ${causalKv}`];
	if (f.kind === "render_crash" && f.componentStack !== undefined) {
		errLines.push(
			`component_stack: ${f.componentStack.replace(/\s+/g, " ").trim()}`,
		);
	}
	if (f.error !== undefined) errLines.push(...formatError(f.error));
	lines.push(
		truncateUtf8(
			`## Causal & Error\n${errLines.join("\n")}\n`,
			cap(160, 2400),
			"\n...[SECTION_BUDGET_TRIMMED]\n",
		),
	);

	const primary = f.primarySlice;
	const sliceBlocks: string[] = [];
	let sliceLeft = cap(200, 6000);
	const sliceEntries = Object.entries(bundle.slices).sort(([a], [b]) =>
		a === primary ? -1 : b === primary ? 1 : a.localeCompare(b),
	);
	for (const [name, data] of sliceEntries) {
		const isPrim = name === primary;
		const alloc = Math.min(sliceLeft, isPrim ? cap(200, 3600) : cap(120, 1600));
		if (alloc < 96) break;
		const kv = Object.entries(data)
			.map(([k, v]) => `${k}: ${compact(v)}`)
			.join("\n");
		const trimmed = truncateUtf8(
			`[slice:${name}${isPrim ? " PRIMARY" : ""}]\n${kv}`,
			alloc,
			"\n...[slice_trimmed]",
		);
		sliceBlocks.push(trimmed);
		sliceLeft -= utf8Bytes(trimmed) + 2;
	}
	if (bundle.contributorErrors?.length && sliceLeft >= 80) {
		sliceBlocks.push(
			truncateUtf8(
				`[contributor_errors]\n${bundle.contributorErrors.map((e) => `${e.id}: ${e.reason}`).join("\n")}`,
				Math.min(sliceLeft, 512),
				"\n...[trimmed]",
			),
		);
	}
	if (sliceBlocks.length) {
		lines.push(`## Domain Slices\n${sliceBlocks.join("\n\n")}\n`);
	}

	const alerts: DiagnosticEventRecord[] = [];
	const infos: DiagnosticEventRecord[] = [];
	let refMonoMs = 0;
	for (let i = bundle.events.length - 1; i >= 0; i -= 1) {
		const ev = bundle.events[i];
		if (!ev) continue;
		if (ev.monoMs > refMonoMs) refMonoMs = ev.monoMs;
		(ev.level !== "info" ? alerts : infos).push(ev);
	}

	const eventBudget = Math.max(0, budget - utf8Bytes(lines.join("\n")) - 180);
	const rs = bundle.ringStats;
	const evHead = `## Recent Events (alerts pinned first, newest first; recorded=${rs.totalRecorded}, ring_dropped=${rs.droppedByOverflow}, collapsed=${rs.collapsedByRateLimit})`;
	const evLines = [evHead];
	let evBytes = utf8Bytes(`${evHead}\n`);
	let keptAlerts = 0;
	let keptInfo = 0;

	for (const ev of [...alerts, ...infos]) {
		const rel = Math.round(ev.monoMs - refMonoMs);
		const evHasRequestId = ev.fields.requestId !== undefined;
		const fields = Object.entries(ev.fields)
			.filter(
				([k]) =>
					!evHasRequestId || (k !== "otelTraceId" && k !== "edgeRequestId"),
			)
			.map(([k, v]) => `${k}=${compact(v)}`)
			.join(" ");
		const base = `t${rel >= 0 ? "+" : ""}${rel}ms | ${ev.level.toUpperCase()} | ${ev.domain} | ${ev.event}${ev.repeatCount && ev.repeatCount > 1 ? ` (x${ev.repeatCount})` : ""}${ev.traceId && ev.traceId !== bundle.causal.traceId ? ` trace=${ev.traceId}` : ""}`;
		const line = truncateUtf8(fields ? `${base} | ${fields}` : base, 512, "…");
		const lb = utf8Bytes(`${line}\n`);
		if (evBytes + lb > Math.max(0, eventBudget - 64)) break;
		evLines.push(line);
		evBytes += lb;
		if (ev.level !== "info") keptAlerts += 1;
		else keptInfo += 1;
	}

	const omittedAlerts = alerts.length - keptAlerts;
	const omittedInfo = infos.length - keptInfo;
	const omitted = omittedAlerts + omittedInfo;
	if (omitted > 0) {
		const notice =
			omittedAlerts > 0
				? `...(${omittedAlerts} alerts, ${omittedInfo} routine events omitted within ${budget}B budget)`
				: `...(${omittedInfo} routine info events omitted within ${budget}B budget)`;
		if (evBytes + utf8Bytes(`${notice}\n`) <= eventBudget) evLines.push(notice);
	}
	if (eventBudget >= utf8Bytes(`${evHead}\n`)) lines.push(evLines.join("\n"));

	const foot = (n: number) =>
		`\n--- END PUPA DIAGNOSTIC | bytes=${n}/${budget} | alerts=${keptAlerts}/${alerts.length} | info=${keptInfo}/${infos.length} | omitted=${omitted} ---`;
	const reserve = utf8Bytes(foot(budget));
	const body = truncateUtf8(lines.join("\n"), Math.max(0, budget - reserve));
	const bodyBytes = utf8Bytes(body);
	const approx = bodyBytes + utf8Bytes(foot(bodyBytes + reserve));
	return truncateUtf8(body + foot(bodyBytes + utf8Bytes(foot(approx))), budget);
};
