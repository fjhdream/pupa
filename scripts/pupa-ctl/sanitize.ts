const headerLinePattern =
	/((?:^|[\r\n])[ \t]*(?:cookie|set-cookie|authorization))[ \t]*:[ \t]*[^\r\n]*/gi;

const jsonHeaderFieldPattern =
	/("(?:cookie|set-cookie|authorization)"\s*:\s*")((?:\\.|[^"\\])*)"/gi;

const jsonHeaderEntryPattern =
	/("name"\s*:\s*"(?:cookie|set-cookie|authorization)"\s*,\s*"value"\s*:\s*")((?:\\.|[^"\\])*)"/gi;

const queryKeyPattern = /([?&]key=)[^&#"'\s\\]+/gi;

const sessionCookiePattern = /(pupa_session=)[^;\s"'\\]+/gi;

const prefixedTokenPattern =
	/(?<![A-Za-z0-9_-])(?:pss|pek|pmt|inv)_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

const leakTokenPattern =
	/(?<![A-Za-z0-9_-])(pss|pek|pmt|inv)_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

const leakSessionCookiePattern = /pupa_session=([^;\s"'\\]+)/gi;

const sensitiveHeaderKeys = new Set(["cookie", "set-cookie", "authorization"]);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

export const sanitizeText = (text: string): string =>
	text
		.replace(headerLinePattern, "$1: [REDACTED]")
		.replace(jsonHeaderFieldPattern, '$1[REDACTED]"')
		.replace(jsonHeaderEntryPattern, '$1[REDACTED]"')
		.replace(queryKeyPattern, "$1[REDACTED]")
		.replace(sessionCookiePattern, "$1[REDACTED]")
		.replace(prefixedTokenPattern, "[REDACTED_TOKEN]");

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

export const findLeakedSecrets = (text: string): string[] => {
	const leaks: string[] = [];
	for (const match of text.matchAll(leakTokenPattern)) {
		const prefix = match[1];
		if (prefix !== undefined) leaks.push(`${prefix}_…`);
	}
	for (const match of text.matchAll(leakSessionCookiePattern)) {
		const rawValue = match[1] ?? "";
		if (rawValue.toUpperCase() === "[REDACTED]" || rawValue === "…") continue;
		leaks.push("pupa_session=…");
	}
	return leaks;
};
