import type {
	DiagnosticBundle,
	DiagnosticEventRecord,
	DiagnosticFault,
	Redacted,
	RedactionPolicy,
} from "./types.ts";

export { formatTextUtf8Bytes, truncateUtf8 } from "./utf8.ts";

const textDecoder = new TextDecoder("utf-8", { fatal: false });
const defaultPolicy: RedactionPolicy = { identityMode: "strict" };

const FORBIDDEN_KEYS = /* @__PURE__ */ new Set([
	"__proto__",
	"constructor",
	"prototype",
]);
const SENSITIVE_KEY_RE =
	/(?:^|[_-])(?:(?:proxy[_-]?)?authorization|(?:set[_-]?)?cookie|pass(?:word|wd)?|pwd|(?:client[_-]?)?secret|(?:(?:access|refresh|id|x[_-]?pupa[_-]?ctl|x[_-]?amz[_-]?security|aws[_-]?session)[_-]?)?token|(?:api|private)[_-]?key|apikey|(?:setup|entry)[_-]?(?:code|key)|database[_-]?url|connection[_-]?string|credentials?|x[_-]?api[_-]?key|x[_-]?amz[_-]?(?:signature|credential)|aws[_-]?secret[_-]?access[_-]?key)$/i;
const STRICT_ID_KEYS = /* @__PURE__ */ new Set([
	"displayname",
	"username",
	"hostname",
]);
const ALLOW_META_KEYS = /* @__PURE__ */ new Set([
	"tokencount",
	"maxtokens",
	"hastoken",
	"tokenrejected",
	"sessionstate",
	"sessionmode",
	"sessionexpired",
	"secretscount",
]);
const HEADER_NAMES = /* @__PURE__ */ new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"x-api-key",
	"x-pupa-ctl-token",
	"x-amz-security-token",
	"x-amz-signature",
	"x-amz-credential",
]);

