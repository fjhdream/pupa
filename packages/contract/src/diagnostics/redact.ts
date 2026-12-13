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
const JSON_KEY_P = `(?:[A-Za-z0-9_.-]{1,48}[_-])?(?:${SENSITIVE_FIELD_BODY})`;
const ALLOW_META_RE =
	/^(?:(?:token|secrets)count|maxtokens|hastoken|tokenrejected|session(?:state|mode|expired))$/;
const normKey = (key: string): string =>
	key.toLowerCase().replace(/[^a-z0-9]/g, "");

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
	/\bAWS4-HMAC-SHA256[ \t]+Credential=[^,\r\n]+,[ \t]*SignedHeaders=[^,\r\n]+,[ \t]*Signature=[0-9a-fA-F]{16,}/gi;
const HEADER_LINE_RE = new RegExp(
	`((?:^|[\\r\\n])[ \\t]*(?:${HDR_P}))[ \\t]*:[ \\t]*[^\\r\\n]*`,
	"gi",
);
const JSON_PLAIN_PREFIX_RE = new RegExp(
	`(?<!\\\\)"(?:(?:name"\\s*:\\s*"(?:${HDR_P})"\\s*,\\s*"value)|(${JSON_KEY_P}))"\\s*:\\s*`,
	"gi",
);
const ESC_WS = "(?:[ \\t\\r\\n]|\\\\[nrt])*";
const JSON_ESCAPED_PREFIX_RE = new RegExp(
	`\\\\"(?:(?:name\\\\"${ESC_WS}:${ESC_WS}\\\\"(?:${HDR_P})\\\\"${ESC_WS},${ESC_WS}\\\\"value)|(${JSON_KEY_P}))\\\\"${ESC_WS}:${ESC_WS}`,
	"gi",
);

type JsonSpanEnd =
	| {
			readonly kind: "closed";
			readonly end: number;
			readonly keepStart: number;
	  }
	| { readonly kind: "outer"; readonly end: number }
	| { readonly kind: "eof" };

const skipJsonStringEnd = (
	input: string,
	openIdx: number,
	escaped: boolean,
): JsonSpanEnd => {
	if (!escaped) {
		let i = openIdx + 1;
		while (i < input.length) {
			const ch = input.charCodeAt(i);
			if (ch === 92) {
				i += 2;
				continue;
			}
			if (ch === 34) return { kind: "closed", end: i + 1, keepStart: i };
			i += 1;
		}
		return { kind: "eof" };
	}
	const valStart = openIdx + 2;
	let i = valStart;
	while (i < input.length) {
		if (input.charCodeAt(i) === 34) {
			let bs = 0;
			for (let j = i - 1; j >= valStart && input.charCodeAt(j) === 92; j -= 1) {
				bs += 1;
			}
			if (bs % 2 === 0) return { kind: "outer", end: i };
			if (bs % 4 === 1) {
				return { kind: "closed", end: i + 1, keepStart: i - 1 };
			}
		}
		i += 1;
	}
	return { kind: "eof" };
};

const skipJsonContainerEnd = (
	input: string,
	openIdx: number,
	escaped: boolean,
):
	| { readonly kind: "closed"; readonly end: number }
	| { readonly kind: "outer"; readonly end: number }
	| { readonly kind: "eof" } => {
	let depth = 1;
	let i = openIdx + 1;
	while (i < input.length) {
		const ch = input.charCodeAt(i);
		if (!escaped) {
			if (ch === 34) {
				const s = skipJsonStringEnd(input, i, false);
				if (s.kind === "eof") return { kind: "eof" };
				i = s.end;
				continue;
			}
		} else {
			if (ch === 92 && i + 1 < input.length && input.charCodeAt(i + 1) === 34) {
				const s = skipJsonStringEnd(input, i, true);
				if (s.kind !== "closed") return s;
				i = s.end;
				continue;
			}
			if (ch === 92) {
				i += 2;
				continue;
			}
			if (ch === 34) return { kind: "outer", end: i };
		}
		if (ch === 91 || ch === 123) {
			depth += 1;
		} else if (ch === 93 || ch === 125) {
			depth -= 1;
			if (depth === 0) return { kind: "closed", end: i + 1 };
		}
		i += 1;
	}
	return { kind: "eof" };
};

