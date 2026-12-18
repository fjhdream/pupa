import {
	currentOtelContext,
	currentTraceContext,
} from "./diagnostics/trace-context.ts";

type Fields = Readonly<Record<string, unknown>>;

export type Logger = {
	info(event: string, fields?: Fields): void;
	warn(event: string, fields?: Fields): void;
	error(event: string, fields?: Fields): void;
};

const maxStackChars = 2048;
const maxDepth = 16;
const maxNodes = 2048;

const isAppFrame = (line: string): boolean =>
	!line.includes("/node_modules/") &&
	!line.includes("\\node_modules\\") &&
	!line.includes("node:internal/");

const trimStack = (stack: string): string => {
	if (stack.length <= maxStackChars) return stack;
	const lines = stack.split(/\r?\n/);
	const firstFrameIdx = lines.findIndex((line) => /^\s*at\s/.test(line));
	const header = firstFrameIdx === -1 ? lines : lines.slice(0, firstFrameIdx);
	const frames = firstFrameIdx === -1 ? [] : lines.slice(firstFrameIdx);
	const appFrames = frames.filter(isAppFrame);
	const otherFrames = frames.filter((line) => !isAppFrame(line));
	const ordered =
		appFrames.length > 0
			? [...header, ...appFrames, ...otherFrames]
			: [...header, ...frames];

	const kept: string[] = [];
	let used = 0;
	let truncated = false;
	for (const line of ordered) {
		const sep = kept.length === 0 ? 0 : 1;
		if (used + sep + line.length <= maxStackChars) {
			kept.push(line);
			used += sep + line.length;
		} else {
			if (kept.length === 0) {
				return `${line.slice(0, maxStackChars - 1)}…`;
			}
			truncated = true;
			break;
		}
	}
	if (!truncated) return kept.join("\n");
	const suffix = "\n…";
	while (kept.length > 1 && used + suffix.length > maxStackChars) {
		const removed = kept.pop();
		if (removed !== undefined) used -= removed.length + 1;
	}
	const joined = kept.join("\n");
	return joined.length + suffix.length <= maxStackChars
		? `${joined}${suffix}`
		: `${joined.slice(0, maxStackChars - 1)}…`;
};

const readProp = (
	obj: object,
	key: string,
): { ok: true; value: unknown } | { ok: false } => {
	try {
		return { ok: true, value: (obj as Record<string, unknown>)[key] };
	} catch {
		return { ok: false };
	}
};

type Budget = { remaining: number };

const serializeError = (
	error: Error,
	ancestors: Set<object>,
	depth: number,
	budget: Budget,
): Record<string, unknown> => {
	ancestors.add(error);
	try {
		const nameProp = readProp(error, "name");
		const messageProp = readProp(error, "message");
		const out: Record<string, unknown> = {
			name:
				nameProp.ok && typeof nameProp.value === "string"
					? nameProp.value
					: "Error",
			message:
				messageProp.ok && typeof messageProp.value === "string"
					? messageProp.value
					: "",
		};
		const codeProp = readProp(error, "code");
		if (codeProp.ok && codeProp.value !== undefined) {
			const safeCode = toJsonSafe(codeProp.value, ancestors, depth + 1, budget);
			if (safeCode !== undefined) out.code = safeCode;
		}
		const stackProp = readProp(error, "stack");
		if (
			stackProp.ok &&
			typeof stackProp.value === "string" &&
			stackProp.value.length > 0
		) {
			out.stack = trimStack(stackProp.value);
		}
		const causeProp = readProp(error, "cause");
		if (causeProp.ok && causeProp.value !== undefined) {
			const safeCause = toJsonSafe(
				causeProp.value,
				ancestors,
				depth + 1,
				budget,
			);
			if (safeCause !== undefined) out.cause = safeCause;
		}
		return out;
	} finally {
		ancestors.delete(error);
	}
};