const PUPA_TOKEN_EXACT_RE = /^(?:pss|pek|pmt|inv)_[A-Za-z0-9_-]{8,}$/;
const PUPA_TOKEN_RE =
	/(?<![A-Za-z0-9_-])(pss|pek|pmt|inv)(?:_|%5[Ff])[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const PUPA_SESSION_RE = /(pupa_session(?:=|%3[Dd]))([^;&\s"'\\<>]+)/gi;
const PUPA_ENTRY_RE = /(\/entry(?:\/|%2[Ff]))([A-Za-z0-9_-]{8,})/gi;
const QUERY_SECRET_RE =
	/([?&](?:key|token|secret|pass(?:word|wd)|sig(?:nature)?|(?:access|refresh)_token|x-amz-(?:signature|credential|security-token))(?:=|%3[Dd]))([^&#\s"'\\<>]+)/gi;
const URL_CRED_RE =
	/((?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp|https?):\/\/)([^:@/\s"'<>]{1,128}):([^@/\s"'<>]{1,256})@/gi;
const AUTH_SCHEME_RE =
	/\b(Bearer|Basic|Digest|Token)(?:[ \t]+|%20)([A-Za-z0-9._~+/=-]{6,})/gi;
const AWS4_RE =
	/\bAWS4-HMAC-SHA256\s+Credential=[^,\r\n]+,\s*SignedHeaders=[^,\r\n]+,\s*Signature=[0-9a-fA-F]{16,}/gi;
const HEADER_LINE_RE =
	/((?:^|[\r\n])[ \t]*(?:(?:proxy-)?authorization|(?:set-)?cookie|x-(?:api-key|pupa-ctl-token|amz-(?:security-token|signature|credential))))[ \t]*:[ \t]*[^\r\n]*/gi;
const JSON_FIELD_RE =
	/((?<!\\)"(?:(?:proxy-)?authorization|(?:set-)?cookie|pass(?:word|wd)|secret|(?:(?:access|refresh)_)?token|api_?key|setup_?code|entry_?key|database_?url|x-(?:pupa-ctl-token|api-key|amz-(?:security-token|signature|credential))|aws_secret_access_key)"[ \t]*:[ \t]*")([^"\\]{0,512}(?:\\.[^"\\]{0,512}){0,16})(")/gi;
const JSON_ESC_FIELD_RE =
	/(\\"(?:(?:proxy-)?authorization|(?:set-)?cookie|pass(?:word|wd)|secret|(?:(?:access|refresh)_)?token|api_?key|setup_?code|entry_?key|database_?url|x-(?:pupa-ctl-token|api-key|amz-(?:security-token|signature|credential))|aws_secret_access_key)\\"[ \t]*:[ \t]*\\")([^"\\]{0,512}(?:\\[^"][^"\\]{0,512}){0,16})(\\")/gi;
const JSON_HDR_ENTRY_RE =
	/((?<!\\)"name"[ \t]*:[ \t]*"(?:(?:proxy-)?authorization|(?:set-)?cookie|x-(?:api-key|pupa-ctl-token|amz-(?:security-token|signature|credential)))"[ \t]*,[ \t]*"value"[ \t]*:[ \t]*")([^"\\]{0,512}(?:\\.[^"\\]{0,512}){0,16})(")/gi;
const JSON_ESC_HDR_ENTRY_RE =
	/(\\"name\\"[ \t]*:[ \t]*\\"(?:(?:proxy-)?authorization|(?:set-)?cookie|x-(?:api-key|pupa-ctl-token|amz-(?:security-token|signature|credential)))\\"[ \t]*,[ \t]*\\"value\\"[ \t]*:[ \t]*\\")([^"\\]{0,512}(?:\\[^"][^"\\]{0,512}){0,16})(\\")/gi;
const GH_PAT_RE =
	/(?<![A-Za-z0-9_-])(?:gh[pousr]_|github_pat_)[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g;
const PROVIDER_KEY_RE =
	/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const JWT_RE =
	/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const PEM_RE =
	/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_HEAD_RE =
	/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[A-Za-z0-9+/=\r\n\\ ]{0,8192}/g;
const HOME_POSIX_RE = /(\/(?:Users|home)\/)[^/\s"'<>:,;)]+/g;
const HOME_WIN_RE = /([A-Za-z]:\\{1,2}Users\\{1,2})[^\\\s"'<>:,;)]+/g;
const EMAIL_RE =
	/\b[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24})\b/g;
const B64_SPAN_RE =
	/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{20,1024}={0,2}(?![A-Za-z0-9+/_-])/g;
const PCT_SPAN_RE = /(?:[^\s"'<>]*%[0-9A-Fa-f]{2}[^\s"'<>]*)/g;

const isLikelyAuth = (scheme: string, token: string): boolean =>
	scheme.toLowerCase() === "bearer" ||
	token.length >= 16 ||
	/[0-9+/=_-]/.test(token) ||
	(token.length >= 8 && /[a-z]/.test(token) && /[A-Z]/.test(token));

const isPlaceholder = (raw: string): boolean => {
	const u = raw.toUpperCase();
	return u === "[REDACTED]" || u.startsWith("[REDACTED_") || raw === "…";
};

const decodeBase64Utf8 = (b64: string): string => {
	const std = b64.replace(/-/g, "+").replace(/_/g, "/");
	const bin = atob(
		std.length % 4 === 0 ? std : std + "=".repeat(4 - (std.length % 4)),
	);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
	return textDecoder.decode(bytes);
};

export const findLeakedSecrets = (text: string): string[] => {
	const leaks: string[] = [];
	for (const m of text.matchAll(PUPA_TOKEN_RE)) {
		if (m[1] !== undefined) leaks.push(`${m[1]}_…`);
	}
	for (const [re, tag] of [
		[PUPA_SESSION_RE, "pupa_session=…"],
		[PUPA_ENTRY_RE, "/entry/…"],
		[QUERY_SECRET_RE, "query_secret_…"],
	] as const) {
		for (const m of text.matchAll(re)) {
			if (!isPlaceholder(m[2] ?? "")) leaks.push(tag);
		}
	}
	for (const m of text.matchAll(URL_CRED_RE)) {
		if (!(isPlaceholder(m[2] ?? "") && isPlaceholder(m[3] ?? ""))) {
			leaks.push("url_credentials_…");
		}
	}
	for (const m of text.matchAll(AUTH_SCHEME_RE)) {
		if (isLikelyAuth(m[1] ?? "", m[2] ?? "")) leaks.push("auth_scheme_…");
	}
	for (const [re, tag] of [
		[AWS4_RE, "aws4_auth_…"],
		[GH_PAT_RE, "gh_token_…"],
		[PROVIDER_KEY_RE, "api_key_…"],
		[AWS_KEY_RE, "aws_key_…"],
		[JWT_RE, "jwt_…"],
		[PEM_HEAD_RE, "pem_private_key_…"],
	] as const) {
		for (const _ of text.matchAll(re)) leaks.push(tag);
	}
	return leaks;
};

const hasDecodedSecret = (decoded: string): boolean => {
	if (decoded.length < 8) return false;
	if (findLeakedSecrets(decoded).length > 0) return true;
	for (const m of decoded.matchAll(JSON_FIELD_RE)) {
		if (!isPlaceholder(m[2] ?? "")) return true;
	}
	return false;
};

const scrubStringCore = (input: string, policy: RedactionPolicy): string => {
	let out = input;

	if (policy.extraLiteralSecrets !== undefined) {
		for (const secret of policy.extraLiteralSecrets) {
			if (secret.length >= 4) out = out.split(secret).join("[REDACTED_SECRET]");
		}
	}
	if (policy.workspaceRoots !== undefined && policy.workspaceRoots.length > 0) {
		const sorted = [...policy.workspaceRoots]
			.filter((r) => r.length > 1)
			.sort((a, b) => b.length - a.length);
		for (const root of sorted) out = out.split(root).join("<workspace>");
	}

	out = out
		.replace(PEM_RE, "[REDACTED_PRIVATE_KEY]")
		.replace(PEM_HEAD_RE, "[REDACTED_PRIVATE_KEY]")
		.replace(AWS4_RE, "AWS4-HMAC-SHA256 [REDACTED]")
		.replace(HEADER_LINE_RE, "$1: [REDACTED]")
		.replace(JSON_HDR_ENTRY_RE, "$1[REDACTED]$3")
		.replace(JSON_ESC_HDR_ENTRY_RE, "$1[REDACTED]$3")
		.replace(JSON_FIELD_RE, "$1[REDACTED]$3")
		.replace(JSON_ESC_FIELD_RE, "$1[REDACTED]$3")
		.replace(URL_CRED_RE, "$1[REDACTED]:[REDACTED]@")
		.replace(QUERY_SECRET_RE, "$1[REDACTED]")
		.replace(PUPA_SESSION_RE, "$1[REDACTED]")
		.replace(PUPA_ENTRY_RE, "$1[REDACTED]")
		.replace(AUTH_SCHEME_RE, (full, scheme: string, token: string) =>
			isLikelyAuth(scheme, token) ? `${scheme} [REDACTED]` : full,
		)
		.replace(PUPA_TOKEN_RE, "[REDACTED_TOKEN]")
		.replace(GH_PAT_RE, "[REDACTED_GH_TOKEN]")
		.replace(PROVIDER_KEY_RE, "[REDACTED_API_KEY]")
		.replace(AWS_KEY_RE, "[REDACTED_AWS_KEY]")
		.replace(JWT_RE, "[REDACTED_JWT]");

	if (out.includes("%")) {
		out = out.replace(PCT_SPAN_RE, (span) => {
			let cur =
				span.length <= 2048
					? span
					: `${span.slice(0, 1024)} ${span.slice(-1024)}`;
			for (let pass = 0; pass < 2; pass += 1) {
				if (!cur.includes("%")) break;
				let next: string;
				try {
					next = decodeURIComponent(cur);
				} catch {
					next = cur.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
						String.fromCharCode(Number.parseInt(hex, 16)),
					);
				}
				if (next === cur) break;
				if (hasDecodedSecret(next)) return "[REDACTED_URL_ENCODED_SECRET]";
				cur = next;
			}
			return span;
		});
	}

	out = out.replace(B64_SPAN_RE, (span) => {
		if (span.includes("REDACTED")) return span;
		try {
			const decoded = decodeBase64Utf8(span);
			if (hasDecodedSecret(decoded)) return "[REDACTED_BASE64_SECRET]";
			if (decoded.includes("%")) {
				try {
					if (hasDecodedSecret(decodeURIComponent(decoded))) {
						return "[REDACTED_BASE64_SECRET]";
					}
				} catch {}
			}
		} catch {}
		return span;
	});

	return out
		.replace(HOME_POSIX_RE, "$1<redacted>")
		.replace(HOME_WIN_RE, "$1<redacted>")
		.replace(EMAIL_RE, "<email-redacted>@$1");
};

export const scrubText = (
	input: string,
	policy: RedactionPolicy = defaultPolicy,
): string => {
	const maxChars = policy.maxStringChars ?? 8192;
	if (!Number.isFinite(maxChars)) return scrubStringCore(input, policy);
	if (input.length <= maxChars * 4) {
		const s = scrubStringCore(input, policy);
		if (s.length <= maxChars) return s;
		const head = Math.floor(maxChars * 0.7);
		const tail = Math.max(0, maxChars - head - 32);
		return `${s.slice(0, head)}...[TRUNCATED ${s.length - maxChars} chars]...${s.slice(-tail)}`;
	}
	const sliceLen = maxChars * 2;
	const headS = scrubStringCore(input.slice(0, sliceLen), policy);
	const tailS = scrubStringCore(input.slice(-sliceLen), policy);
	const head = Math.floor(maxChars * 0.7);
	const tail = Math.max(0, maxChars - head - 40);
	return `${headS.slice(0, head)}...[TRUNCATED_OVERSIZE ${input.length} chars]...${tailS.slice(-tail)}`;
};

const normKey = (key: string): string =>
	key.toLowerCase().replace(/[^a-z0-9]/g, "");

const isSensitiveKey = (key: string): boolean =>
	!ALLOW_META_KEYS.has(normKey(key)) && SENSITIVE_KEY_RE.test(key);

const isIdentityKey = (key: string, policy: RedactionPolicy): boolean => {
	const norm = normKey(key);
	return policy.identityMode === "strict"
		? STRICT_ID_KEYS.has(norm)
		: norm === "hostname";
};

const redactSensitiveLeaf = (
	value: unknown,
	walk: (v: unknown, depth: number) => unknown,
	depth: number,
): unknown => {
	if (typeof value === "string") {
		if (value === "[REDACTED]" || value === "[REDACTED_TOKEN]") return value;
		return PUPA_TOKEN_EXACT_RE.test(value) ? "[REDACTED_TOKEN]" : "[REDACTED]";
	}
	if (!Array.isArray(value)) return "[REDACTED]";
	const limit = Math.min(value.length, 64);
	const out: unknown[] = [];
	for (let i = 0; i < limit; i += 1) {
		let entry: unknown;
		try {
			entry = value[i];
		} catch {
			out.push("[UnreadableItem]");
			continue;
		}
		out.push(
			typeof entry === "string"
				? redactSensitiveLeaf(entry, walk, depth + 1)
				: walk(entry, depth + 1),
		);
	}
	if (value.length > limit)
		out.push(`[TRUNCATED ${value.length - limit} items]`);
	return Object.freeze(out);
};

const redactWithBudget = (
	raw: unknown,
	policy: RedactionPolicy,
	maxNodes: number,
): unknown => {
	const maxDepth = policy.maxDepth ?? 12;
	let nodes = 0;
	const ancestors = new Set<object>();

	const walkProp = (
		key: string,
		val: unknown,
		depth: number,
		forceSensitive: boolean,
	): unknown => {
		if (forceSensitive || isSensitiveKey(key)) {
			return redactSensitiveLeaf(val, walk, depth + 1);
		}
		if (isIdentityKey(key, policy)) return "[REDACTED_IDENTITY]";
		return walk(val, depth + 1);
	};

	const walk = (value: unknown, depth: number): unknown => {
		nodes += 1;
		if (nodes > maxNodes) return "[TRUNCATED_NODE_BUDGET]";
		if (value === null || value === undefined) return value ?? null;
		const t = typeof value;
		if (t === "string") return scrubText(value as string, policy);
		if (t === "boolean") return value;
		if (t === "number") {
			return Number.isFinite(value as number) ? value : String(value);
		}
		if (t === "bigint") return `${String(value)}n`;
		if (t === "symbol") return String(value);
		if (t === "function") return "[Function]";
		if (depth >= maxDepth) return "[TRUNCATED_MAX_DEPTH]";

		const obj = value as object;
		if (ancestors.has(obj)) return "[Circular]";
		if (obj instanceof String) return scrubText(obj.valueOf(), policy);
		if (obj instanceof Number) {
			const n = obj.valueOf();
			return Number.isFinite(n) ? n : String(n);
		}
		if (obj instanceof Boolean) return obj.valueOf();
		if (obj instanceof Date) {
			return Number.isNaN(obj.getTime()) ? "[InvalidDate]" : obj.toISOString();
		}
		if (obj instanceof URL) return scrubText(obj.href, policy);
		if (obj instanceof RegExp) return scrubText(obj.toString(), policy);
		if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) {
			return `[Binary ${obj.byteLength} bytes]`;
		}

		ancestors.add(obj);
		try {
			if (obj instanceof Error) {
				const out: Record<string, unknown> = Object.create(null);
				const rec = obj as unknown as Record<string, unknown>;
				out.name = scrubText(String(obj.name ?? "Error"), policy);
				out.message = scrubText(String(obj.message ?? ""), policy);
				if (typeof obj.stack === "string") {
					out.stack = scrubText(obj.stack, policy);
				}
				if (rec.code !== undefined) out.code = walk(rec.code, depth + 1);
				if ("cause" in obj && rec.cause !== undefined) {
					out.cause = walk(rec.cause, depth + 1);
				}
				let keys: string[] = [];
				try {
					keys = Object.keys(obj);
				} catch {
					return Object.freeze({ ...out });
				}
				for (const key of keys) {
					if (key in out || FORBIDDEN_KEYS.has(key)) continue;
					try {
						out[key] = walkProp(key, rec[key], depth, false);
					} catch {
						out[key] = "[UnreadableProperty]";
					}
				}
				return Object.freeze({ ...out });
			}

			if (Array.isArray(obj)) {
				if (
					obj.length === 2 &&
					typeof obj[0] === "string" &&
					HEADER_NAMES.has(obj[0].toLowerCase())
				) {
					return Object.freeze([obj[0], "[REDACTED]"]);
				}
				const out: unknown[] = [];
				const limit = Math.min(obj.length, 256);
				for (let i = 0; i < limit; i += 1) {
					try {
						out.push(walk(obj[i], depth + 1));
					} catch {
						out.push("[UnreadableItem]");
					}
				}
				if (obj.length > limit) {
					out.push(`[TRUNCATED ${obj.length - limit} items]`);
				}
				return Object.freeze(out);
			}

			if (obj instanceof Map) {
				const out: Record<string, unknown> = {};
				let count = 0;
				for (const [k, v] of obj.entries()) {
					if (count >= 128) {
						out.__truncated__ = `[TRUNCATED ${obj.size - count} entries]`;
						break;
					}
					const keyStr = scrubText(String(k), policy);
					if (FORBIDDEN_KEYS.has(keyStr)) continue;
					out[keyStr] = walkProp(keyStr, v, depth, false);
					count += 1;
				}
				return Object.freeze(out);
			}

			if (obj instanceof Set) {
				const out: unknown[] = [];
				let count = 0;
				for (const v of obj.values()) {
					if (count >= 128) {
						out.push(`[TRUNCATED ${obj.size - count} items]`);
						break;
					}
					out.push(walk(v, depth + 1));
					count += 1;
				}
				return Object.freeze(out);
			}

			let keys: string[];
			try {
				keys = Object.keys(obj);
			} catch {
				return "[UnreadableObject]";
			}

			let headerSensitive = false;
			try {
				const maybeName = (obj as Record<string, unknown>).name;
				if (
					typeof maybeName === "string" &&
					HEADER_NAMES.has(maybeName.toLowerCase())
				) {
					headerSensitive = true;
				}
			} catch {}

			const out: Record<string, unknown> = {};
			const limit = Math.min(keys.length, 256);
			for (let i = 0; i < limit; i += 1) {
				const key = keys[i];
				if (key === undefined || FORBIDDEN_KEYS.has(key)) continue;
				try {
					out[key] = walkProp(
						key,
						(obj as Record<string, unknown>)[key],
						depth,
						headerSensitive && key.toLowerCase() === "value",
					);
				} catch {
					out[key] = "[UnreadableProperty]";
				}
			}
			if (keys.length > limit) out.__truncated_keys__ = keys.length - limit;
			return Object.freeze(out);
		} finally {
			ancestors.delete(obj);
		}
	};

	return walk(raw, 0);
};

export const redactValue = (
	raw: unknown,
	policy: RedactionPolicy = defaultPolicy,
): unknown => redactWithBudget(raw, policy, policy.maxNodes ?? 4096);

const redactRecordSection = (
	record: Readonly<Record<string, unknown>>,
	policy: RedactionPolicy,
	nodeCap: number,
): Readonly<Record<string, unknown>> => {
	const redacted = redactWithBudget(record, policy, nodeCap);
	if (
		redacted !== null &&
		typeof redacted === "object" &&
		!Array.isArray(redacted)
	) {
		return redacted as Readonly<Record<string, unknown>>;
	}
	return Object.freeze({ value: redacted });
};

const scrubFlat = <T extends Record<string, unknown>>(
	obj: T,
	policy: RedactionPolicy,
): T => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v === undefined || FORBIDDEN_KEYS.has(k)) continue;
		if (typeof v === "string") out[k] = scrubText(v, policy);
		else if (typeof v === "number") {
			if (Number.isFinite(v)) out[k] = v;
		} else out[k] = v;
	}
	return Object.freeze(out) as T;
};

const redactFault = (
	fault: DiagnosticFault,
	policy: RedactionPolicy,
	errorNodeCap: number,
): DiagnosticFault => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(fault)) {
		if (v === undefined || FORBIDDEN_KEYS.has(k)) continue;
		if (k === "error") out[k] = redactWithBudget(v, policy, errorNodeCap);
		else if (typeof v === "string") out[k] = scrubText(v, policy);
		else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
	}
	return Object.freeze(out) as DiagnosticFault;
};

const redactEvent = (
	ev: DiagnosticEventRecord,
	policy: RedactionPolicy,
	eventNodeCap: number,
): DiagnosticEventRecord =>
	Object.freeze({
		at: scrubText(ev.at, policy),
		monoMs: Number.isFinite(ev.monoMs) ? ev.monoMs : 0,
		level: ev.level,
		domain: scrubText(ev.domain, policy),
		event: scrubText(ev.event, policy),
		...(ev.traceId !== undefined
			? {
					traceId: scrubText(
						ev.traceId,
						policy,
					) as DiagnosticEventRecord["traceId"],
				}
			: {}),
		...(ev.repeatCount !== undefined && Number.isFinite(ev.repeatCount)
			? { repeatCount: ev.repeatCount }
			: {}),
		fields: redactRecordSection(ev.fields, policy, eventNodeCap),
	});

export const redactDiagnosticBundle = (
	raw: DiagnosticBundle,
	policy: RedactionPolicy = defaultPolicy,
): Redacted<DiagnosticBundle> => {
	const sliceNodeCap = Math.min(policy.maxNodes ?? 512, 512);
	const eventNodeCap = Math.min(policy.maxNodes ?? 128, 128);
	const errorNodeCap = Math.min(policy.maxNodes ?? 512, 512);

	const slices: Record<string, Readonly<Record<string, unknown>>> = {};
	const entries = Object.entries(raw.slices);
	const sliceLimit = Math.min(entries.length, 64);
	for (let i = 0; i < sliceLimit; i += 1) {
		const pair = entries[i];
		if (pair === undefined) continue;
		const [name, data] = pair;
		if (FORBIDDEN_KEYS.has(name)) continue;
		const safeName = scrubText(name, policy);
		if (FORBIDDEN_KEYS.has(safeName)) continue;
		slices[safeName] = redactRecordSection(data, policy, sliceNodeCap);
	}

	const redacted: DiagnosticBundle = {
		schemaVersion: "1.0",
		generatedAt: scrubText(raw.generatedAt, policy),
		redactionVersion: "pupa.redacted.v1",
		surface: raw.surface,
		runtime: scrubFlat(raw.runtime, policy),
		causal: scrubFlat(raw.causal, policy),
		fault: redactFault(raw.fault, policy, errorNodeCap),
		slices: Object.freeze(slices),
		ringStats: Object.freeze({ ...raw.ringStats }),
		events: Object.freeze(
			raw.events.map((ev) => redactEvent(ev, policy, eventNodeCap)),
		),
		...(raw.contributorErrors !== undefined
			? {
					contributorErrors: Object.freeze(
						raw.contributorErrors.map((err) =>
							Object.freeze({
								id: scrubText(err.id, policy),
								reason: scrubText(err.reason, policy),
							}),
						),
					),
				}
			: {}),
	};

	return Object.freeze(redacted) as Redacted<DiagnosticBundle>;
};