const scrubJsonPass = (
	input: string,
	prefixRe: RegExp,
	escaped: boolean,
): string => {
	prefixRe.lastIndex = 0;
	let out = "";
	let cursor = 0;
	for (;;) {
		const m = prefixRe.exec(input);
		if (m === null) break;
		if (m[1] !== undefined && ALLOW_META_RE.test(normKey(m[1]))) continue;
		const valStart = prefixRe.lastIndex;
		if (valStart >= input.length) break;
		const first = input.charCodeAt(valStart);
		if (!escaped && first === 34) {
			const s = skipJsonStringEnd(input, valStart, false);
			out += input.slice(cursor, valStart + 1);
			out += "[REDACTED]";
			if (s.kind === "closed") {
				cursor = s.keepStart;
				prefixRe.lastIndex = s.end;
			} else {
				cursor = input.length;
				break;
			}
			continue;
		}
		if (
			escaped &&
			first === 92 &&
			valStart + 1 < input.length &&
			input.charCodeAt(valStart + 1) === 34
		) {
			const s = skipJsonStringEnd(input, valStart, true);
			out += input.slice(cursor, valStart + 2);
			out += "[REDACTED]";
			if (s.kind === "closed") {
				cursor = s.keepStart;
				prefixRe.lastIndex = s.end;
			} else if (s.kind === "outer") {
				cursor = s.end;
				prefixRe.lastIndex = s.end + 1;
			} else {
				cursor = input.length;
				break;
			}
			continue;
		}
		if (first === 91 || first === 123) {
			const c = skipJsonContainerEnd(input, valStart, escaped);
			const rep =
				first === 91
					? escaped
						? '[\\"[REDACTED]\\"]'
						: '["[REDACTED]"]'
					: escaped
						? '\\"[REDACTED]\\"'
						: '"[REDACTED]"';
			out += input.slice(cursor, valStart);
			out += rep;
			if (c.kind === "closed") {
				cursor = c.end;
				prefixRe.lastIndex = c.end;
			} else if (c.kind === "outer") {
				cursor = c.end;
				prefixRe.lastIndex = c.end + 1;
			} else {
				cursor = input.length;
				break;
			}
			continue;
		}
		if (first === 45 || (first >= 48 && first <= 57)) {
			let i = valStart + 1;
			while (i < input.length && /[0-9eE.+-]/.test(input[i] ?? "")) i += 1;
			out += input.slice(cursor, valStart);
			out += escaped ? '\\"[REDACTED]\\"' : '"[REDACTED]"';
			cursor = i;
			prefixRe.lastIndex = i;
		}
	}
	return cursor === 0 ? input : out + input.slice(cursor);
};

const scrubJsonSensitiveStrings = (input: string): string => {
	if (!input.includes('"')) return input;
	const plain = scrubJsonPass(input, JSON_PLAIN_PREFIX_RE, false);
	if (!plain.includes('\\"')) return plain;
	return scrubJsonPass(plain, JSON_ESCAPED_PREFIX_RE, true);
};
const GH_PAT_RE =
	/(?<![A-Za-z0-9_-])(?:gh[pousr]_|github_pat_)[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g;
const PROVIDER_KEY_RE =
	/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const JWT_RE =
	/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_HEAD_RE =
	/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[A-Za-z0-9+/=\r\n\\ ]*(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----)?/g;
const HOME_POSIX_RE = /(\/(?:Users|home)\/)[^/\s"'<>:,;)]+/g;
const HOME_WIN_RE = /([A-Za-z]:\\{1,2}Users\\{1,2})[^\\\s"'<>:,;)]+/g;
const EMAIL_RE =
	/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24})\b/g;
const B64_SPAN_RE =
	/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{20,1024}={0,2}(?![A-Za-z0-9+/_-])/g;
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
];

const scrubSecretPatterns = (input: string): string => {
	let out = scrubPemKeys(input);
	for (const [re, rep] of PRE_JSON_SECRET_RULES) out = out.replace(re, rep);
	out = scrubJsonSensitiveStrings(out);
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

const scrubStringCore = (input: string, policy: RedactionPolicy): string => {
	let out = input;
	if (policy.extraLiteralSecrets !== undefined) {
		for (const s of policy.extraLiteralSecrets) {
			if (s.length >= 4) out = out.replaceAll(s, "[REDACTED_SECRET]");
		}
	}
	if (policy.workspaceRoots?.length) {
		for (const root of [...policy.workspaceRoots]
			.filter((r) => r.length > 1)
			.sort((a, b) => b.length - a.length)) {
			out = out.replaceAll(root, "<workspace>");
		}
	}

	out = scrubSecretPatterns(out);

	if (out.includes("%") && PCT_HEX_RE.test(out)) {
		out = out.replace(NON_WS_SPAN_RE, (span) => {
			if (!span.includes("%") || !PCT_HEX_RE.test(span)) return span;
			let cur =
				span.length <= 2048
					? span
					: `${span.slice(0, 1024)} ${span.slice(-1024)}`;
			for (let pass = 0; pass < 2 && cur.includes("%"); pass += 1) {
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
			if (
				decoded.includes("%") &&
				hasDecodedSecret(decodeURIComponent(decoded))
			) {
				return "[REDACTED_BASE64_SECRET]";
			}
		} catch {}
		return span;
	});

	out = out
		.replace(HOME_POSIX_RE, "$1<redacted>")
		.replace(HOME_WIN_RE, "$1<redacted>");
	return out.includes("@") ? out.replace(EMAIL_RE, "<email-redacted>@$1") : out;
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
		return `${s.slice(0, head)}...[TRUNCATED ${s.length - max} chars]...${tail > 0 ? s.slice(-tail) : ""}`;
	}
	const h = scrubStringCore(input.slice(0, max * 2), policy);
	const cap = Math.max(0, max - 48);
	return scrubStringCore(
		`${h.slice(0, cap)}...[TRUNCATED_OVERSIZE ${input.length} chars]`,
		policy,
	);
};

const isSensitiveKey = (key: string): boolean =>
	!ALLOW_META_RE.test(normKey(key)) &&
	SENSITIVE_KEY_RE.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));

const isIdentityKey = (key: string, policy: RedactionPolicy): boolean => {
	const norm = normKey(key);
	return (
		norm === "hostname" ||
		(policy.identityMode === "strict" &&
			(norm === "displayname" || norm === "username"))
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
			if (k === undefined || Object.hasOwn(out, k) || isForbidden(k)) continue;
			try {
				out[k] = walkProp(
					k,
					src[k],
					depth,
					headerSens && k.toLowerCase() === "value",
				);
			} catch {
				out[k] = "[UnreadableProperty]";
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
				if (
					obj.length === 2 &&
					typeof obj[0] === "string" &&
					HDR_EXACT_RE.test(obj[0])
				) {
					return freeze([obj[0], "[REDACTED]"]);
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