const toJsonSafe = (
	value: unknown,
	ancestors: Set<object>,
	depth: number,
	budget: Budget,
): unknown => {
	if (value === null || typeof value === "boolean" || typeof value === "string")
		return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "bigint") return value.toString();
	if (
		value === undefined ||
		typeof value === "function" ||
		typeof value === "symbol"
	) {
		return undefined;
	}
	if (typeof value !== "object") return String(value);

	if (ancestors.has(value)) return "[Circular]";
	if (depth >= maxDepth) return "[MaxDepth]";
	budget.remaining -= 1;
	if (budget.remaining < 0) return "[Truncated]";

	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value.toISOString();
	}
	if (value instanceof RegExp) return value.toString();
	if (value instanceof URL) return value.href;
	if (value instanceof Error) {
		return serializeError(value, ancestors, depth, budget);
	}

	if (Array.isArray(value)) {
		ancestors.add(value);
		try {
			return value.map((item) => {
				const safe = toJsonSafe(item, ancestors, depth + 1, budget);
				return safe === undefined ? null : safe;
			});
		} finally {
			ancestors.delete(value);
		}
	}

	if (value instanceof Set) {
		ancestors.add(value);
		try {
			const out: unknown[] = [];
			for (const item of value) {
				const safe = toJsonSafe(item, ancestors, depth + 1, budget);
				out.push(safe === undefined ? null : safe);
			}
			return out;
		} finally {
			ancestors.delete(value);
		}
	}

	if (value instanceof Map) {
		ancestors.add(value);
		try {
			const out: Record<string, unknown> = {};
			for (const [k, v] of value.entries()) {
				const key = String(k);
				if (key === "__proto__" || key === "constructor" || key === "prototype")
					continue;
				const safe = toJsonSafe(v, ancestors, depth + 1, budget);
				if (safe !== undefined) out[key] = safe;
			}
			return out;
		} finally {
			ancestors.delete(value);
		}
	}

	const toJsonProp = readProp(value, "toJSON");
	if (toJsonProp.ok && typeof toJsonProp.value === "function") {
		ancestors.add(value);
		try {
			const converted = (toJsonProp.value as () => unknown).call(value);
			if (converted !== value) {
				return toJsonSafe(converted, ancestors, depth + 1, budget);
			}
		} catch {
			return "[Unserializable]";
		} finally {
			ancestors.delete(value);
		}
	}

	ancestors.add(value);
	try {
		let keys: string[];
		try {
			keys = Object.keys(value);
		} catch {
			return "[UnreadableObject]";
		}
		const out: Record<string, unknown> = {};
		for (const key of keys) {
			if (key === "__proto__" || key === "constructor" || key === "prototype")
				continue;
			const prop = readProp(value, key);
			if (!prop.ok) {
				out[key] = "[UnreadableProperty]";
				continue;
			}
			const safe = toJsonSafe(prop.value, ancestors, depth + 1, budget);
			if (safe !== undefined) out[key] = safe;
		}
		return out;
	} finally {
		ancestors.delete(value);
	}
};

export const createLogger = (
	write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Logger => {
	const log = (level: string, event: string, fields?: Fields) => {
		const trace = currentTraceContext();
		const otel = currentOtelContext();
		const entry: Record<string, unknown> = {
			at: new Date().toISOString(),
			level,
			event,
			message: event,
		};
		if (trace !== undefined) {
			entry.traceId = trace.traceId;
			entry.requestId = trace.requestId;
			if (trace.edgeRequestId !== undefined) {
				entry.edgeRequestId = trace.edgeRequestId;
			}
		}
		const otelTraceId = otel?.traceId ?? trace?.otelTraceId;
		if (otelTraceId !== undefined) {
			entry.otelTraceId = otelTraceId;
		}
		if (otel?.spanId !== undefined) {
			entry.spanId = otel.spanId;
		}
		if (fields !== undefined) {
			let keys: string[] = [];
			try {
				keys = Object.keys(fields);
			} catch {
				entry.fieldsError = "[UnreadableFields]";
			}
			for (const key of keys) {
				if (key === "__proto__" || key === "constructor" || key === "prototype")
					continue;
				const prop = readProp(fields, key);
				if (!prop.ok) {
					entry[key] = "[UnreadableProperty]";
					continue;
				}
				if (
					(key === "traceId" ||
						key === "requestId" ||
						key === "edgeRequestId" ||
						key === "otelTraceId" ||
						key === "spanId" ||
						key === "message") &&
					prop.value === undefined
				) {
					continue;
				}
				entry[key] = prop.value;
			}
		}
		const safe = toJsonSafe(entry, new Set<object>(), 0, {
			remaining: maxNodes,
		});
		write(JSON.stringify(safe));
	};
	return {
		info: (event, fields) => log("info", event, fields),
		warn: (event, fields) => log("warn", event, fields),
		error: (event, fields) => log("error", event, fields),
	};
};
