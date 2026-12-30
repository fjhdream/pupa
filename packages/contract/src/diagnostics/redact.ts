import { createFieldScrubber } from "./redact-fields.ts";
import { scrubJsonSensitiveValues } from "./redact-json.ts";
import type {
	DiagnosticBundle,
	DiagnosticEventRecord,
	Redacted,
	RedactionPolicy,
} from "./types.ts";

export { formatTextUtf8Bytes, truncateUtf8 } from "./utf8.ts";

const textDecoder = new TextDecoder("utf-8", { fatal: false });
const defaultPolicy: RedactionPolicy = { identityMode: "strict" };
const freeze = Object.freeze;

const isForbidden = (k: string): boolean =>
	k === "__proto__" || k === "constructor" || k === "prototype";

const HDR_P =
	"(?:proxy-)?authorization|(?:set-)?cookie|x-(?:api-key|pupa-ctl-token|amz-(?:security-token|signature|credential))";
const SENSITIVE_FIELD_BODY =
	`${HDR_P}|pass(?:word|wd)?|pwd|secrets?|client_secret|(?:(?:access|refresh|id|aws_session)_)?token|api_?key|(?:setup|entry)_?(?:code|key)|database_?url|aws_secret_access_key|private_key|connection_string|credentials?`.replace(
		/[-_]\??/g,
		"[_-]?",
	);
const HDR_EXACT_RE = new RegExp(`^(?:${HDR_P})$`, "i");
const SENSITIVE_KEY_RE = new RegExp(
	`(?:^|[_-])(?:${SENSITIVE_FIELD_BODY})$`,
	"i",
);
const ALLOW_META_RE =
	/^(?:(?:token|secrets)count|maxtokens|hastoken|tokenrejected|session(?:state|mode|expired))$/;
const normKey = (key: string): string =>
	key.toLowerCase().replace(/[^a-z0-9]/g, "");
const isSensitiveKey = (key: string): boolean =>
	!ALLOW_META_RE.test(normKey(key)) &&
	SENSITIVE_KEY_RE.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
const isSensitiveHeaderName = (name: string): boolean =>
	HDR_EXACT_RE.test(name);
const scrubFields = createFieldScrubber(SENSITIVE_FIELD_BODY, isSensitiveKey);

