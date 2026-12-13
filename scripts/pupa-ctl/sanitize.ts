import {
	findLeakedSecrets as findDiagnosticLeaks,
	scrubText,
} from "../../packages/contract/src/diagnostics/redact.ts";
import type { RedactionPolicy } from "../../packages/contract/src/diagnostics/types.ts";

const ctlTextPolicy: RedactionPolicy = {
	identityMode: "internal-team",
	maxStringChars: Number.POSITIVE_INFINITY,
};

const sensitiveHeaderKeys = new Set(["cookie", "set-cookie", "authorization"]);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

export const sanitizeText = (text: string): string =>
	scrubText(text, ctlTextPolicy);

const sanitizeUnknown = (value: unknown): unknown => {
	if (typeof value === "string") return sanitizeText(value);
	if (Array.isArray(value)) return value.map((item) => sanitizeUnknown(item));
	if (!isPlainObject(value)) return value;

	const headerName =
		typeof value.name === "string" &&
		sensitiveHeaderKeys.has(value.name.toLowerCase());
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		const isSensitiveField =
			sensitiveHeaderKeys.has(key.toLowerCase()) ||
			(headerName && key.toLowerCase() === "value");
		if (isSensitiveField) {
			if (typeof item === "string") {
				out[key] = "[REDACTED]";
				continue;
			}
			if (Array.isArray(item)) {
				out[key] = item.map((entry) =>
					typeof entry === "string" ? "[REDACTED]" : sanitizeUnknown(entry),
				);
				continue;
			}
		}
		out[key] = sanitizeUnknown(item);
	}
	return out;
};

export const sanitizeJsonValue = <T>(value: T): T =>
	sanitizeUnknown(value) as T;

export const findLeakedSecrets = (text: string): string[] =>
	findDiagnosticLeaks(text);