const PUPA_TOKEN_EXACT_RE = /^(?:pss|pek|pmt|inv)_[A-Za-z0-9_-]{8,}$/;
const PUPA_TOKEN_RE =
	/(?<![A-Za-z0-9_-])(pss|pek|pmt|inv)(?:_|%5[Ff])[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const PUPA_SESSION_RE = /(pupa_session(?:=|%3[Dd]))([^;&\s"'\\<>]+)/gi;
const PUPA_ENTRY_RE = /(\/entry(?:\/|%2[Ff]))([A-Za-z0-9_-]{8,})/gi;
const QUERY_SECRET_RE =
	/([?&#](?:key|api_?key|token|(?:access|refresh|id|auth)_?token|secret|client_secret|pass(?:word|wd)?|pwd|sig(?:nature)?|x-amz-(?:signature|credential|security-token))(?:=|%3[Dd]))([^&#\s"'\\<>]+)/gi;
const URL_CRED_RE =
	/([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)([^:@/\s"'<>]*):([^@/\s"'<>]+)@/gi;
const AUTH_SCHEME_RE =
	/\b(Bearer|Basic|Digest|Token)(?:[ \t]+|%20)([A-Za-z0-9._~+/=-]{6,})/gi;
const AWS4_RE =
	/\bAWS4-HMAC-SHA256\s+Credential=[^,\r\n]+,\s*SignedHeaders=[^,\r\n]+,\s*Signature=[0-9a-fA-F]{16,}/gi;
const HEADER_LINE_RE = new RegExp(
	`((?:^|[\\r\\n])[ \\t]*(?:${HDR_P}))[ \\t]*:[ \\t]*[^\\r\\n]*`,
	"gi",
);
/**
 * A header value in a line, up to a line break, an escaped line break, an
 * excluded character or the quote that ends a JSON string. A quote after "="
 * opens a quoted part of the value, unless what follows can only end a string.
 */
function headerValue(excluded: string): string {
	return `(?:[^\\r\\n"\\\\${excluded}]|(?:\\\\\\\\)*\\\\"|\\\\+(?![\\\\rn])|(?<==)"(?=[^\\s,:}\\]])(?:[^\\r\\n"\\\\${excluded}]|\\\\.)*"?)*`;
}
const HEADER_ARG_RE = new RegExp(
	`('(?:${HDR_P}))[ \\t]*:${headerValue("'")}`,
	"gi",
);
const HEADER_INLINE_RE = new RegExp(
	`((?:(?<![\\w'-])|(?<=\\\\[rn]))(?:${HDR_P}))[ \\t]*:${headerValue("")}`,
	"gi",
);
const GH_PAT_RE =
	/(?<![A-Za-z0-9_-])(?:gh[pousr]_|github_pat_)[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g;
const PROVIDER_KEY_RE =
	/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const JWT_RE =
	/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const TS_KEY_RE =
	/(?<![A-Za-z0-9_-])tskey-[a-z]{1,24}-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])|\b(?:node|disco|m)key:[0-9a-f]{64}\b/gi;
const TS_NET_RE =
	/(^|[^a-z0-9.-]|%[0-9a-f]{2})(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net\.?(?![a-z0-9_-])/gi;
const TS_C = "(?::|%3a)";
const TS_V4M = `(?:(?:0{1,4}${TS_C}){5}|${TS_C}{2})ffff${TS_C}`;
const TS_IPV4_RE = new RegExp(
	`(?<=^|[^0-9.]|%[0-9a-f]{2})(?:${TS_V4M})?100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.(\\d{1,3})\\.(\\d{1,3})(?=$|[^0-9.]|\\.(?!\\d)|%[0-9a-f]{2})`,
	"gi",
);
const TS_V6_RE = new RegExp(
	`(?<=^|[^0-9a-f:]|%[0-9a-f]{2})(?:${TS_V4M}64[4-7][0-9a-f]${TS_C}[0-9a-f]{1,4}|fd7a${TS_C}115c${TS_C}a1e0${TS_C}(?:[0-9a-f]{0,4}${TS_C}){0,4}[0-9a-f]{0,4})(?=$|[^0-9a-f:]|:(?![0-9a-f:])|%[0-9a-f]{2})`,
	"gi",
);
const TS_TAG = "<tailnet-redacted>";
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_HEAD_RE =
	/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:(?:[\r\n]|\\[rn])+[A-Za-z][A-Za-z0-9-]*:[^\r\n"\\]*)*(?:[A-Za-z0-9+/=\r\n ]|\\+(?![\\"]))*(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----)?/g;
const HOME_POSIX_RE = /(\/(?:Users|home)\/)[^/\s"'<>:,;)]+/g;
const HOME_WIN_RE = /([A-Za-z]:\\{1,2}Users\\{1,2})[^\\\s"'<>:,;)]+/g;
const EMAIL_RE =
	/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24})\b/g;
const B64_SPAN_RE =
	/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{20,}={0,2}(?![A-Za-z0-9+/_-])/g;
const PCT_HEX_RE = /%[0-9A-Fa-f]{2}/;
const NON_WS_SPAN_RE = /[^\s"'<>]+/g;

const scrubPemKeys = (input: string): string => {
	if (!input.includes("-----BEGIN ")) return input;
	let out = input;
	if (out.includes("-----END ")) {
		PEM_BEGIN_RE.lastIndex = 0;
		PEM_END_RE.lastIndex = 0;
		let res = "";
		let cursor = 0;
		let em = PEM_END_RE.exec(out);
		for (;;) {
			const bm = PEM_BEGIN_RE.exec(out);
			if (bm === null) break;
			const bEnd = PEM_BEGIN_RE.lastIndex;
			while (em !== null && em.index < bEnd) em = PEM_END_RE.exec(out);
			if (em === null) break;
			if (em.index - bEnd > 8192) continue;
			res += out.slice(cursor, bm.index);
			res += "[REDACTED_PRIVATE_KEY]";
			cursor = PEM_END_RE.lastIndex;
			PEM_BEGIN_RE.lastIndex = cursor;
		}
		if (cursor > 0) out = res + out.slice(cursor);
	}
	return out.includes("-----BEGIN ")
		? out.replace(PEM_HEAD_RE, "[REDACTED_PRIVATE_KEY]")
		: out;
};

const isLikelyAuth = (scheme: string, token: string): boolean =>
	scheme.toLowerCase() === "bearer" ||
	token.length >= 16 ||
	/[0-9+/=_-]/.test(token) ||
	(token.length >= 8 && /[a-z]/.test(token) && /[A-Z]/.test(token));

const isPlaceholder = (raw: string): boolean => {
	const u = raw.toUpperCase();
	return u === "[REDACTED]" || u.startsWith("[REDACTED_") || raw === "…";
};

const PRE_JSON_SECRET_RULES: readonly (readonly [RegExp, string])[] = [
	[AWS4_RE, "AWS4-HMAC-SHA256 [REDACTED]"],
	[HEADER_LINE_RE, "$1: [REDACTED]"],
];

const POST_JSON_SECRET_RULES: readonly (readonly [RegExp, string])[] = [
	[URL_CRED_RE, "$1[REDACTED]:[REDACTED]@"],
	[QUERY_SECRET_RE, "$1[REDACTED]"],
	[PUPA_SESSION_RE, "$1[REDACTED]"],
	[PUPA_ENTRY_RE, "$1[REDACTED]"],
];

const TOKEN_RULES: readonly (readonly [RegExp, string])[] = [
	[PUPA_TOKEN_RE, "[REDACTED_TOKEN]"],
	[GH_PAT_RE, "[REDACTED_GH_TOKEN]"],
	[PROVIDER_KEY_RE, "[REDACTED_API_KEY]"],
	[AWS_KEY_RE, "[REDACTED_AWS_KEY]"],
	[JWT_RE, "[REDACTED_JWT]"],
	[TS_KEY_RE, "[REDACTED_TS_KEY]"],
];

const scrubTailnetAddresses = (input: string): string => {
	let out = /\.ts\.net/i.test(input)
		? input.replace(TS_NET_RE, `$1${TS_TAG}`)
		: input;
	if (/fd7a|ffff/i.test(out)) {
		out = out.replace(TS_V6_RE, (full) =>
			full.replace(/%3a/gi, ":").split("::").length > 2 ? full : TS_TAG,
		);
	}
	if (out.includes("100.")) {
		out = out.replace(TS_IPV4_RE, (full, c: string, d: string) =>
			Number(c) <= 255 && Number(d) <= 255 ? TS_TAG : full,
		);
	}
	return out;
};

const scrubSecretPatterns = (input: string): string => {
	let out = scrubPemKeys(input);
	for (const [re, rep] of PRE_JSON_SECRET_RULES) out = out.replace(re, rep);
	out = scrubJsonSensitiveValues(out, isSensitiveKey, isSensitiveHeaderName);
	for (const [re, rep] of POST_JSON_SECRET_RULES) out = out.replace(re, rep);
	out = out.replace(AUTH_SCHEME_RE, (full, scheme: string, token: string) =>
		isLikelyAuth(scheme, token) ? `${scheme} [REDACTED]` : full,
	);
	for (const [re, rep] of TOKEN_RULES) out = out.replace(re, rep);
	return out;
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
		[TS_KEY_RE, "ts_key_…"],
		[PEM_HEAD_RE, "pem_private_key_…"],
	] as const) {
		for (const _ of text.matchAll(re)) leaks.push(tag);
	}
	return leaks;
};

const hasDecodedSecret = (decoded: string): boolean =>
	decoded.length >= 8 && scrubSecretPatterns(decoded) !== decoded;

const decodeBase64Utf8 = (b64: string): string => {
	const std = b64.replace(/-/g, "+").replace(/_/g, "/");
	const bin = atob(std.padEnd(Math.ceil(std.length / 4) * 4, "="));
	return textDecoder.decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

const decodePercentOnce = (input: string): string => {
	try {
		return decodeURIComponent(input);
	} catch {
		return input.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
	}
};

const hasPercentEncodedSecret = (input: string): boolean => {
	let cur = input;
	for (let pass = 0; pass < 5 && cur.includes("%"); pass += 1) {
		const next = decodePercentOnce(cur);
		if (next === cur) break;
		if (hasDecodedSecret(next)) return true;
		cur = next;
	}
	return false;
};

function longestFirst(texts: readonly string[]): string[] {
	return [...texts].sort((a, b) => b.length - a.length);
}

const scrubStringCore = (input: string, policy: RedactionPolicy): string => {
	let out = input;
	if (policy.extraLiteralSecrets !== undefined) {
		for (const s of longestFirst(policy.extraLiteralSecrets)) {
			if (s.length >= 4) out = out.replaceAll(s, "[REDACTED_SECRET]");
		}
	}
	if (policy.workspaceRoots?.length) {
		for (const root of longestFirst(policy.workspaceRoots)) {
			if (root.length > 1) out = out.replaceAll(root, "<workspace>");
		}
	}

	out = scrubSecretPatterns(out);

	if (out.includes("%") && PCT_HEX_RE.test(out)) {
		out = out.replace(NON_WS_SPAN_RE, (span) =>
			span.includes("%") &&
			PCT_HEX_RE.test(span) &&
			hasPercentEncodedSecret(span)
				? "[REDACTED_URL_ENCODED_SECRET]"
				: span,
		);
	}

	out = out.replace(B64_SPAN_RE, (span) => {
		if (/^REDACTED(?:_[A-Z0-9]+)*$/.test(span)) return span;
		try {
			const decoded = decodeBase64Utf8(span);
			if (
				hasDecodedSecret(decoded) ||
				(decoded.includes("%") &&
					PCT_HEX_RE.test(decoded) &&
					hasPercentEncodedSecret(decoded))
			) {
				return "[REDACTED_BASE64_SECRET]";
			}
		} catch {}
		return span;
	});

	out = out
		.replace(HOME_POSIX_RE, "$1<redacted>")
		.replace(HOME_WIN_RE, "$1<redacted>");
	if (out.includes("@")) {
		out = out.replace(EMAIL_RE, "<email-redacted>@$1");
	}
	if (policy.identityMode === "strict") {
		if (out.includes('"')) {
			out = scrubJsonSensitiveValues(
				out,
				isStrictTailscaleJsonKey,
				() => false,
			);
		}
		out = scrubTailnetAddresses(out);
	}
	// Last, because these can hide text that the rules above need to see.
	return scrubFields(
		out
			.replace(HEADER_ARG_RE, "$1: [REDACTED]")
			.replace(HEADER_INLINE_RE, "$1: [REDACTED]"),
	);
};

export const scrubText = (
	input: string,
	policy: RedactionPolicy = defaultPolicy,
): string => {
	const max = policy.maxStringChars ?? 8192;
	if (!Number.isFinite(max)) return scrubStringCore(input, policy);
	const head = Math.floor(max * 0.7);
	if (input.length <= max * 4) {
		const s = scrubStringCore(input, policy);
		if (s.length <= max) return s;
		const tail = Math.max(0, max - head - 32);
		return `${s.slice(0, head)}...[TRUNCATED ${s.length - head - tail} chars]...${tail > 0 ? s.slice(-tail) : ""}`;
	}
	const cap = Math.max(0, max - 48);
	let h = scrubStringCore(input.slice(0, max * 2), policy);
	if (h.length <= cap && !/\[REDACTED\w*\]$/.test(h)) {
		// The cut shows, and may have split a secret beyond recognition.
		let end = h.length;
		while (end > 0 && !/\s/.test(h.charAt(end - 1))) {
			end -= 1;
		}
		h = h.slice(0, end);
	}
	return scrubStringCore(
		`${h.slice(0, cap)}...[TRUNCATED_OVERSIZE ${input.length} chars]`,
		policy,
	);
};

const TS_ID_KEY_RE =
	/^(?:(?:tailscale)?stableid|tailnet(?:domain|name)|customderpname|peer(?:dns|host)name|derphost)$/;

const isStrictTailscaleJsonKey = (key: string): boolean =>
	TS_ID_KEY_RE.test(normKey(key));

const isIdentityKey = (key: string, policy: RedactionPolicy): boolean => {
	const norm = normKey(key);
	return (
		norm === "hostname" ||
		(policy.identityMode === "strict" &&
			(norm === "displayname" ||
				norm === "username" ||
				TS_ID_KEY_RE.test(norm)))
	);
};

const redactWithBudget = (
	raw: unknown,
	policy: RedactionPolicy,
	maxNodes: number,
): unknown => {
	const maxDepth = policy.maxDepth ?? 12;
	let nodes = 0;
	const ancestors = new Set<object>();

	const walkArray = (
		arr: unknown[],
		limit: number,
		mapItem: (item: unknown) => unknown,
	): readonly unknown[] => {
		const cap = Math.min(arr.length, limit);
		const out: unknown[] = [];
		for (let i = 0; i < cap; i += 1) {
			try {
				out.push(mapItem(arr[i]));
			} catch {
				out.push("[UnreadableItem]");
			}
		}
		if (arr.length > cap) out.push(`[TRUNCATED ${arr.length - cap} items]`);
		return freeze(out);
	};

	const redactLeaf = (v: unknown, depth: number): unknown => {
		if (++nodes > maxNodes) return "[REDACTED]";
		if (typeof v === "string") {
			return v === "[REDACTED]" || v === "[REDACTED_TOKEN]"
				? v
				: PUPA_TOKEN_EXACT_RE.test(v)
					? "[REDACTED_TOKEN]"
					: "[REDACTED]";
		}
		if (!Array.isArray(v)) return "[REDACTED]";
		if (depth >= maxDepth || ancestors.has(v)) return "[REDACTED]";
		if (v.length > 64) return freeze(["[REDACTED]"]);
		ancestors.add(v);
		try {
			const out: unknown[] = [];
			for (let i = 0; i < v.length; i += 1) {
				try {
					out.push(redactLeaf(v[i], depth + 1));
				} catch {
					out.push("[REDACTED]");
				}
			}
			return freeze(out);
		} finally {
			ancestors.delete(v);
		}
	};

	const walkProp = (
		key: string,
		val: unknown,
		depth: number,
		forceSensitive: boolean,
	): unknown =>
		forceSensitive || isSensitiveKey(key)
			? redactLeaf(val, depth + 1)
			: isIdentityKey(key, policy)
				? "[REDACTED_IDENTITY]"
				: walk(val, depth + 1);

	const copyProps = (
		src: Record<string, unknown>,
		out: Record<string, unknown>,
		keys: string[],
		depth: number,
		headerSens: boolean,
		limit: number,
	) => {
		for (let i = 0; i < limit; i += 1) {
			const k = keys[i];
			if (k === undefined) continue;
			const shown = scrubText(k, policy);
			if (Object.hasOwn(out, shown) || isForbidden(shown)) continue;
			try {
				out[shown] = walkProp(
					k,
					src[k],
					depth,
					headerSens && k.toLowerCase() === "value",
				);
			} catch {
				out[shown] = "[UnreadableProperty]";
			}
		}
	};

	const walk = (value: unknown, depth: number): unknown => {
		if (++nodes > maxNodes) return "[TRUNCATED_NODE_BUDGET]";
		if (value === null || value === undefined) return null;
		const t = typeof value;
		if (t === "string") return scrubText(value as string, policy);
		if (t === "boolean") return value;
		if (t === "number") return Number.isFinite(value) ? value : String(value);
		if (t === "bigint") return `${String(value)}n`;
		if (t === "symbol") return String(value);
		if (t === "function") return "[Function]";
		if (depth >= maxDepth) return "[TRUNCATED_MAX_DEPTH]";

		const obj = value as object;
		if (ancestors.has(obj)) return "[Circular]";
		if (
			obj instanceof String ||
			obj instanceof Number ||
			obj instanceof Boolean
		) {
			return walk(obj.valueOf(), depth);
		}
		if (obj instanceof Date) {
			return Number.isNaN(obj.getTime()) ? "[InvalidDate]" : obj.toISOString();
		}
		if (obj instanceof URL) return scrubText(obj.href, policy);
		if (obj instanceof RegExp) return scrubText(String(obj), policy);
		if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) {
			return `[Binary ${obj.byteLength} bytes]`;
		}

		ancestors.add(obj);
		try {
			if (obj instanceof Error) {
				const rec = obj as unknown as Record<string, unknown>;
				const out: Record<string, unknown> = {
					name: scrubText(String(obj.name ?? "Error"), policy),
					message: scrubText(String(obj.message ?? ""), policy),
				};
				if (typeof obj.stack === "string") {
					out.stack = scrubText(obj.stack, policy);
				}
				if (rec.code !== undefined) out.code = walk(rec.code, depth + 1);
				if ("cause" in obj && rec.cause !== undefined) {
					out.cause = walk(rec.cause, depth + 1);
				}
				try {
					const keys = Object.keys(obj);
					copyProps(rec, out, keys, depth, false, keys.length);
				} catch {}
				return freeze(out);
			}

			if (Array.isArray(obj)) {
				let first: unknown;
				try {
					if (obj.length === 2) first = obj[0];
				} catch {
					// walkArray marks an item that cannot be read.
				}
				if (typeof first === "string" && HDR_EXACT_RE.test(first)) {
					return freeze([first, "[REDACTED]"]);
				}
				return walkArray(obj, 256, (e) => walk(e, depth + 1));
			}

			if (obj instanceof Map) {
				const out: Record<string, unknown> = {};
				let n = 0;
				for (const [k, v] of obj) {
					if (n >= 128) {
						out.__truncated__ = `[TRUNCATED ${obj.size - n} entries]`;
						break;
					}
					const ks = scrubText(String(k), policy);
					if (!isForbidden(ks)) {
						out[ks] = walkProp(ks, v, depth, false);
						n += 1;
					}
				}
				return freeze(out);
			}

			if (obj instanceof Set) {
				const out: unknown[] = [];
				let n = 0;
				for (const v of obj) {
					if (n >= 128) {
						out.push(`[TRUNCATED ${obj.size - n} items]`);
						break;
					}
					out.push(walk(v, depth + 1));
					n += 1;
				}
				return freeze(out);
			}

			let keys: string[];
			try {
				keys = Object.keys(obj);
			} catch {
				return "[UnreadableObject]";
			}
			const rec = obj as Record<string, unknown>;
			let headerSens = false;
			try {
				headerSens =
					typeof rec.name === "string" && HDR_EXACT_RE.test(rec.name);
			} catch {}
			const out: Record<string, unknown> = {};
			const limit = Math.min(keys.length, 256);
			copyProps(rec, out, keys, depth, headerSens, limit);
			if (keys.length > limit) out.__truncated_keys__ = keys.length - limit;
			return freeze(out);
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
	const r = redactWithBudget(record, policy, nodeCap);
	return r !== null && typeof r === "object" && !Array.isArray(r)
		? (r as Readonly<Record<string, unknown>>)
		: freeze({ value: r });
};

const scrubFlat = <T extends Record<string, unknown>>(
	obj: T,
	policy: RedactionPolicy,
	errorCap?: number,
): T => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v === undefined || isForbidden(k)) continue;
		if (errorCap !== undefined && k === "error") {
			out[k] = redactWithBudget(v, policy, errorCap);
		} else if (typeof v === "string") {
			out[k] = scrubText(v, policy);
		} else if (typeof v !== "number" || Number.isFinite(v)) {
			out[k] = v;
		}
	}
	return freeze(out) as T;
};

export const redactDiagnosticBundle = (
	raw: DiagnosticBundle,
	policy: RedactionPolicy = defaultPolicy,
): Redacted<DiagnosticBundle> => {
	const cap = (n: number) => Math.min(policy.maxNodes ?? n, n);
	const sliceCap = cap(512);
	const eventCap = cap(128);

	const slices: Record<string, Readonly<Record<string, unknown>>> = {};
	for (const [name, data] of Object.entries(raw.slices).slice(0, 64)) {
		if (isForbidden(name)) continue;
		const safeName = scrubText(name, policy);
		if (!isForbidden(safeName)) {
			slices[safeName] = redactRecordSection(data, policy, sliceCap);
		}
	}

	return freeze({
		schemaVersion: "1.0" as const,
		generatedAt: scrubText(raw.generatedAt, policy),
		redactionVersion: "pupa.redacted.v1" as const,
		surface: raw.surface,
		runtime: scrubFlat(raw.runtime, policy),
		causal: scrubFlat(raw.causal, policy),
		fault: scrubFlat(raw.fault, policy, sliceCap),
		slices: freeze(slices),
		ringStats: freeze({ ...raw.ringStats }),
		events: freeze(
			raw.events.map(
				(ev): DiagnosticEventRecord =>
					freeze({
						...scrubFlat(ev, policy),
						monoMs: Number.isFinite(ev.monoMs) ? ev.monoMs : 0,
						fields: redactRecordSection(ev.fields, policy, eventCap),
					}),
			),
		),
		...(raw.contributorErrors !== undefined
			? {
					contributorErrors: freeze(
						raw.contributorErrors.map((err) => scrubFlat(err, policy)),
					),
				}
			: {}),
	}) as Redacted<DiagnosticBundle>;
};
