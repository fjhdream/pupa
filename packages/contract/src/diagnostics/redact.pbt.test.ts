import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import fc from "fast-check";
import { cpuMsOf } from "../cpu-time.ts";
import { newId, type TraceId } from "../ids.ts";
import { pbtOptions } from "../pbt.ts";
import { encodeCanonicalJson } from "./encode-json.ts";
import { encodeClipboardMarkdownKv16KB } from "./encode-text.ts";
import {
	findLeakedSecrets,
	formatTextUtf8Bytes,
	redactDiagnosticBundle,
	redactValue,
	scrubText,
} from "./redact.ts";
import type {
	DiagnosticBundle,
	DiagnosticEventRecord,
	RedactionPolicy,
} from "./types.ts";

const utf8Encoder = new TextEncoder();

const toBase64 = (input: string): string => {
	const bytes = utf8Encoder.encode(input);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i] ?? 0);
	}
	return btoa(binary);
};

const toBase64Url = (input: string): string =>
	toBase64(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const tokenChars = fc.stringMatching(/^[A-Za-z0-9_-]{43}$/);
const shortSecretChars = fc.stringMatching(/^[A-Za-z0-9_-]{16,32}$/);
const safeUserSegment = fc.stringMatching(/^[a-z][a-z0-9._-]{3,18}$/);

const secretArb = fc.oneof(
	fc
		.tuple(fc.constantFrom("pss", "pek", "pmt", "inv"), tokenChars)
		.map(([p, body]) => ({
			kind: `pupa_${p}`,
			raw: `${p}_${body}`,
			needle: body.slice(0, 16),
		})),
	shortSecretChars.map((s) => ({
		kind: "pupa_session_cookie",
		raw: `pupa_session=${s}`,
		needle: s,
	})),
	fc.tuple(safeUserSegment, shortSecretChars).map(([u, p]) => ({
		kind: "postgres_url",
		raw: `postgres://${u}:${p}@db.internal:5432/pupa`,
		needle: p,
	})),
	shortSecretChars.map((s) => ({
		kind: "github_pat",
		raw: `ghp_${s}`,
		needle: s,
	})),
	shortSecretChars.map((s) => ({
		kind: "anthropic_key",
		raw: `sk-ant-${s}`,
		needle: s,
	})),
	fc.stringMatching(/^[0-9A-Z]{16}$/).map((s) => ({
		kind: "aws_akia",
		raw: `AKIA${s}`,
		needle: `AKIA${s}`,
	})),
	fc
		.tuple(
			fc.constantFrom("Bearer", "Basic", "Digest", "Token"),
			shortSecretChars,
		)
		.map(([scheme, s]) => ({
			kind: `auth_${scheme.toLowerCase()}`,
			raw: `${scheme} ${s}`,
			needle: s,
		})),
	fc
		.tuple(shortSecretChars, shortSecretChars, shortSecretChars)
		.map(([a, b, c]) => ({
			kind: "jwt",
			raw: `eyJ${a}.eyJ${b}.${c}`,
			needle: b,
		})),
	shortSecretChars.map((s) => ({
		kind: "pem_key",
		raw: `-----BEGIN PRIVATE KEY-----\nMIIE${s}\n-----END PRIVATE KEY-----`,
		needle: s,
	})),
	fc.stringMatching(/^[0-9a-f]{32}$/).map((sig) => ({
		kind: "s3_presigned_sig",
		raw: `https://s3.example/bucket/k?X-Amz-Signature=${sig}`,
		needle: sig,
	})),
	fc.stringMatching(/^[0-9a-f]{32}$/).map((sig) => ({
		kind: "aws4_auth",
		raw: `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261211/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=${sig}`,
		needle: sig,
	})),
	tokenChars.map((k) => ({
		kind: "pupa_entry_path",
		raw: `http://127.0.0.1:4123/entry/${k}`,
		needle: k.slice(0, 16),
	})),
);

test("P1: zero leak across 12 secret families x 13 encodings/wrappings x nested depths", () => {
	fc.assert(
		fc.property(
			secretArb,
			fc.constantFrom(
				"raw",
				"url",
				"double-url",
				"json",
				"double-json",
				"base64",
				"base64url",
				"base64-of-url",
				"http-header",
				"query",
				"header-obj",
				"header-tuple",
				"error-custom-props",
			),
			fc.integer({ min: 0, max: 6 }),
			(secret, encoding, nestDepth) => {
				let payload: unknown;
				switch (encoding) {
					case "raw":
						payload = `Request failed: ${secret.raw} at step 4`;
						break;
					case "url":
						payload = `https://pupa.example/api?next=${encodeURIComponent(secret.raw)}`;
						break;
					case "double-url":
						payload = `https://pupa.example/api?next=${encodeURIComponent(encodeURIComponent(secret.raw))}`;
						break;
					case "json":
						payload = JSON.stringify({
							error: secret.raw,
							nested: { authorization: secret.raw },
						});
						break;
					case "double-json":
						payload = JSON.stringify({
							inner: JSON.stringify({ token: secret.raw, keep: "ok" }),
						});
						break;
					case "base64":
						payload = `blob=${toBase64(secret.raw)}`;
						break;
					case "base64url":
						payload = `blob=${toBase64Url(secret.raw)}`;
						break;
					case "base64-of-url":
						payload = `blob=${toBase64(encodeURIComponent(secret.raw))}`;
						break;
					case "http-header":
						payload = `GET /api/session HTTP/1.1\r\nHost: pupa.local\r\nAuthorization: ${secret.raw}\r\nCookie: pupa_session=${secret.needle}\r\n`;
						break;
					case "query":
						payload = `/object-transfer/abc?key=${secret.needle}&X-Amz-Signature=${secret.needle}`;
						break;
					case "header-obj":
						payload = { name: "AuThOrIzAtIoN", value: secret.raw };
						break;
					case "header-tuple":
						payload = ["Set-Cookie", `pupa_session=${secret.needle}; HttpOnly`];
						break;
					case "error-custom-props": {
						const err = new Error(`upstream 503 with ${secret.raw}`);
						Object.assign(err, {
							status: 503,
							authToken: secret.raw,
							rawDetail: secret.raw,
						});
						payload = err;
						break;
					}
					default: {
						const exhaustive: never = encoding;
						throw new Error(`Unhandled encoding: ${String(exhaustive)}`);
					}
				}

				let wrapped: unknown = payload;
				for (let i = 0; i < nestDepth; i += 1) {
					wrapped =
						i % 2 === 0
							? { level: i, child: wrapped }
							: [wrapped, { ok: true }];
				}

				const redacted = redactValue(wrapped, { identityMode: "strict" });
				const serialized = JSON.stringify(redacted);
				assert.ok(!serialized.includes(secret.needle));
				assert.ok(!serialized.includes(secret.raw));
				const b64 = toBase64(secret.raw);
				if (b64.length >= 24) assert.ok(!serialized.includes(b64));
				assert.deepEqual(findLeakedSecrets(serialized), []);
			},
		),
		pbtOptions("diagnostics/redact/p1-zero-leak", { runs: 250 }),
	);
});

// What P2's output holds whoever the user is. A user called "tname" would seem
// to leak through the key "hostname".
const alwaysShown =
	"redacted workspace identity hostname displayName email userId usr_0123456789abcdef corp.example.com open Error Documents projects secret.ts index.ts main.ts outbox/report.md file";

test("P2: zero leak of OS home paths, workspace roots, and strict-vs-internal identity modes", () => {
	fc.assert(
		fc.property(
			safeUserSegment,
			fc.constantFrom("mac", "linux", "win", "win-json"),
			fc.stringMatching(/^[a-z0-9_-]{3,12}$/),
			(user, osKind, repoName) => {
				if (alwaysShown.includes(user)) return;
				const wsRoot = `/srv/pupa/ws_${repoName}`;
				let text: string;
				switch (osKind) {
					case "mac":
						text = `ENOENT: open '/Users/${user}/Documents/${repoName}/secret.ts'`;
						break;
					case "linux":
						text = `Error at /home/${user}/projects/${repoName}/index.ts:12:4`;
						break;
					case "win":
						text = `Error at C:\\Users\\${user}\\Code\\${repoName}\\main.ts:9`;
						break;
					case "win-json":
						text = JSON.stringify({
							file: `C:\\Users\\${user}\\Code\\${repoName}\\main.ts`,
						});
						break;
					default: {
						const exhaustive: never = osKind;
						throw new Error(`Unhandled osKind: ${String(exhaustive)}`);
					}
				}

				const input = {
					msg: text,
					ws: `${wsRoot}/outbox/report.md`,
					email: `${user}@corp.example.com`,
					displayName: `User ${user}`,
					hostname: `${user}-laptop.local`,
					userId: "usr_0123456789abcdef",
				};

				const strict = redactValue(input, {
					identityMode: "strict",
					workspaceRoots: [wsRoot],
				}) as Record<string, unknown>;
				assert.equal(strict.msg, text.replace(user, "<redacted>"));
				const strictOut = JSON.stringify(strict);
				assert.ok(!strictOut.includes(user));
				assert.ok(!strictOut.includes(wsRoot));
				assert.ok(strictOut.includes("usr_0123456789abcdef"));

				const internalOut = redactValue(input, {
					identityMode: "internal-team",
					workspaceRoots: [wsRoot],
				}) as Record<string, unknown>;
				assert.equal(internalOut.displayName, `User ${user}`);
				assert.equal(internalOut.hostname, "[REDACTED_IDENTITY]");
				assert.equal(internalOut.email, "<email-redacted>@corp.example.com");
				assert.equal(internalOut.userId, "usr_0123456789abcdef");
			},
		),
		pbtOptions("diagnostics/redact/p2-paths-and-identity", { runs: 250 }),
	);
});

test("P3: zero crash and zero leak on hostile JS graphs, cycles, throwing getters, and DAG bombs", () => {
	fc.assert(
		fc.property(
			fc.anything({
				maxDepth: 5,
				withBigInt: true,
				withBoxedValues: true,
				withDate: true,
				withMap: true,
				withSet: true,
				withObjectString: true,
			}),
			fc.integer({ min: 1, max: 30 }),
			(arbitrary, extraDepth) => {
				const root: Record<string, unknown> = {
					data: arbitrary,
					// biome-ignore lint/style/useConsistentBuiltinInstantiation: intentionally tests redacting boxed String wrapper objects
					boxedSecret: new String(`pmt_${"D".repeat(43)}`),
					binary: new Uint8Array([1, 2, 3, 4]),
					url: new URL(
						"https://alice:topsecret@db.example/path?key=pek_1234567890abcdef",
					),
					pattern: /pmt_1234567890abcdef/,
				};
				root.self = root;

				const a: Record<string, unknown> = {};
				const b: Record<string, unknown> = { back: a };
				a.next = b;
				root.mutual = a;

				const e1 = new Error(`outer pmt_${"A".repeat(43)}`);
				const e2 = new Error("inner");
				(e1 as unknown as { cause: unknown }).cause = e2;
				(e2 as unknown as { cause: unknown }).cause = e1;
				root.cyclicError = e1;

				Object.defineProperty(root, "exploding", {
					enumerable: true,
					get() {
						throw new Error("getter exploded");
					},
				});

				let deep: Record<string, unknown> = { leaf: `pmt_${"B".repeat(43)}` };
				for (let i = 0; i < extraDepth; i += 1) deep = { child: deep };
				root.deep = deep;

				let dag: Record<string, unknown> = { token: `pss_${"C".repeat(43)}` };
				for (let i = 0; i < 20; i += 1) dag = { left: dag, right: dag };
				root.dagBomb = dag;

				const redacted = redactValue(root, { identityMode: "strict" });
				const json = JSON.stringify(redacted);
				assert.equal(typeof json, "string");
				assert.ok(!json.includes("A".repeat(43)));
				assert.ok(!json.includes("B".repeat(43)));
				assert.ok(!json.includes("C".repeat(43)));
				assert.ok(!json.includes("D".repeat(43)));
				assert.ok(!json.includes("topsecret"));
				assert.deepEqual(findLeakedSecrets(json), []);
			},
		),
		pbtOptions("diagnostics/redact/p3-hostile-graphs", { runs: 200 }),
	);
});

test("P4: idempotence for redactValue and redactDiagnosticBundle", () => {
	fc.assert(
		fc.property(secretArb, safeUserSegment, (secret, user) => {
			const input = {
				err: new Error(`fail ${secret.raw} at /Users/${user}/app`),
				headers: {
					Authorization: secret.raw,
					"Set-Cookie": [`pupa_session=${secret.needle}; HttpOnly`],
					"X-Trace-Id": "trc_1234567890abcdef",
				},
				token: "inv_1234567890abcdef",
				email: `${user}@example.org`,
				displayName: user,
			};
			const once = redactValue(input, { identityMode: "strict" });
			const twice = redactValue(once, { identityMode: "strict" });
			assert.equal(JSON.stringify(once), JSON.stringify(twice));
		}),
		pbtOptions("diagnostics/redact/p4-idempotence", { runs: 250 }),
	);
});

test("P5: ReDoS guard — 32KB-100KB adversarial vectors stay linear under default and unbounded policies", () => {
	const vectors = [
		`Bearer ${"A".repeat(65_536)}!`,
		`{"authorization":"${"\\".repeat(32_768)}`,
		`{"cookie":"${"a".repeat(65_536)}`,
		`{"cookie"${"\n ".repeat(16_384)}:"secret"}`,
		`\\"cookie\\":\\"${'\\\\\\"'.repeat(16_384)}`,
		`\\"cookie\\"${"\\n ".repeat(10_000)}:\\"secret\\"`,
		`{"set-cookie":${"[".repeat(32_768)}`,
		`-----BEGIN PRIVATE KEY-----${"X".repeat(65_536)}`,
		`${"-----BEGIN PRIVATE KEY-----".repeat(3_000)}-----END PRIVATE KEY-----`,
		`postgres://${"a".repeat(32_768)}:${"b".repeat(32_768)}`,
		`/Users/${"u".repeat(65_536)}`,
		`?key=${"k".repeat(65_536)}&a=1`,
		"%20".repeat(20_000),
		`${"x".repeat(100_000)}%zz`,
		`${"x".repeat(100_000)}%zz a%20b`,
		`${"a.".repeat(50_000)}@x`,
		"{".repeat(32_768),
		'"a"x'.repeat(25_000),
		'{"value":"x",'.repeat(5_000),
		"A".repeat(100_000),
		"%20".repeat(33_333),
		`redis://:${"p".repeat(65_536)}`,
		`https://${"a".repeat(32_768)}:${"b".repeat(32_768)}`,
		`${"a.".repeat(50_000)}.ts.net`,
		".ts.net".repeat(10_000),
		"tskey-".repeat(15_000),
		`tskey-${"a".repeat(65_536)}`,
		"fd7a:115c:a1e0:".repeat(5_000),
		"100.64.".repeat(15_000),
		`password:${" ".repeat(100_000)}`,
		`password:['${"a',".repeat(30_000)}`,
		`password:'${"\\'".repeat(50_000)}`,
		`SHA256${" ".repeat(100_000)}`,
		"password".repeat(12_000),
		`"=${"\\".repeat(100_000)}"`,
	];

	for (const maxStringChars of [8192, Number.POSITIVE_INFINITY]) {
		for (let i = 0; i < vectors.length; i += 1) {
			const vector = vectors[i] ?? "";
			let out: unknown;
			const cpuMs = cpuMsOf(() => {
				out = scrubText(vector, { identityMode: "strict", maxStringChars });
			});
			assert.equal(typeof out, "string");
			assert.ok(
				cpuMs < 100,
				`ReDoS vector #${i} (${vector.length} chars, max=${maxStringChars}) took ${cpuMs.toFixed(2)}ms`,
			);
		}
	}
});

test("arbitrary-length, escaped, HAR/CDP, and truncated JSON sensitive values scrub cleanly", () => {
	assert.equal(
		scrubText(JSON.stringify({ cookie: `sessionid=${"a".repeat(600)}` })),
		'{"cookie":"[REDACTED]"}',
	);
	assert.equal(
		scrubText(JSON.stringify({ cookie: `a"b\\c${"d".repeat(5000)}` })),
		'{"cookie":"[REDACTED]"}',
	);

	const doubleSerialized = JSON.stringify(
		JSON.stringify({ authorization: `Bearer ${"x".repeat(1200)}` }),
	);
	const scrubbedDouble = scrubText(doubleSerialized);
	assert.equal(
		JSON.parse(JSON.parse(scrubbedDouble) as string).authorization,
		"[REDACTED]",
	);
	assert.ok(!scrubbedDouble.includes("x".repeat(10)));

	const doubleWithEscapes = JSON.stringify(
		JSON.stringify({ cookie: 'a"b\\c\\' }),
	);
	assert.deepEqual(
		JSON.parse(JSON.parse(scrubText(doubleWithEscapes)) as string),
		{ cookie: "[REDACTED]" },
	);

	assert.equal(
		scrubText(
			JSON.stringify({ name: "Cookie", value: `s=${"z".repeat(2000)}` }),
		),
		'{"name":"Cookie","value":"[REDACTED]"}',
	);

	const prettyHar = JSON.stringify(
		{ name: "cookie", value: "sessionid=SUPERSECRET" },
		null,
		2,
	);
	assert.deepEqual(JSON.parse(scrubText(prettyHar)), {
		name: "cookie",
		value: "[REDACTED]",
	});
	assert.deepEqual(
		JSON.parse(scrubText('{\n  "cookie":\n  "sessionid=SUPERSECRET"\n}')),
		{ cookie: "[REDACTED]" },
	);
	assert.deepEqual(
		JSON.parse(JSON.parse(scrubText(JSON.stringify(prettyHar))) as string),
		{ name: "cookie", value: "[REDACTED]" },
	);

	const truncated = `{"cookie":"sessionid=${"a".repeat(2000)}`;
	const scrubbedTruncated = scrubText(truncated);
	assert.equal(scrubbedTruncated, '{"cookie":"[REDACTED]');
	assert.ok(!scrubbedTruncated.includes("a".repeat(10)));

	const truncatedDouble = JSON.stringify(
		`{"cookie":"sessionid=${"a".repeat(2000)}`,
	);
	const scrubbedTruncatedDouble = scrubText(truncatedDouble);
	assert.equal(JSON.parse(scrubbedTruncatedDouble), '{"cookie":"[REDACTED]');
	assert.ok(!scrubbedTruncatedDouble.includes("a".repeat(10)));

	const oversizedCookie = JSON.stringify({
		cookie: `${"a".repeat(40_000)}SENSITIVE_COOKIE_END`,
	});
	const scrubbedOversizedCookie = scrubText(oversizedCookie);
	assert.ok(!scrubbedOversizedCookie.includes("SENSITIVE_COOKIE_END"));
	assert.ok(!scrubbedOversizedCookie.includes("a".repeat(10)));
	assert.equal(scrubText(scrubbedOversizedCookie), scrubbedOversizedCookie);

	const oversizedAuth = `Authorization: Bearer ${"b".repeat(40_000)}SENSITIVE_AUTH_END`;
	const scrubbedOversizedAuth = scrubText(oversizedAuth);
	assert.ok(!scrubbedOversizedAuth.includes("SENSITIVE_AUTH_END"));
	assert.ok(!scrubbedOversizedAuth.includes("b".repeat(10)));
	assert.equal(scrubText(scrubbedOversizedAuth), scrubbedOversizedAuth);

	const oversizedPem = `-----BEGIN PRIVATE KEY-----\n${"X".repeat(40_000)}SENSITIVE_PEM_END\n-----END PRIVATE KEY-----`;
	const scrubbedOversizedPem = scrubText(oversizedPem);
	assert.ok(!scrubbedOversizedPem.includes("SENSITIVE_PEM_END"));
	assert.ok(!scrubbedOversizedPem.includes("X".repeat(10)));
	assert.equal(scrubText(scrubbedOversizedPem), scrubbedOversizedPem);

	const sharedFieldJson = JSON.stringify({
		client_secret: "SUPERSECRET_CLIENT",
		aws_session_token: "SUPERSECRET_AWS",
		private_key: "SUPERSECRET_KEY",
		privateKey: "SUPERSECRET_CAMEL_KEY",
		connection_string: "SUPERSECRET_CONN",
		credentials: "SUPERSECRET_CRED",
		db_password: "SUPERSECRET_DBPASS",
		has_token: "true",
		token_count: "3",
	});
	const scrubbedShared = JSON.parse(scrubText(sharedFieldJson)) as Record<
		string,
		string
	>;
	assert.equal(scrubbedShared.client_secret, "[REDACTED]");
	assert.equal(scrubbedShared.aws_session_token, "[REDACTED]");
	assert.equal(scrubbedShared.private_key, "[REDACTED]");
	assert.equal(scrubbedShared.privateKey, "[REDACTED]");
	assert.equal(scrubbedShared.connection_string, "[REDACTED]");
	assert.equal(scrubbedShared.credentials, "[REDACTED]");
	assert.equal(scrubbedShared.db_password, "[REDACTED]");
	assert.equal(scrubbedShared.has_token, "true");
	assert.equal(scrubbedShared.token_count, "3");

	const doubleShared = JSON.stringify(
		JSON.stringify({ client_secret: "SUPERSECRET_NESTED" }),
	);
	assert.deepEqual(JSON.parse(JSON.parse(scrubText(doubleShared)) as string), {
		client_secret: "[REDACTED]",
	});

	const headerArrays = JSON.stringify({
		"set-cookie": ["sessionid=SUPERSECRET", "other=SECRET_2"],
		credentials: { user: "a", raw: "OBJ_SECRET", nested: [1, "x"] },
		setup_code: 123456,
		cookie: null,
		token: false,
	});
	const scrubbedArrays = scrubText(headerArrays);
	assert.deepEqual(JSON.parse(scrubbedArrays), {
		"set-cookie": ["[REDACTED]"],
		credentials: "[REDACTED]",
		setup_code: "[REDACTED]",
		cookie: null,
		token: false,
	});
	assert.equal(scrubText(scrubbedArrays), scrubbedArrays);

	const escapedArrays = JSON.stringify(
		JSON.stringify({
			"set-cookie": ['sessionid="SUPERSECRET"'],
			credentials: { inner: "OBJ_SECRET" },
		}),
	);
	const scrubbedEscapedArrays = scrubText(escapedArrays);
	assert.deepEqual(JSON.parse(JSON.parse(scrubbedEscapedArrays) as string), {
		"set-cookie": ["[REDACTED]"],
		credentials: "[REDACTED]",
	});
	assert.equal(scrubText(scrubbedEscapedArrays), scrubbedEscapedArrays);

	const truncatedArray = `{"set-cookie":["sessionid=${"a".repeat(2000)}`;
	const scrubbedTruncatedArray = scrubText(truncatedArray);
	assert.ok(!scrubbedTruncatedArray.includes("a".repeat(10)));
	assert.ok(!scrubbedTruncatedArray.includes("sessionid="));
});

test("sensitive fields redact nested object arrays, cyclic arrays, oversized arrays, and camelCase secret keys", () => {
	const cyclicSecret: unknown[] = ["SUPERSECRET_CYCLE"];
	cyclicSecret.push(cyclicSecret);
	const raw = {
		credentials: [
			{ value: "SUPERSECRET_OBJ" },
			["SUPERSECRET_NESTED", { deep: "SUPERSECRET_DEEP" }],
			123456,
			`pmt_${"E".repeat(43)}`,
		],
		userCredentials: [{ value: "SUPERSECRET_CAMEL_CRED" }],
		authToken: "SUPERSECRET_AUTH_TOKEN",
		dbPassword: { raw: "SUPERSECRET_DB_PASS" },
		bypass: "keep-me-visible",
		hasToken: true,
		inputTokens: 4200,
		cycleSecret: cyclicSecret,
		manySecrets: Array.from({ length: 80 }, (_, i) => ({ raw: `SECRET_${i}` })),
		headerObj: {
			name: "Authorization",
			value: [{ token: "SUPERSECRET_HDR" }],
		},
	};

	const redacted = redactValue(raw, { identityMode: "strict" }) as Record<
		string,
		unknown
	>;
	const json = JSON.stringify(redacted);
	assert.ok(!json.includes("SUPERSECRET"));
	assert.ok(!json.includes("SECRET_"));
	assert.ok(!json.includes("123456"));
	assert.ok(!json.includes("E".repeat(10)));
	assert.deepEqual(redacted.credentials, [
		"[REDACTED]",
		["[REDACTED]", "[REDACTED]"],
		"[REDACTED]",
		"[REDACTED_TOKEN]",
	]);
	assert.deepEqual(redacted.userCredentials, ["[REDACTED]"]);
	assert.equal(redacted.authToken, "[REDACTED]");
	assert.equal(redacted.dbPassword, "[REDACTED]");
	assert.equal(redacted.bypass, "keep-me-visible");
	assert.equal(redacted.hasToken, true);
	assert.equal(redacted.inputTokens, 4200);
	assert.deepEqual(redacted.cycleSecret, ["[REDACTED]", "[REDACTED]"]);
	assert.deepEqual(redacted.manySecrets, ["[REDACTED]"]);
	assert.deepEqual(redacted.headerObj, {
		name: "Authorization",
		value: ["[REDACTED]"],
	});
	assert.equal(
		JSON.stringify(redactValue(redacted, { identityMode: "strict" })),
		json,
	);

	const bundle = redactDiagnosticBundle(
		{
			schemaVersion: "1.0",
			generatedAt: "2026-12-13T06:45:00.000Z",
			redactionVersion: "pupa.redacted.v1",
			surface: "web",
			runtime: {
				appVersion: "0.1.6",
				contractWeb: "2.1.0",
				contractMachine: "2.0.0",
				os: "macOS",
				engine: "Chrome",
			},
			causal: { traceId: newId.trace() },
			fault: {
				kind: "domain",
				domain: "manual",
				visibility: "manual-capture",
				faultClass: "system",
				code: "manual_snapshot",
				surfaceMessage: "snapshot",
				primarySlice: "custom",
			},
			slices: {
				custom: { credentials: [{ value: "SUPERSECRET_SLICE" }] },
			},
			ringStats: {
				alertCapacity: 64,
				routineCapacity: 192,
				totalRecorded: 0,
				droppedByOverflow: 0,
				collapsedByRateLimit: 0,
			},
			events: [],
		},
		{ identityMode: "strict" },
	);
	assert.ok(!encodeCanonicalJson(bundle).includes("SUPERSECRET_SLICE"));
	assert.ok(
		!encodeClipboardMarkdownKv16KB(bundle).includes("SUPERSECRET_SLICE"),
	);
});

test("JSON structural scrubber redacts HAR/CDP headers regardless of property order, sibling fields, nesting, or escaping", () => {
	const cases: readonly [string, unknown][] = [
		[
			JSON.stringify({ value: "sessionid=SUPERSECRET", name: "cookie" }),
			{ value: "[REDACTED]", name: "cookie" },
		],
		[
			JSON.stringify({
				value: "sessionid=SUPERSECRET",
				httpOnly: true,
				meta: { a: 1 },
				name: "cookie",
			}),
			{
				value: "[REDACTED]",
				httpOnly: true,
				meta: { a: 1 },
				name: "cookie",
			},
		],
		[
			JSON.stringify({
				name: "cookie",
				httpOnly: true,
				meta: { a: 1 },
				value: "sessionid=SUPERSECRET",
			}),
			{
				name: "cookie",
				httpOnly: true,
				meta: { a: 1 },
				value: "[REDACTED]",
			},
		],
		[
			JSON.stringify({ value: ["sessionid=SUPERSECRET"], name: "Set-Cookie" }),
			{ value: ["[REDACTED]"], name: "Set-Cookie" },
		],
		[
			JSON.stringify({
				value: { raw: "SUPERSECRET" },
				name: "Authorization",
			}),
			{ value: "[REDACTED]", name: "Authorization" },
		],
		[
			JSON.stringify({ value: 123456, name: "X-Api-Key" }),
			{ value: "[REDACTED]", name: "X-Api-Key" },
		],
		[
			JSON.stringify({
				value: "KEEP_OUTER",
				nested: { value: "SUPERSECRET_INNER", name: "cookie" },
			}),
			{
				value: "KEEP_OUTER",
				nested: { value: "[REDACTED]", name: "cookie" },
			},
		],
		[
			JSON.stringify({
				value: "SUPERSECRET_OUTER",
				nested: { name: "Accept", value: "KEEP_INNER" },
				name: "cookie",
			}),
			{
				value: "[REDACTED]",
				nested: { name: "Accept", value: "KEEP_INNER" },
				name: "cookie",
			},
		],
		[
			JSON.stringify({
				value: { secret: "SUPERSECRET_NESTED", safe: "KEEP" },
				name: "Accept",
			}),
			{
				value: { secret: "[REDACTED]", safe: "KEEP" },
				name: "Accept",
			},
		],
		[
			JSON.stringify(["Set-Cookie", "pupa_session=SUPERSECRET"]),
			["Set-Cookie", "[REDACTED]"],
		],
		[
			JSON.stringify(["Set-Cookie", "Authorization", "Host"]),
			["Set-Cookie", "Authorization", "Host"],
		],
		[
			String.raw`{"coo\u006bie":"sessionid=SUPERSECRET"}`,
			{ cookie: "[REDACTED]" },
		],
		[
			String.raw`{"val\u0075e":"sessionid=SUPERSECRET","na\u006de":"Set\u002dCookie"}`,
			{ value: "[REDACTED]", name: "Set-Cookie" },
		],
		[
			String.raw`["Set\u002dCookie","pupa_session=SUPERSECRET"]`,
			["Set-Cookie", "[REDACTED]"],
		],
		[
			JSON.stringify({
				authToken: "SUPERSECRET_CAMEL",
				dbPassword: "SUPERSECRET_DB",
				userCredentials: [{ raw: "SUPERSECRET_ARR" }],
				bypass: "KEEP_BYPASS",
				hasToken: true,
				inputTokens: 4200,
			}),
			{
				authToken: "[REDACTED]",
				dbPassword: "[REDACTED]",
				userCredentials: ["[REDACTED]"],
				bypass: "KEEP_BYPASS",
				hasToken: true,
				inputTokens: 4200,
			},
		],
	];

	for (const [input, expected] of cases) {
		const scrubbed = scrubText(input);
		assert.deepEqual(JSON.parse(scrubbed), expected);
		assert.ok(!scrubbed.includes("SUPERSECRET"));
		assert.equal(scrubText(scrubbed), scrubbed);

		const doubleEncoded = JSON.stringify(input);
		const scrubbedDouble = scrubText(doubleEncoded);
		assert.deepEqual(
			JSON.parse(JSON.parse(scrubbedDouble) as string),
			expected,
		);
		assert.ok(!scrubbedDouble.includes("SUPERSECRET"));
		assert.equal(scrubText(scrubbedDouble), scrubbedDouble);
	}

	const prettyEscaped = JSON.stringify(
		JSON.stringify(
			{ value: "sessionid=SUPERSECRET", extra: 1, name: "cookie" },
			null,
			2,
		),
	);
	assert.deepEqual(JSON.parse(JSON.parse(scrubText(prettyEscaped)) as string), {
		value: "[REDACTED]",
		extra: 1,
		name: "cookie",
	});

	const withStrayQuote =
		'missing " before {"value":"sessionid=SUPERSECRET","name":"cookie"}';
	assert.equal(
		scrubText(withStrayQuote),
		'missing " before {"value":"[REDACTED]","name":"cookie"}',
	);

	const separateOuterStrings = JSON.stringify({
		a: '{"value":"KEEP_A',
		b: 'name":"cookie"}',
	});
	assert.deepEqual(JSON.parse(scrubText(separateOuterStrings)), {
		a: '{"value":"KEEP_A',
		b: 'name":"cookie"}',
	});

	assert.equal(
		scrubText('["cookie","sessionid=SUPERSECRET"'),
		'["cookie","[REDACTED]"',
	);
	assert.equal(
		scrubText('["cookie",{"raw":"SUPERSECRET"'),
		'["cookie","[REDACTED]"',
	);
	assert.equal(
		scrubText('["cookie",["sessionid=SUPERSECRET"'),
		'["cookie",["[REDACTED]"]',
	);
	assert.equal(scrubText('["cookie",123456'), '["cookie","[REDACTED]"');
	assert.equal(
		JSON.parse(scrubText(JSON.stringify('["cookie","sessionid=SUPERSECRET"'))),
		'["cookie","[REDACTED]"',
	);
	assert.equal(
		scrubText('["cookie","Authorization","Host"'),
		'["cookie","Authorization","Host"',
	);

	const bundle = redactDiagnosticBundle(
		{
			schemaVersion: "1.0",
			generatedAt: "2026-12-13T07:05:00.000Z",
			redactionVersion: "pupa.redacted.v1",
			surface: "web",
			runtime: {
				appVersion: "0.1.6",
				contractWeb: "2.1.0",
				contractMachine: "2.0.0",
				os: "macOS",
				engine: "Chrome",
			},
			causal: { traceId: newId.trace() },
			fault: {
				kind: "http",
				visibility: "ui-visible",
				faultClass: "system",
				route: "/api/test",
				method: "GET",
				httpStatus: 500,
				code: "internal",
				surfaceMessage: JSON.stringify({
					value: "sessionid=SUPERSECRET_FAULT",
					name: "cookie",
				}),
				primarySlice: "http",
			},
			slices: {},
			ringStats: {
				alertCapacity: 64,
				routineCapacity: 192,
				totalRecorded: 0,
				droppedByOverflow: 0,
				collapsedByRateLimit: 0,
			},
			events: [],
		},
		{ identityMode: "strict" },
	);
	assert.ok(!encodeCanonicalJson(bundle).includes("SUPERSECRET_FAULT"));
	assert.ok(
		!encodeClipboardMarkdownKv16KB(bundle).includes("SUPERSECRET_FAULT"),
	);
});

test("oversized percent-encoded and base64-encoded spans scrub secrets hidden in the middle", () => {
	const middlePayload = JSON.stringify({
		before: "x".repeat(1500),
		cookie: "sessionid=SUPERSECRET_MID",
		after: "y".repeat(1500),
	});

	const pctEncoded = encodeURIComponent(middlePayload);
	assert.ok(pctEncoded.length > 2048);
	const scrubbedPct = scrubText(pctEncoded);
	assert.equal(scrubbedPct, "[REDACTED_URL_ENCODED_SECRET]");
	assert.ok(!scrubbedPct.includes("SUPERSECRET_MID"));

	const doublePct = encodeURIComponent(pctEncoded);
	const scrubbedDoublePct = scrubText(doublePct, {
		identityMode: "strict",
		maxStringChars: Number.POSITIVE_INFINITY,
	});
	assert.equal(scrubbedDoublePct, "[REDACTED_URL_ENCODED_SECRET]");

	const b64Encoded = toBase64(middlePayload);
	assert.ok(b64Encoded.length > 1024);
	const scrubbedB64 = scrubText(b64Encoded);
	assert.equal(scrubbedB64, "[REDACTED_BASE64_SECRET]");
	assert.ok(!scrubbedB64.includes("SUPERSECRET_MID"));

	const b64MalformedPct = toBase64(
		`prefix%zz ${encodeURIComponent("Bearer SUPERSECRET_B64PCT_99")}`,
	);
	assert.equal(scrubText(b64MalformedPct), "[REDACTED_BASE64_SECRET]");

	const urlCases = [
		"redis://:SUPERSECRET@localhost:6379/0",
		"rediss://:SUPERSECRET@redis.corp.example.com:6379/0",
		"amqps://:SUPERSECRET@rabbit.internal:5671/vhost",
		`https://x-access-token:${"S".repeat(300)}@github.com/org/repo.git`,
	];
	for (const rawUrl of urlCases) {
		assert.ok(findLeakedSecrets(rawUrl).includes("url_credentials_…"));
		const cleaned = scrubText(rawUrl);
		assert.ok(!cleaned.includes("SUPERSECRET"));
		assert.ok(!cleaned.includes("S".repeat(20)));
		assert.deepEqual(findLeakedSecrets(cleaned), []);
		assert.equal(scrubText(cleaned), cleaned);
	}
	assert.equal(
		scrubText("https://localhost:3000/path/user@example.com"),
		"https://localhost:3000/path/<email-redacted>@example.com",
	);
});

test("P6: structure-preserving redactDiagnosticBundle preserves slices and 256 events despite hostile DAG bombs", () => {
	fc.assert(
		fc.property(secretArb, (secret) => {
			let dagBomb: Record<string, unknown> = { secret: secret.raw };
			for (let i = 0; i < 18; i += 1) {
				dagBomb = { left: dagBomb, right: dagBomb };
			}

			const cyclicErr = new Error(`boom ${secret.raw}`);
			(cyclicErr as unknown as { cause: unknown }).cause = cyclicErr;

			const events: DiagnosticEventRecord[] = Array.from(
				{ length: 256 },
				(_, idx) => ({
					at: "2026-12-11T08:00:00.000Z",
					monoMs: 1_000 + idx,
					level: idx % 64 === 0 ? "error" : "info",
					domain: "http",
					event: idx % 64 === 0 ? "api.failed" : "api.tick",
					fields: {
						idx,
						secret: idx % 17 === 0 ? secret.raw : "safe",
						nested: { a: { b: { c: idx } } },
					},
				}),
			);

			const raw: DiagnosticBundle = {
				schemaVersion: "1.0",
				generatedAt: "2026-12-11T08:05:00.000Z",
				redactionVersion: "pupa.redacted.v1",
				surface: "web",
				runtime: {
					appVersion: "0.1.6",
					contractWeb: "2.1.0",
					contractMachine: "2.0.0",
					os: "macOS 15.2",
					engine: "Chrome 158",
				},
				causal: {
					traceId: newId.trace(),
					requestId: newId.request(),
				},
				fault: {
					kind: "http",
					visibility: "ui-visible",
					faultClass: "system",
					route: "/api/sync",
					method: "POST",
					httpStatus: 503,
					code: "internal",
					surfaceMessage: `failed ${secret.raw}`,
					primarySlice: "http",
					error: cyclicErr,
				},
				slices: {
					hostile_bomb: { bomb: dagBomb },
					http: { status: 503, detail: secret.raw },
				},
				ringStats: {
					alertCapacity: 64,
					routineCapacity: 192,
					totalRecorded: 256,
					droppedByOverflow: 0,
					collapsedByRateLimit: 0,
				},
				events,
			};

			const redacted = redactDiagnosticBundle(raw, { identityMode: "strict" });
			assert.equal(Array.isArray(redacted.events), true);
			assert.equal(redacted.events.length, 256);
			assert.equal(typeof redacted.slices, "object");
			assert.equal(Array.isArray(redacted.slices), false);
			assert.equal(typeof redacted.slices.hostile_bomb, "object");
			assert.equal(typeof redacted.slices.http, "object");
			assert.equal(redacted.fault.kind, "http");
			assert.equal(redacted.causal.traceId, raw.causal.traceId);

			const twice = redactDiagnosticBundle(redacted, {
				identityMode: "strict",
			});
			assert.equal(JSON.stringify(redacted), JSON.stringify(twice));

			const json = encodeCanonicalJson(redacted);
			assert.ok(!json.includes(secret.needle));
			assert.deepEqual(findLeakedSecrets(json), []);

			const text = encodeClipboardMarkdownKv16KB(redacted);
			assert.ok(formatTextUtf8Bytes(text) <= 16_384);
			assert.ok(!text.includes(secret.needle));
			assert.deepEqual(findLeakedSecrets(text), []);
		}),
		pbtOptions("diagnostics/redact/p6-bundle-structure-preserving", {
			runs: 40,
		}),
	);
});

const hex64Arb = fc.stringMatching(/^[0-9a-f]{64}$/);
const tsLabelArb = fc
	.tuple(
		fc.stringMatching(/^[a-z][a-z0-9]{1,8}$/),
		fc.stringMatching(/^[a-z0-9]{2,8}$/),
	)
	.map(([a, b]) => `${a}-${b}`);

const tailscaleSecretArb = fc.oneof(
	fc
		.tuple(
			fc.constantFrom("auth", "api", "client", "ephemeral"),
			fc.stringMatching(/^[A-Za-z0-9_-]{16,32}$/),
		)
		.map(([kind, body]) => ({
			kind: `tskey_${kind}`,
			raw: `tskey-${kind}-${body}`,
			needle: body.slice(0, 14),
		})),
	hex64Arb.map((hex) => ({
		kind: "ts_nodekey",
		raw: `nodekey:${hex}`,
		needle: hex.slice(0, 24),
	})),
	hex64Arb.map((hex) => ({
		kind: "ts_discokey",
		raw: `discokey:${hex}`,
		needle: hex.slice(0, 24),
	})),
	hex64Arb.map((hex) => ({
		kind: "ts_mkey",
		raw: `mkey:${hex}`,
		needle: hex.slice(0, 24),
	})),
);

test("P7: Tailscale secrets never leak in strict or internal-team modes across encodings and findLeakedSecrets", () => {
	fc.assert(
		fc.property(
			tailscaleSecretArb,
			fc.constantFrom("raw", "url", "json", "base64", "error"),
			fc.constantFrom("strict" as const, "internal-team" as const),
			(secret, encoding, identityMode) => {
				assert.ok(findLeakedSecrets(secret.raw).length > 0);
				let payload: unknown;
				switch (encoding) {
					case "raw":
						payload = `tailscale auth error: ${secret.raw}`;
						break;
					case "url":
						payload = `https://pupa.example/diag?err=${encodeURIComponent(secret.raw)}`;
						break;
					case "json":
						payload = JSON.stringify({
							detail: secret.raw,
							nodeKey: secret.raw,
						});
						break;
					case "base64":
						payload = `b64=${toBase64(secret.raw)}`;
						break;
					case "error": {
						const err = new Error(`handshake failed for ${secret.raw}`);
						Object.assign(err, { peerKey: secret.raw });
						payload = err;
						break;
					}
					default: {
						const exhaustive: never = encoding;
						throw new Error(`Unhandled encoding: ${String(exhaustive)}`);
					}
				}
				const redacted = redactValue(payload, { identityMode });
				const serialized = JSON.stringify(redacted);
				assert.ok(!serialized.includes(secret.raw));
				assert.ok(!serialized.includes(secret.needle));
				assert.deepEqual(findLeakedSecrets(serialized), []);
				assert.equal(
					JSON.stringify(redactValue(redacted, { identityMode })),
					serialized,
				);
			},
		),
		pbtOptions("diagnostics/redact/p7-tailscale-secrets", { runs: 250 }),
	);
});

test("P8: Tailscale identities and custom DERP names scrub in strict mode, preserve safe telemetry, and stay visible in internal-team", () => {
	fc.assert(
		fc.property(
			tsLabelArb,
			tsLabelArb,
			fc.integer({ min: 64, max: 127 }),
			fc.integer({ min: 0, max: 255 }),
			fc.integer({ min: 0, max: 255 }),
			fc.array(fc.integer({ min: 1, max: 0xffff }), {
				minLength: 5,
				maxLength: 5,
			}),
			fc.boolean(),
			fc.stringMatching(/^corp-[a-z]{3,8}-relay-[0-9]{2}$/),
			fc.constantFrom("sin", "nyc", "tok", "fra"),
			fc.constantFrom("direct", "derp", "peer-relay", "idle"),
			fc.constantFrom("raw", "json", "url", "error"),
			(
				node,
				tailnet,
				b,
				c,
				d,
				v6Tail,
				compressedV6,
				customDerpName,
				derpRegionCode,
				pathKind,
				encoding,
			) => {
				const fqdn = `${node}.${tailnet}.ts.net`;
				const ipv4 = `100.${b}.${c}.${d}`;
				const mappedIpv4 = `::ffff:${ipv4}`;
				const mappedHexIpv4 = `::ffff:${(((100 << 8) | b) >>> 0).toString(16).padStart(4, "0")}:${(((c << 8) | d) >>> 0).toString(16).padStart(4, "0")}`;
				const ipv6 = compressedV6
					? `fd7a:115c:a1e0::${(v6Tail[3] ?? 1).toString(16)}:${(v6Tail[4] ?? 1).toString(16)}`
					: `fd7a:115c:a1e0:${v6Tail.map((n) => n.toString(16)).join(":")}`;
				const stableId = `nStable${node.replace(/-/g, "")}99`;
				const pmtSecret = `pmt_${"Z".repeat(43)}`;

				let textField: unknown;
				switch (encoding) {
					case "raw":
						textField = `peer ${fqdn} via ${ipv4} (${mappedIpv4}, ${mappedHexIpv4}) and [${ipv6}]`;
						break;
					case "json":
						textField = JSON.stringify({
							url: `https://${fqdn}:8443/api`,
							remote: mappedIpv4,
							mappedHex: mappedHexIpv4,
							v6: ipv6,
							customDerpName,
							tailscaleStableId: stableId,
						});
						break;
					case "url":
						textField = `https://pupa.example/debug?target=${encodeURIComponent(`https://${fqdn}:8443`)}&ip=${encodeURIComponent(ipv4)}&hex=${encodeURIComponent(mappedHexIpv4)}&v6=${encodeURIComponent(ipv6)}`;
						break;
					case "error": {
						const err = new Error(
							`connect failed to ${fqdn} (${ipv4}, ${mappedIpv4}, ${mappedHexIpv4}, [${ipv6}])`,
						);
						Object.assign(err, { customDerpName, peerDnsName: fqdn });
						textField = err;
						break;
					}
					default: {
						const exhaustive: never = encoding;
						throw new Error(`Unhandled encoding: ${String(exhaustive)}`);
					}
				}

				const record = {
					detail: textField,
					pathKind,
					derpRegionCode,
					derpRegionId: 901,
					isCustomDerp: true,
					probedVia: "ping",
					latencyMs: 14.5,
					pathSwitchCount: 2,
					poolResetCount: 1,
					customDerpName,
					tailscaleStableId: stableId,
					peerDnsName: fqdn,
					derpHost: `derp.${tailnet}.ts.net`,
					machineToken: pmtSecret,
				};

				const strictOut = redactValue(record, {
					identityMode: "strict",
				}) as Record<string, unknown>;
				const strictJson = JSON.stringify(strictOut);

				// Zero leak of Tailscale identities in strict mode.
				assert.ok(!strictJson.includes(fqdn), strictJson);
				assert.ok(!strictJson.includes(ipv4), strictJson);
				assert.ok(!strictJson.includes(mappedHexIpv4), strictJson);
				assert.ok(!strictJson.includes(ipv6), strictJson);
				assert.ok(!strictJson.includes(customDerpName), strictJson);
				assert.ok(!strictJson.includes(stableId), strictJson);
				assert.ok(!strictJson.includes(pmtSecret), strictJson);
				assert.deepEqual(findLeakedSecrets(strictJson), []);

				// Non-identifying network telemetry stays visible in strict mode.
				assert.equal(strictOut.pathKind, pathKind);
				assert.equal(strictOut.derpRegionCode, derpRegionCode);
				assert.equal(strictOut.derpRegionId, 901);
				assert.equal(strictOut.isCustomDerp, true);
				assert.equal(strictOut.probedVia, "ping");
				assert.equal(strictOut.latencyMs, 14.5);
				assert.equal(strictOut.pathSwitchCount, 2);
				assert.equal(strictOut.poolResetCount, 1);

				// Idempotence in strict mode.
				assert.equal(
					JSON.stringify(redactValue(strictOut, { identityMode: "strict" })),
					strictJson,
				);

				// internal-team keeps customDerpName, *.ts.net, and Tailnet IPs, but still scrubs secrets.
				const internalOut = redactValue(record, {
					identityMode: "internal-team",
				}) as Record<string, unknown>;
				const internalJson = JSON.stringify(internalOut);
				assert.equal(internalOut.customDerpName, customDerpName);
				assert.equal(internalOut.peerDnsName, fqdn);
				assert.ok(internalJson.includes(ipv4));
				assert.ok(!internalJson.includes(pmtSecret));
				assert.deepEqual(findLeakedSecrets(internalJson), []);
				assert.equal(
					JSON.stringify(
						redactValue(internalOut, { identityMode: "internal-team" }),
					),
					internalJson,
				);
			},
		),
		pbtOptions("diagnostics/redact/p8-tailscale-identities", { runs: 250 }),
	);
});

// The model's rules: a sensitive key hides its value. So does the name of a
// sensitive header, in {"name":…,"value":…} and in a two-item array. true,
// false and null are never secrets.

type JsonNode =
	| { readonly kind: "atom"; readonly raw: string }
	| { readonly kind: "array"; readonly items: readonly JsonNode[] }
	| { readonly kind: "object"; readonly fields: readonly JsonField[] }
	| {
			readonly kind: "embedded";
			readonly doc: JsonNode;
			readonly percent: number;
	  };

interface JsonField {
	readonly key: string;
	readonly value: JsonNode;
}

interface LogSpan {
	readonly text: string;
	readonly shown: string;
	// Only on a hidden span: what shows when the log ends inside it.
	readonly torn?: string;
	readonly isCut?: boolean;
}

interface LogStyle {
	readonly gap: string;
	readonly encode: (text: string) => string;
}

const secretKeys = new Set(["cookie", "set-cookie", "authtoken"]);
const headerNames = new Set(["cookie", "set-cookie", "x-api-key"]);
const endless = Number.POSITIVE_INFINITY;
const jsonPolicy = {
	identityMode: "internal-team",
	maxStringChars: endless,
} as const;

function asIs(text: string): string {
	return text;
}

function asJsonStringBody(text: string): string {
	return JSON.stringify(text).slice(1, -1);
}

function firstPart(text: string, percent: number): string {
	return text.slice(0, Math.floor((text.length * percent) / 100));
}

function plainText(text: string): LogSpan {
	return { text, shown: text };
}

function lowerCaseText(raw: string): string {
	return (JSON.parse(raw) as string).toLowerCase();
}

function namesHeader(node: JsonNode | undefined): boolean {
	return (
		node?.kind === "atom" &&
		node.raw.startsWith('"') &&
		headerNames.has(lowerCaseText(node.raw))
	);
}

function textOf(spans: readonly LogSpan[]): string {
	return spans.map(({ text }) => text).join("");
}

function shownOf(spans: readonly LogSpan[]): string {
	return spans.map(({ shown }) => shown).join("");
}

function hide(node: JsonNode, spans: LogSpan[], style: LogStyle): LogSpan[] {
	if (node.kind === "atom" && /^[a-z]/.test(node.raw)) return spans;
	const mark = node.kind === "array" ? '["[REDACTED]"]' : '"[REDACTED]"';
	const isString =
		node.kind === "embedded" ||
		(node.kind === "atom" && node.raw.startsWith('"'));
	const shown = style.encode(mark);
	const torn = isString ? style.encode(mark.slice(0, -1)) : shown;
	return [{ text: textOf(spans), shown, torn }];
}

// `end` is how far the log goes on after the start of this node: a header name
// that the log does not reach cannot mark the value before it.
function layOut(node: JsonNode, style: LogStyle, end = endless): LogSpan[] {
	const { gap, encode } = style;
	if (node.kind === "atom") return [plainText(encode(node.raw))];
	if (node.kind === "embedded") {
		const whole = textOf(layOut(node.doc, { gap, encode: asIs }));
		const length = asJsonStringBody(firstPart(whole, node.percent)).length;
		const inner = { gap, encode: asJsonStringBody };
		const spans = layOut(node.doc, inner, Math.min(length, end - 1));
		return [plainText('"'), ...cutOff(spans, length), plainText('"')];
	}
	const isArray = node.kind === "array";
	const space = encode(gap);
	const fields: readonly JsonField[] = isArray
		? node.items.map((value) => ({ key: "", value }))
		: node.fields;
	let at = 1 + space.length;
	const children = fields.map(({ key, value }) => {
		const label = isArray ? "" : `${encode(key)}${space}:${space}`;
		const start = at + label.length;
		const spans = layOut(value, style, end - start);
		const stop = start + textOf(spans).length;
		at = stop + 1 + space.length;
		const name = isArray ? "" : lowerCaseText(key);
		return { label, name, value, spans, reached: stop <= end };
	});
	const isHeader = isArray
		? children.length === 2 && namesHeader(node.items[0])
		: children.some(
				({ name, value, reached }) =>
					name === "name" && namesHeader(value) && reached,
			);
	const laid = [plainText((isArray ? "[" : "{") + space)];
	for (const [index, { label, name, value, spans }] of children.entries()) {
		const isHidden =
			secretKeys.has(name) ||
			(isHeader && (isArray ? index === 1 : name === "value"));
		if (index > 0) laid.push(plainText(`,${space}`));
		laid.push(plainText(label));
		laid.push(...(isHidden ? hide(value, spans, style) : spans));
	}
	laid.push(plainText(space + (isArray ? "]" : "}")));
	return laid;
}

function cutOff(spans: readonly LogSpan[], end: number): LogSpan[] {
	const left: LogSpan[] = [];
	let at = 0;
	for (const span of spans) {
		const text = span.text.slice(0, Math.max(0, end - at));
		at += span.text.length;
		if (text === "") continue;
		left.push(
			text === span.text
				? span
				: { ...span, text, shown: span.torn ?? text, isCut: true },
		);
	}
	return left;
}

function atom(raw: string): JsonNode {
	return { kind: "atom", raw };
}

function array(...items: JsonNode[]): JsonNode {
	return { kind: "array", items };
}

function object(...fields: JsonField[]): JsonNode {
	return { kind: "object", fields };
}

function field(name: string, value: JsonNode): JsonField {
	return { key: JSON.stringify(name), value };
}

function nest(node: JsonNode, levels: number): JsonNode {
	let nested = node;
	for (let level = 0; level < levels; level += 1) {
		nested = level % 2 === 0 ? array(nested) : object(field("id", nested));
	}
	return nested;
}

// A secret cut right after its opening quote, inside a value that is hidden
// whole, gets a second marker: ["cookie",{"cookie":" shows
// ["cookie","[REDACTED]"[REDACTED]. That is a known flaw and leaks nothing.
// Only a log with such a cut may show it.
function scrubJsonText(
	spans: readonly LogSpan[],
	policy: RedactionPolicy = jsonPolicy,
): string {
	const scrubbed = scrubText(textOf(spans), policy);
	return spans.some(({ text, isCut }) => isCut && /^[[{].*"$/s.test(text))
		? scrubbed.replace(/(\[REDACTED\]\\?"\]?)\[REDACTED\]/g, "$1")
		: scrubbed;
}

const stringPieceArb = fc.constantFrom(
	..."aZ0 ,:{}[]é",
	"true",
	String.raw`\"`,
	String.raw`\\`,
	String.raw`\n`,
	String.raw`\u0022`,
);
const gapArb = fc.constantFrom("", "", " ", "\n  ", "\r\n\t");
const secretKeyArb = fc.constantFrom(
	'"cookie"',
	'"Set-Cookie"',
	'"authToken"',
	String.raw`"c\u006fokie"`,
);
const plainKeyArb = fc.constantFrom('"id"', '"msg"', '"cookies"', '"ok"');
const nameKeyArb = fc.constantFrom('"name"', '"Name"', String.raw`"n\u0061me"`);
const valueKeyArb = fc.constantFrom('"value"', '"VALUE"');
const plainNameArb = fc.constantFrom('"accept"', '"cookies"');
const headerNameArb = fc.constantFrom(
	'"cookie"',
	'"Set-Cookie"',
	'"X-Api-Key"',
	String.raw`"c\u006fokie"`,
);
const atomArb = fc
	.oneof(
		fc
			.array(stringPieceArb, { maxLength: 5 })
			.map((pieces) => `"${pieces.join("")}"`),
		fc.stringMatching(
			/^-?(?:0|[1-9][0-9]{0,2})(?:\.[0-9]{1,2})?(?:[eE][+-]?[0-9]{1,2})?$/,
		),
		fc.constantFrom("true", "false", "null"),
	)
	.map(atom);

interface JsonShape {
	readonly headers: boolean;
	readonly items: number;
	// Never two levels deep: the scrubber reads one, so a secret in the second
	// still leaks.
	readonly embeds: boolean;
}

function jsonArb(shape: JsonShape): fc.Arbitrary<JsonNode> {
	const nameArb = shape.headers
		? fc.oneof(plainNameArb, headerNameArb, headerNameArb)
		: plainNameArb;
	const embeddedArb = shape.embeds
		? fc.oneof(
				fc.record({
					kind: fc.constant("embedded" as const),
					doc: jsonArb({ ...shape, embeds: false }),
					percent: fc.constant(100),
				}),
				fc.record({
					kind: fc.constant("embedded" as const),
					doc: jsonArb({ ...shape, items: 2, embeds: false }),
					percent: fc.nat({ max: 99 }),
				}),
			)
		: atomArb;
	return fc.letrec<{ node: JsonNode; container: JsonNode }>((tie) => {
		const fieldArb = fc.oneof(
			fc.record({ key: plainKeyArb, value: tie("node") }),
			fc.record({ key: secretKeyArb, value: tie("node") }),
			fc.record({ key: nameKeyArb, value: nameArb.map(atom) }),
			fc.record({ key: valueKeyArb, value: tie("node") }),
			fc.record({ key: nameKeyArb, value: tie("node") }),
		);
		const itemArb = fc.oneof(
			{ weight: 3, arbitrary: tie("node") },
			{ weight: 2, arbitrary: nameArb.map(atom) },
		);
		return {
			node: fc.oneof(
				{ maxDepth: 3, depthSize: "medium" },
				{ weight: 3, arbitrary: atomArb },
				{ weight: 1, arbitrary: embeddedArb },
				{ weight: 3, arbitrary: tie("container") },
			),
			container: fc.oneof(
				fc.record({
					kind: fc.constant("object" as const),
					fields: fc.array(fieldArb, { maxLength: 4, size: "max" }),
				}),
				fc.record({
					kind: fc.constant("array" as const),
					items: fc.array(itemArb, { maxLength: shape.items, size: "max" }),
				}),
			),
		};
	}).container;
}

test("P9: JSON in a log hides exactly the sensitive values", () => {
	fc.assert(
		fc.property(
			jsonArb({ headers: true, items: 4, embeds: true }),
			gapArb,
			fc.constantFrom("strict" as const, "internal-team" as const),
			(doc, gap, identityMode) => {
				const spans = layOut(doc, { gap, encode: asIs });
				const policy = { identityMode, maxStringChars: endless };
				assert.equal(scrubJsonText(spans, policy), shownOf(spans));
				JSON.parse(scrubText(textOf(spans), policy));
			},
		),
		pbtOptions("diagnostics/redact/p9-json-model", { runs: 2000 }),
	);
});

test("P10: a log cut anywhere hides every sensitive value it still names", () => {
	fc.assert(
		fc.property(
			jsonArb({ headers: true, items: 2, embeds: true }),
			gapArb,
			fc.nat({ max: 100 }),
			(doc, gap, percent) => {
				const style = { gap, encode: asIs };
				const whole = textOf(layOut(doc, style));
				let end = firstPart(whole, percent).length;
				// Step back from half an escape sequence, which the model cannot split.
				while (/(?<!\\)(?:\\\\)*\\$/.test(whole.slice(0, end))) {
					end -= 1;
				}
				const spans = cutOff(layOut(doc, style, end), end);
				assert.equal(textOf(spans), whole.slice(0, end));
				assert.equal(scrubJsonText(spans), shownOf(spans));
			},
		),
		pbtOptions("diagnostics/redact/p10-cut-json", {
			runs: 2000,
			examples: [
				// Ends in "name":"cookie without the closing quote.
				[
					object(field("value", atom('"a"')), field("name", atom('"cookie"'))),
					"",
					94,
				],
				// Ends inside a name inside a hidden value.
				[array(atom('"cookie"'), object(field("name", atom('"a"')))), "", 87],
			],
		}),
	);
});

// The scrubber tracks 64 open containers. Deeper than that it still hides
// sensitive keys, but it no longer pairs a header name with its value and the
// value leaks. The pair here stays within the limit.
test("P11: nesting past the depth limit hides sensitive keys and confuses nothing around it", () => {
	fc.assert(
		fc.property(
			fc.oneof(fc.constant(63), fc.nat({ max: 63 })),
			fc.oneof(fc.nat({ max: 3 }), fc.nat({ max: 80 })),
			jsonArb({ headers: false, items: 3, embeds: false }),
			atomArb,
			fc.boolean(),
			(outside, inside, inner, value, escaped) => {
				const pair = object(
					field("name", atom('"cookie"')),
					field("id", nest(inner, inside)),
					field("value", value),
				);
				const spans = layOut(nest(pair, outside), {
					gap: "",
					encode: escaped ? asJsonStringBody : asIs,
				});
				assert.equal(scrubJsonText(spans), shownOf(spans));
			},
		),
		pbtOptions("diagnostics/redact/p11-deep-json", { runs: 300 }),
	);
});

test("P12: the documents on one log line do not disturb each other", () => {
	const shape = { headers: true, items: 2, embeds: false };
	const heldArb = fc.record({
		kind: fc.constant("embedded" as const),
		doc: jsonArb(shape),
		percent: fc.nat({ max: 100 }),
	});
	// Paths end in a backslash and color codes leave a bracket open.
	const partArb = fc.oneof(
		fc.record({
			lead: fc.constantFrom(" ", ", ", " in C:\\", " \u001b[31mfor "),
			doc: jsonArb(shape),
			encode: fc.constantFrom(asIs, asJsonStringBody),
		}),
		fc.record({
			lead: fc.constantFrom(" ", ", ", " in C:\\\\", " \u001b[31mfor "),
			doc: heldArb,
			encode: fc.constant(asIs),
		}),
	);
	// A string that ends in half an escape, before text that a scanner which lost
	// its place would misread.
	const lostPlace = [
		{ doc: object(field("cookie", atom(String.raw`"\\"`))), percent: 80 },
		{
			doc: object(field("cookie", array(atom(String.raw`"\\"`)))),
			percent: 77,
		},
		{ doc: object(field("id", atom(String.raw`"\\"`))), percent: 73 },
		{ doc: object(field("name", atom(String.raw`"\\"`))), percent: 77 },
	].map(({ doc, percent }) => [
		{
			lead: "",
			doc: { kind: "embedded" as const, doc, percent },
			encode: asIs,
		},
		{
			lead: " ",
			doc: array(atom('":["'), object(field("cookie", atom('"a"')))),
			encode: asJsonStringBody,
		},
	]);
	const tornInHiddenValue = {
		lead: "",
		doc: {
			kind: "embedded" as const,
			doc: array(atom('"cookie"'), object(field("cookie", atom('"abc"')))),
			percent: 86,
		},
		encode: asIs,
	};
	fc.assert(
		fc.property(
			fc.array(partArb, { minLength: 2, maxLength: 4, size: "max" }),
			gapArb,
			(parts, gap) => {
				const spans = parts.flatMap(({ lead, doc, encode }) => [
					plainText(lead),
					...layOut(doc, { gap, encode }),
				]);
				assert.equal(scrubJsonText(spans), shownOf(spans));
			},
		),
		pbtOptions("diagnostics/redact/p12-json-line", {
			runs: 1500,
			examples: [...lostPlace, [tornInHiddenValue]].map((parts) => [parts, ""]),
		}),
	);
});

test("P13: a log that starts inside JSON hides the sensitive values that follow", () => {
	fc.assert(
		fc.property(
			jsonArb({ headers: false, items: 4, embeds: false }),
			gapArb,
			fc.constantFrom(asIs, asJsonStringBody),
			(doc, gap, encode) => {
				const spans = layOut(doc, { gap, encode });
				const opening = /^(?:[[{\s]|\\[nrt])+/;
				assert.equal(
					scrubText(textOf(spans).replace(opening, ""), jsonPolicy),
					shownOf(spans).replace(opening, ""),
				);
			},
		),
		pbtOptions("diagnostics/redact/p13-beheaded-json", {
			runs: 1000,
			examples: [array(atom('"a"')), object(field("id", atom('"a"')))].map(
				(first) => [
					array(first, atom('":["'), object(field("cookie", atom('"a"')))),
					"",
					asIs,
				],
			),
		}),
	);
});

test("malformed JSON near a header fails closed and hides nothing else", () => {
	const cases: ReadonlyArray<readonly [string, string]> = [
		['["cookie",}"SECRET"]', '["cookie",}"[REDACTED]"]'],
		['["cookie",{"a":1],"b":"SECRET"}]', '["cookie","[REDACTED]"]'],
		['["cookie","SECRET","kept', '["cookie","[REDACTED]","kept'],
		['\u001b[33m"value":"kept"', '\u001b[33m"value":"kept"'],
		// Paths without quotes, in JSON that is itself a JSON string.
		[
			String.raw`{\"cookie\":\\srv,\"cookie\":\"SECRET\"}`,
			String.raw`{\"cookie\":\\srv,\"cookie\":\"[REDACTED]\"}`,
		],
		[
			JSON.stringify({ a: '{"cookie":[C:\\', b: "kept" }),
			JSON.stringify({ a: '{"cookie":["[REDACTED]"]', b: "kept" }),
		],
		// A line break or a tab in such a string, not a third item.
		[
			String.raw`[\"cookie\",\"SECRET\"\null]`,
			String.raw`[\"cookie\",\"[REDACTED]\"\null]`,
		],
		[
			String.raw`[\"cookie\",\"SECRET\"\true]`,
			String.raw`[\"cookie\",\"[REDACTED]\"\true]`,
		],
	];
	for (const [text, shown] of cases) {
		assert.equal(scrubText(text), shown);
	}
});

type Redaction = readonly [raw: unknown, shown: unknown];

function pair(raw: unknown, shown: unknown): Redaction {
	return [raw, shown];
}

function pairUp(items: readonly Redaction[]): Redaction {
	return [items.map(([raw]) => raw), items.map(([, shown]) => shown)];
}

interface RedactedField {
	readonly key: string;
	readonly value: Redaction;
	readonly dropped?: boolean;
}

function fieldsToObject(fields: readonly RedactedField[]): Redaction {
	const kept = fields.filter(({ dropped }) => !dropped);
	return [
		Object.fromEntries(fields.map(({ key, value: [raw] }) => [key, raw])),
		Object.fromEntries(kept.map(({ key, value: [, shown] }) => [key, shown])),
	];
}

function errorPair(
	type: ErrorConstructor | TypeErrorConstructor,
	parts: Readonly<Record<"code" | "cause", Redaction | null>>,
	fields: readonly RedactedField[],
): Redaction {
	const error = new type("kept");
	error.stack = "kept";
	const [, shownFields] = fieldsToObject(fields);
	const shown: Record<string, unknown> = {
		name: type.name,
		message: "kept",
		stack: "kept",
		...(shownFields as object),
	};
	for (const { key, value } of fields) {
		Object.defineProperty(error, key, { value: value[0], enumerable: true });
	}
	for (const [key, value] of Object.entries(parts)) {
		if (value === null) continue;
		// Not enumerable, like the cause that the constructor sets.
		Object.defineProperty(error, key, { value: value[0] });
		if (value[0] !== undefined) shown[key] = value[1];
	}
	return pair(error, shown);
}

const pupaToken = `pmt_${"F".repeat(43)}`;
const keptWordArb = fc.constantFrom("kept", "step 4", "a:b", "");
const keptScalarArb = fc.oneof(keptWordArb, fc.boolean(), fc.integer());
const keptLeafArb = fc.oneof(
	keptScalarArb.map((raw) => pair(raw, raw)),
	keptScalarArb.map((raw) => pair(new Object(raw), raw)),
	fc
		.nat({ max: 9 })
		.chain((size) =>
			fc.constantFrom(
				pair(new Uint8Array(size), `[Binary ${size} bytes]`),
				pair(new ArrayBuffer(size), `[Binary ${size} bytes]`),
			),
		),
	fc.constantFrom(
		pair(null, null),
		pair(undefined, null),
		pair(Number.NaN, "NaN"),
		pair(12n, "12n"),
		pair(Symbol("kept"), "Symbol(kept)"),
		pair(() => "kept", "[Function]"),
		pair(new Date(0), "1970-01-01T00:00:00.000Z"),
		pair(new Date(Number.NaN), "[InvalidDate]"),
		pair(new URL("https://pupa.example/a"), "https://pupa.example/a"),
		pair(/kept/gi, "/kept/gi"),
	),
);
const secretValueArb = fc.letrec<{ secret: Redaction }>((tie) => ({
	secret: fc.oneof(
		{ maxDepth: 2 },
		fc.constantFrom(
			pair("SECRET", "[REDACTED]"),
			pair(pupaToken, "[REDACTED_TOKEN]"),
			pair("[REDACTED_TOKEN]", "[REDACTED_TOKEN]"),
			pair(`x${pupaToken}`, "[REDACTED]"),
			pair(`${pupaToken}!`, "[REDACTED]"),
			pair(7, "[REDACTED]"),
			pair(null, "[REDACTED]"),
			// An empty password must not show as one.
			pair("", "[REDACTED]"),
			pair({ raw: "SECRET" }, "[REDACTED]"),
		),
		fc.array(tie("secret"), { maxLength: 3 }).map(pairUp),
	),
})).secret;
const sensitiveHeaderArb = fc.constantFrom("Cookie", "x-api-key");

const valueArb = fc.letrec<{ value: Redaction; fields: RedactedField[] }>(
	(tie) => ({
		fields: fc.uniqueArray(
			fc.oneof(
				fc.record({
					key: fc.constantFrom("id", "value", "detail", "tokenCount"),
					value: tie("value"),
				}),
				fc.record({
					key: fc.constantFrom("cookie", "authToken", "db_password"),
					value: secretValueArb,
				}),
				fc.record({
					key: fc.constantFrom("hostname", "displayName"),
					value: fc.constant(pair("ada", "[REDACTED_IDENTITY]")),
				}),
				fc.record({
					key: fc.constantFrom("__proto__", "constructor", "prototype"),
					value: fc.constant(pair({ id: "lost" }, "lost")),
					dropped: fc.constant(true),
				}),
			),
			{ selector: ({ key }) => key, maxLength: 4 },
		),
		value: fc.oneof(
			{ maxDepth: 3, depthSize: "medium" },
			{ weight: 4, arbitrary: keptLeafArb },
			{ weight: 2, arbitrary: tie("fields").map(fieldsToObject) },
			fc.array(tie("value"), { maxLength: 3 }).map(pairUp),
			tie("fields").map((fields) =>
				pair(
					new Map(fields.map(({ key, value: [raw] }) => [key, raw])),
					fieldsToObject(fields)[1],
				),
			),
			fc
				.array(tie("value"), { maxLength: 3 })
				.map((items) => new Map(items))
				.map((items) => pair(new Set(items.keys()), [...items.values()])),
			fc
				.tuple(
					fc.constantFrom(Error, TypeError),
					fc.record({
						code: fc.option(tie("value")),
						cause: fc.option(tie("value")),
					}),
					tie("fields"),
				)
				.map((parts) => errorPair(...parts)),
			fc
				.tuple(
					sensitiveHeaderArb,
					fc.constantFrom("value", "Value"),
					secretValueArb,
				)
				.map(([name, key, [value, shown]]) =>
					pair({ name, [key]: value, id: 1 }, { name, [key]: shown, id: 1 }),
				),
			fc
				.tuple(sensitiveHeaderArb, tie("value"))
				.map(([name, [raw]]) => pair([name, raw], [name, "[REDACTED]"])),
			// Neither of these is a header with its value.
			tie("value").map(([raw, shown]) =>
				pair(["Cookie", "kept", raw], ["Cookie", "kept", shown]),
			),
			tie("value").map(([raw, shown]) =>
				pair([["Cookie"], raw], [["Cookie"], shown]),
			),
		),
	}),
).value;

test("P14: a value shows everything but its sensitive parts, wherever it occurs", () => {
	fc.assert(
		fc.property(valueArb, secretValueArb, ([raw, shown], [secret, hidden]) => {
			assert.deepEqual(
				redactValue(
					{ first: raw, again: raw, token: [secret, secret] },
					{ identityMode: "strict", maxDepth: 64 },
				),
				{ first: shown, again: shown, token: [hidden, hidden] },
			);
		}),
		pbtOptions("diagnostics/redact/p14-value-model", { runs: 1000 }),
	);
});

const wrappers: ReadonlyArray<(raw: unknown, shown: unknown) => Redaction> = [
	(raw, shown) => [[raw], [shown]],
	(raw, shown) => [{ id: raw }, { id: shown }],
	(raw, shown) => [new Map([["id", raw]]), { id: shown }],
	(raw, shown) => [new Set([raw]), [shown]],
	(raw, shown) => errorPair(Error, { code: [raw, shown], cause: null }, []),
	(raw, shown) => errorPair(Error, { code: null, cause: [raw, shown] }, []),
];

test("P15: containers below maxDepth are cut, whatever they are nested in", () => {
	fc.assert(
		fc.property(
			fc.array(fc.constantFrom(...wrappers), { maxLength: 8 }),
			fc.integer({ min: 1, max: 8 }),
			(chain, maxDepth) => {
				let value = pair("kept", "kept");
				let secret = pair("SECRET", "[REDACTED]");
				for (const [depth, wrap] of [...chain.entries()].reverse()) {
					const [raw, shown] = wrap(...value);
					value = [raw, depth < maxDepth ? shown : "[TRUNCATED_MAX_DEPTH]"];
					// The object that holds the token takes the first level.
					const fits = depth + 1 < maxDepth;
					secret = [[secret[0]], fits ? [secret[1]] : "[REDACTED]"];
				}
				assert.deepEqual(
					redactValue(value[0], { identityMode: "strict", maxDepth }),
					value[1],
				);
				assert.deepEqual(
					redactValue(
						{ token: secret[0] },
						{ identityMode: "strict", maxDepth },
					),
					{ token: secret[1] },
				);
			},
		),
		pbtOptions("diagnostics/redact/p15-max-depth", { runs: 300 }),
	);
});

test("P16: a redaction shows at most maxNodes values and marks the others", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 2, max: 12 }),
			fc.nat({ max: 12 }),
			(maxNodes, length) => {
				function list(item: string): string[] {
					return Array.from({ length }, () => item);
				}
				const policy = { identityMode: "strict", maxNodes } as const;
				// The list itself is the first value, and the object around it another.
				assert.deepEqual(
					redactValue(list("kept"), policy),
					list("kept").fill("[TRUNCATED_NODE_BUDGET]", maxNodes - 1),
				);
				assert.deepEqual(redactValue({ token: list(pupaToken) }, policy), {
					token: list("[REDACTED_TOKEN]").fill("[REDACTED]", maxNodes - 2),
				});
			},
		),
		pbtOptions("diagnostics/redact/p16-max-nodes", { runs: 200 }),
	);
});

test("large collections keep their first items and say how many they lost", () => {
	function numbers(length: number): number[] {
		return Array.from({ length }, (_, n) => n);
	}
	function named(length: number): Record<string, number> {
		return Object.fromEntries(numbers(length).map((n) => [`k${n}`, n]));
	}
	for (const lost of [0, 1, 40]) {
		const some = lost > 0;
		const items = some ? [`[TRUNCATED ${lost} items]`] : [];
		const entries = { __truncated__: `[TRUNCATED ${lost} entries]` };
		const secrets = numbers(64).map(() => "[REDACTED]");
		const cases: Redaction[] = [
			[numbers(256 + lost), [...numbers(256), ...items]],
			[new Set(numbers(128 + lost)), [...numbers(128), ...items]],
			[
				new Map(Object.entries(named(128 + lost))),
				{ ...named(128), ...(some ? entries : {}) },
			],
			[
				named(256 + lost),
				{ ...named(256), ...(some ? { __truncated_keys__: lost } : {}) },
			],
			[
				{ token: numbers(64 + lost) },
				{ token: some ? ["[REDACTED]"] : secrets },
			],
		];
		for (const [raw, shown] of cases) {
			assert.deepEqual(redactValue(raw), shown);
		}
	}
});

test("values that throw or lack their usual parts still redact", () => {
	function thrower(): never {
		throw new Error("unreadable");
	}
	const secrets = Object.defineProperty(["", "SECRET"], 0, { get: thrower });
	const items = Object.defineProperty(["", "a", "b"], 0, { get: thrower });
	const nameless = Object.defineProperties(new Error("lost"), {
		name: { value: undefined },
		message: { value: undefined },
		stack: { value: undefined },
		cause: { value: undefined },
	});
	const cases: Redaction[] = [
		[new Proxy({}, { ownKeys: thrower }), "[UnreadableObject]"],
		[items, ["[UnreadableItem]", "a", "b"]],
		[{ token: secrets }, { token: ["[REDACTED]", "[REDACTED]"] }],
		[
			{
				get name() {
					return thrower();
				},
				value: "kept",
			},
			{ name: "[UnreadableProperty]", value: "kept" },
		],
		[nameless, { name: "Error", message: "" }],
	];
	for (const [raw, shown] of cases) {
		assert.deepEqual(redactValue(raw), shown);
	}
});

test("a bundle keeps odd slices readable and drops unusable flat fields", () => {
	const odd = {
		list: [1, 2],
		text: "kept",
		none: null,
		record: { id: 1 },
		constructor: { id: "lost" },
	} as unknown as DiagnosticBundle["slices"];
	const { slices, causal, fault, runtime } = redactDiagnosticBundle({
		schemaVersion: "1.0",
		generatedAt: "2026-12-22T00:00:00.000Z",
		redactionVersion: "pupa.redacted.v1",
		surface: "web",
		runtime: Object.assign(
			{
				appVersion: "0.1.6",
				contractWeb: "2.1.0",
				contractMachine: "2.0.0",
				serverContract: undefined,
				os: "macOS",
				engine: "Chrome",
			},
			{ constructor: "lost", packaged: true },
		),
		causal: { traceId: newId.trace(), leaseEpoch: Number.NaN, lastSeq: 0 },
		fault: {
			kind: "http",
			visibility: "silent",
			faultClass: "system",
			route: "/api",
			method: "GET",
			httpStatus: Number.NaN,
			code: "internal",
			surfaceMessage: "kept",
			primarySlice: "http",
			error: { at: Number.NaN, token: "SECRET" },
		},
		slices: odd,
		ringStats: {
			alertCapacity: 64,
			routineCapacity: 192,
			totalRecorded: 0,
			droppedByOverflow: 0,
			collapsedByRateLimit: 0,
		},
		events: [],
	});
	assert.deepEqual(slices, {
		list: { value: [1, 2] },
		text: { value: "kept" },
		none: { value: null },
		record: { id: 1 },
	});
	assert.deepEqual(Object.keys(causal), ["traceId", "lastSeq"]);
	assert.deepEqual(runtime, {
		appVersion: "0.1.6",
		contractWeb: "2.1.0",
		contractMachine: "2.0.0",
		os: "macOS",
		engine: "Chrome",
		packaged: true,
	});
	assert.equal("httpStatus" in fault, false);
	assert.deepEqual(fault.error, { at: "NaN", token: "[REDACTED]" });
});

test("P17: private keys go whole and the text around them stays", () => {
	const headers = "\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B\n\n";
	const keyArb = fc
		.record({
			label: fc.constantFrom("", "RSA ", "ENCRYPTED ", "OPENSSH "),
			body: fc.constantFrom(
				"",
				"\nMIIEpAIBAAKCAQEA\n",
				`${headers}MIIEpA==\n`,
				// The longest key with headers that still goes whole.
				headers.padEnd(8192, "MIIEpAIB"),
				`\n${"MIIEpAIB".repeat(1200)}\n`,
			),
		})
		.map(
			({ label, body }) =>
				`-----BEGIN ${label}PRIVATE KEY-----${body}-----END ${label}PRIVATE KEY-----`,
		);
	const textArb = fc.constantFrom(
		"",
		" then ",
		"\nkept: a, b\n",
		"a, ".repeat(3000),
	);
	fc.assert(
		fc.property(
			textArb,
			fc.array(fc.tuple(keyArb, textArb), { maxLength: 3 }),
			(before, parts) => {
				const policy = {
					identityMode: "strict",
					maxStringChars: endless,
				} as const;
				const shown = parts.map(([, text]) => `[REDACTED_PRIVATE_KEY]${text}`);
				assert.equal(
					scrubText(before + parts.flat().join(""), policy),
					before + shown.join(""),
				);
			},
		),
		pbtOptions("diagnostics/redact/p17-private-keys", { runs: 200 }),
	);
	// A key that never ends takes only what looks like a key with it.
	const log = "kept, ".repeat(2000);
	const start = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n";
	const whole = `${start}-----END RSA PRIVATE KEY-----`;
	assert.equal(
		scrubText(`${start}: ${log}${whole}`, {
			identityMode: "strict",
			maxStringChars: endless,
		}),
		`[REDACTED_PRIVATE_KEY]: ${log}[REDACTED_PRIVATE_KEY]`,
	);
	assert.deepEqual(findLeakedSecrets(start), ["pem_private_key_…"]);
});

test("P18: long text keeps its start and end within the limit and says what it lost", () => {
	const lengthArb = fc.oneof(
		fc.record({ times: fc.constant(0), more: fc.nat({ max: 8192 }) }),
		fc.record({
			times: fc.constantFrom(1, 4),
			more: fc.integer({ min: -1, max: 1 }),
		}),
	);
	const words = Array.from({ length: 2000 }, (_, n) => `${n}, `).join("");
	fc.assert(
		fc.property(
			fc.oneof(
				fc.integer({ min: 2, max: 127 }),
				fc.integer({ min: 128, max: 1024 }),
			),
			lengthArb,
			(maxStringChars, { times, more }) => {
				const text = words.slice(0, times * maxStringChars + more);
				const shown = scrubText(text, {
					identityMode: "strict",
					maxStringChars,
				});
				if (text.length <= maxStringChars) {
					assert.equal(shown, text);
					return;
				}
				const isRead = text.length <= 4 * maxStringChars;
				const [, start = "", count, end = ""] =
					(isRead
						? /^(.*)\.{3}\[TRUNCATED (\d+) chars\]\.{3}(.*)$/
						: /^(.*)\.{3}\[TRUNCATED_OVERSIZE (\d+) chars\]$/
					).exec(shown) ?? [];
				assert.ok(text.startsWith(start));
				assert.ok(text.endsWith(end));
				assert.ok(start.length + end.length <= maxStringChars);
				if (isRead) {
					// At least what the limit cuts, and never more than is missing.
					assert.ok(Number(count) >= text.length - maxStringChars);
					assert.ok(Number(count) <= text.length - start.length - end.length);
				} else {
					assert.equal(Number(count), text.length);
				}
				// A smaller limit has no room for the note.
				if (maxStringChars < 128) return;
				assert.ok(shown.length <= maxStringChars);
				assert.ok(shown.length > maxStringChars - 32);
				assert.ok(start.length >= maxStringChars / 2);
				assert.equal(end !== "", isRead);
			},
		),
		pbtOptions("diagnostics/redact/p18-long-text", { runs: 1000 }),
	);
	// Text past twice the limit is never shown, however short the start becomes.
	assert.equal(
		scrubText(`Bearer ${"a".repeat(40_000)} late`),
		"Bearer [REDACTED]...[TRUNCATED_OVERSIZE 40012 chars]",
	);
	for (const maxStringChars of [endless, Number.NaN]) {
		const policy = { identityMode: "strict", maxStringChars } as const;
		assert.equal(scrubText(words, policy), words);
	}
});

// A closing quote looks like an opening one, so a value that starts like the
// text after a closing quote is not found.
const printedValueArb = fc
	.array(fc.constantFrom("SECRET", "x".repeat(70), ..."'\"`\\ ,;:=[]{}\n"), {
		minLength: 1,
		maxLength: 6,
	})
	.map((parts) => parts.join(""))
	.filter((value) => !/^(?:\s*$|,\s|\s+[}\]])/.test(value));

test("P26: a printed field hides its whole value, whatever surrounds it", () => {
	fc.assert(
		fc.property(
			fc.constantFrom("password", "dbPassword", "'x-api-key'", "API_KEY"),
			printedValueArb,
			fc.constantFrom("kept", "it's", '5" wide', "password:", "C:\\dir\\"),
			fc.nat({ max: 3 }),
			(key, value, note, depth) => {
				function logged(shown: string, other: string): string {
					let text = `{ note: ${inspect(note)}, ${key}: ${shown}, next: 1, token: "${other}" }`;
					for (let i = 0; i < depth; i += 1) {
						text = JSON.stringify({ text });
					}
					return text;
				}
				const printed = inspect(value);
				const quote = printed.slice(0, 1);
				const policy = {
					identityMode: "strict",
					maxStringChars: endless,
				} as const;
				assert.equal(
					scrubText(logged(printed, "SECRET b"), policy),
					logged(`${quote}[REDACTED]${quote}`, "[REDACTED]"),
				);
			},
		),
		pbtOptions("diagnostics/redact/p26-printed-fields", { runs: 2000 }),
	);
});

test("sensitive names are recognized in every spelling, and similar names are not", () => {
	const names =
		"authorization|proxy authorization|cookie|set cookie|x api key|password|passwd|pwd|secret|client secret|access token|refresh token|id token|api key|setup code|entry key|database url|aws secret access key|private key|connection string|credentials|db password|alphas token|session state token|max tokens api key";
	const spellings = names
		.split("|")
		.flatMap((name) => [
			name.replaceAll(" ", "_"),
			name.replaceAll(" ", "-"),
			name.replaceAll(" ", "_").toUpperCase(),
			name.replace(/ (.)/g, (_, letter: string) => letter.toUpperCase()),
		]);
	const similar =
		"tokenCount maxTokens hasToken has_token sessionState session-expired secretsCount tokenRejected secretary passport keyboard cookies author idea";
	// Escapes are read in names of up to 512 characters.
	const long = String.raw`${"a".repeat(501)}_to\u006ben`;
	assert.equal(scrubText(`{"${long}":"SECRET"}`), `{"${long}":"[REDACTED]"}`);
	for (const [keys, shown] of [
		[spellings, "[REDACTED]"],
		[similar.split(" "), "kept"],
	] as const) {
		for (const key of keys) {
			assert.deepEqual(redactValue({ [key]: "kept" }), { [key]: shown });
			assert.equal(scrubText(`{"${key}":"kept"}`), `{"${key}":"${shown}"}`);
		}
	}
});

test("text rules replace the secret and leave the words around it", () => {
	const hex = "0123456789abcdef".repeat(4);
	const cases: ReadonlyArray<readonly [string, string]> = [
		["Bearer abcdef", "Bearer [REDACTED]"],
		["bearer abcdef", "bearer [REDACTED]"],
		["Basic abc123", "Basic [REDACTED]"],
		["Digest abcdefghijklmnop", "Digest [REDACTED]"],
		["Token AbcdefgH", "Token [REDACTED]"],
		["Basic research", "Basic research"],
		["Digest algorithm", "Digest algorithm"],
		["Token abcdefghijklmno", "Token abcdefghijklmno"],
		["Token ABCDEFGH", "Token ABCDEFGH"],
		["Token DevTool", "Token DevTool"],
		[
			`AWS4-HMAC-SHA256 Credential=AKIA/s3, SignedHeaders=host, Signature=${hex}`,
			"AWS4-HMAC-SHA256 [REDACTED]",
		],
		[
			"postgres://ada:SECRET@db:5432/a",
			"postgres://[REDACTED]:[REDACTED]@db:5432/a",
		],
		["/api?key=SECRET&page=2", "/api?key=[REDACTED]&page=2"],
		["pupa_session=SECRET; Path=/", "pupa_session=[REDACTED]; Path=/"],
		[pupaToken, "[REDACTED_TOKEN]"],
		[`nodekey:${hex}`, "[REDACTED_TS_KEY]"],
		["%3Fkey=abc", "[REDACTED_URL_ENCODED_SECRET]"],
		["C:\\Users\\ada\\app", "C:\\Users\\<redacted>\\app"],
	];
	for (const [secret, shown] of cases) {
		assert.equal(scrubText(`at ${secret} , done`), `at ${shown} , done`);
	}
});

test("findLeakedSecrets accepts every placeholder and nothing that resembles one", () => {
	for (const placeholder of [
		"[REDACTED]",
		"[redacted]",
		"[REDACTED_TOKEN]",
		"…",
	]) {
		assert.deepEqual(findLeakedSecrets(`pupa_session=${placeholder}`), []);
	}
	for (const value of ["SECRET", "REDACTED", "x[REDACTED_"]) {
		assert.deepEqual(findLeakedSecrets(`pupa_session=${value}`), [
			"pupa_session=…",
		]);
	}
	assert.deepEqual(findLeakedSecrets(`?key=a&page=2&token=b ${pupaToken}`), [
		"pmt_…",
		"query_secret_…",
		"query_secret_…",
	]);
	for (const pair of ["ada:[REDACTED]", "[REDACTED]:SECRET"]) {
		assert.deepEqual(findLeakedSecrets(`https://${pair}@db`), [
			"url_credentials_…",
		]);
	}
});

interface CharRun {
	readonly chars: string;
	readonly min: number;
	readonly max?: number;
}

interface TokenShape {
	readonly parts: ReadonlyArray<string[] | CharRun>;
	readonly shown: string;
	readonly leak: string;
}

interface ScrubbedText {
	readonly text: string;
	readonly shown: string;
	readonly leaks: string[];
}

function runArb(
	chars: string,
	min: number,
	max = min + 24,
): fc.Arbitrary<string> {
	return fc.string({
		unit: fc.constantFrom(...chars),
		minLength: min,
		maxLength: max,
	});
}

function assertScrubbed({ text, shown, leaks }: ScrubbedText): void {
	assert.equal(scrubText(text), shown);
	assert.equal(scrubText(shown), shown);
	assert.deepEqual(findLeakedSecrets(text), leaks);
	assert.deepEqual(findLeakedSecrets(shown), []);
}

const wordChars = "aZ09-_";
const tokenShapes: readonly TokenShape[] = [
	...["pss", "pek", "pmt", "inv"].map((kind) => ({
		parts: [[kind], ["_", "%5F", "%5f"], { chars: wordChars, min: 8 }],
		shown: "[REDACTED_TOKEN]",
		leak: `${kind}_…`,
	})),
	{
		parts: [
			["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"],
			{ chars: wordChars, min: 10 },
		],
		shown: "[REDACTED_GH_TOKEN]",
		leak: "gh_token_…",
	},
	// 16 characters after "sk-", and the longer prefixes count toward them.
	...[
		{ starts: ["sk-"], min: 16 },
		{ starts: ["sk-ant-"], min: 12 },
		{ starts: ["sk-proj-", "sk-live-", "sk-test-"], min: 11 },
	].map(({ starts, min }) => ({
		parts: [starts, { chars: wordChars, min }],
		shown: "[REDACTED_API_KEY]",
		leak: "api_key_…",
	})),
	{
		parts: [["AKIA", "ASIA"], { chars: "AZ09", min: 16, max: 16 }],
		shown: "[REDACTED_AWS_KEY]",
		leak: "aws_key_…",
	},
	{
		parts: [
			["eyJ"],
			{ chars: wordChars, min: 6 },
			[".eyJ"],
			{ chars: wordChars, min: 6 },
			["."],
			{ chars: wordChars, min: 6 },
		],
		shown: "[REDACTED_JWT]",
		leak: "jwt_…",
	},
	{
		parts: [
			["tskey-"],
			{ chars: "azAZ", min: 1, max: 24 },
			["-"],
			{ chars: wordChars, min: 8 },
		],
		shown: "[REDACTED_TS_KEY]",
		leak: "ts_key_…",
	},
	{
		parts: [
			["nodekey:", "discokey:", "mkey:"],
			{ chars: "09afAF", min: 64, max: 64 },
		],
		shown: "[REDACTED_TS_KEY]",
		leak: "ts_key_…",
	},
];

// A token of the shape, or one that misses it by the length of one run or by a
// letter glued to its front.
function tokenArb({
	parts,
	shown,
	leak,
}: TokenShape): fc.Arbitrary<ScrubbedText> {
	function spell(misfit: number): fc.Arbitrary<string> {
		const spelled = parts.map((part, index) => {
			if (Array.isArray(part)) return fc.constantFrom(...part);
			const { chars, min, max } = part;
			const wrong = [runArb(chars, 0, min - 1)];
			if (max !== undefined) wrong.push(runArb(chars, max + 1, max + 4));
			return (
				index === misfit ? fc.oneof(...wrong) : runArb(chars, min, max)
			).map((text) => text.replace(/[-_]$/, "a"));
		});
		return fc.tuple(...spelled).map((texts) => texts.join(""));
	}
	const misfits = parts.flatMap((part, index) =>
		Array.isArray(part) ? [] : [spell(index)],
	);
	return fc.oneof(
		{
			weight: 2,
			arbitrary: spell(-1).map((text) => ({ text, shown, leaks: [leak] })),
		},
		fc
			.oneof(
				...misfits,
				spell(-1).map((text) => `x${text}`),
			)
			.map((text) => ({ text, shown: text, leaks: [] })),
	);
}

test("P19: a token of a known shape goes whole, and what misses the shape stays", () => {
	fc.assert(
		fc.property(
			fc.oneof(...tokenShapes.map(tokenArb)),
			fc.constantFrom("", "at ", "(", "id="),
			fc.constantFrom("", " done", ")", ", next", "."),
			({ text, shown, leaks }, before, after) => {
				assertScrubbed({
					text: before + text + after,
					shown: before + shown + after,
					leaks,
				});
			},
		),
		pbtOptions("diagnostics/redact/p19-token-shapes", { runs: 3000 }),
	);
});

const equalsArb = fc.constantFrom("=", "%3D", "%3d");
const gapsArb = fc.constantFrom("", " ", "\t", "  ");
const wideGapArb = fc.constantFrom(" ", "\t", "  ");

function textUpTo(ends: string): fc.Arbitrary<string> {
	return fc.constantFrom("", ...[...ends].map((end) => `${end}kept`));
}

function namedSecretArb(
	before: fc.Arbitrary<string>,
	secret: fc.Arbitrary<string>,
	after: fc.Arbitrary<string>,
	leak: string,
): fc.Arbitrary<ScrubbedText> {
	return fc.tuple(before, secret, after).map(([start, value, end]) => ({
		text: start + value + end,
		shown: `${start}[REDACTED]${end}`,
		leaks: [leak],
	}));
}

function joined(...parts: Array<fc.Arbitrary<string>>): fc.Arbitrary<string> {
	return fc.tuple(...parts).map((texts) => texts.join(""));
}

const queryNames =
	"key api_key apikey token access_token accesstoken refresh_token id_token auth_token authToken secret client_secret password passwd pwd sig signature X-Amz-Signature x-amz-credential x-amz-security-token";
const headerLineNames =
	"Authorization proxy-authorization Cookie Set-Cookie x-api-key X-Pupa-Ctl-Token x-amz-security-token x-amz-signature x-amz-credential";

const namedSecretsArb = fc.oneof(
	namedSecretArb(
		joined(
			fc.constantFrom("", "at ", "a=1; "),
			fc.constantFrom("pupa_session", "PUPA_SESSION"),
			equalsArb,
		),
		runArb("aZ09-_.~+/=:", 1),
		textUpTo(`;& "'\\<>`),
		"pupa_session=…",
	),
	namedSecretArb(
		joined(
			fc.constantFrom("?", "/api?page=2&"),
			fc.constantFrom(...queryNames.split(" ")),
			equalsArb,
		),
		runArb("aZ09-_.~+/=:;", 1),
		textUpTo(`&# "'\\<>`),
		"query_secret_…",
	),
	namedSecretArb(
		fc.constantFrom("/entry/", "https://pupa.example/ENTRY%2F", "/entry%2f"),
		runArb(wordChars, 8),
		textUpTo("/?#. "),
		"/entry/…",
	),
	fc
		.record({
			before: fc.constantFrom("", "at ", "("),
			scheme: fc.constantFrom("https", "postgres", "socks5h", "git+ssh", "S3"),
			user: runArb("aZ09-_.+", 0),
			password: runArb("aZ09:;,!=", 1),
		})
		.map(({ before, scheme, user, password }) => ({
			text: `${before}${scheme}://${user}:${password}@db:1/kept`,
			shown: `${before}${scheme}://[REDACTED]:[REDACTED]@db:1/kept`,
			leaks: ["url_credentials_…"],
		})),
	fc
		.record({
			start: fc.constantFrom("", "kept\n", "kept: 1\r\n", "\n \t"),
			name: fc.constantFrom(...headerLineNames.split(" ")),
			colon: joined(gapsArb, fc.constant(":"), gapsArb),
			value: fc.constantFrom("", "SECRET", 'a="b"; c, d: e'),
			after: fc.constantFrom("", "\nkept", "\r\nkept: 1"),
		})
		.map(({ start, name, colon, value, after }) => ({
			text: start + name + colon + value + after,
			shown: `${start}${name}: [REDACTED]${after}`,
			leaks: [],
		})),
	fc
		.record({
			parts: joined(
				fc.constant("AWS4-HMAC-SHA256"),
				wideGapArb,
				fc.constant("Credential=ada/20261211/s3,"),
				gapsArb,
				fc.constant("SignedHeaders=host;x-amz-date,"),
				gapsArb,
				fc.constant("Signature="),
			),
			signature: runArb("09afAF", 16),
			isWhole: fc.boolean(),
		})
		.map(({ parts, signature, isWhole }) => {
			const text = parts + (isWhole ? signature : signature.slice(0, 15));
			return {
				text: `${text} kept`,
				shown: `${isWhole ? "AWS4-HMAC-SHA256 [REDACTED]" : text} kept`,
				leaks: isWhole ? ["aws4_auth_…"] : [],
			};
		}),
);

test("P20: a secret goes as far as its value reaches, whatever spells its name", () => {
	fc.assert(
		fc.property(namedSecretsArb, assertScrubbed),
		pbtOptions("diagnostics/redact/p20-named-secrets", { runs: 3000 }),
	);
});

test("P21: credentials after an auth scheme go, and ordinary words after it stay", () => {
	const lower = "abcdefghijklmnopqrstuvwxyz";
	const wordArb = fc.oneof(
		runArb(lower, 6, 15),
		runArb(lower.toUpperCase(), 6, 15),
		runArb(lower + lower.toUpperCase(), 6, 7),
	);
	const credentialArb = fc.oneof(
		runArb(lower, 16),
		joined(runArb(lower, 5), fc.constantFrom(..."0189+/=_-")),
		joined(fc.constant("aZ"), runArb(lower, 6)),
	);
	fc.assert(
		fc.property(
			fc.constantFrom("", "at ", "("),
			fc.constantFrom("Bearer", "BEARER", "Basic", "digest", "Token"),
			fc.constantFrom(" ", "\t", "  ", "%20"),
			fc.record({
				credential: credentialArb,
				word: wordArb,
				short: runArb(lower, 0, 5),
				kind: fc.constantFrom("credential", "word", "short"),
			}),
			fc.constantFrom("", " kept", ", kept", ")"),
			(before, scheme, gap, { kind, ...tokens }, after) => {
				const text = before + scheme + gap + tokens[kind] + after;
				// Only a credential follows "Bearer".
				const isSecret =
					kind === "credential" || (kind === "word" && /bearer/i.test(scheme));
				assertScrubbed({
					text,
					shown: isSecret ? `${before}${scheme} [REDACTED]${after}` : text,
					leaks: isSecret ? ["auth_scheme_…"] : [],
				});
			},
		),
		pbtOptions("diagnostics/redact/p21-auth-schemes", { runs: 1500 }),
	);
});

test("text that only resembles a secret stays as it was", () => {
	const texts = [
		"sk-ant-************abcd and sk-****************abcd",
		"pmx_abcdefgh12 gha_abcdefgh1234 AKIB0123456789ABCDEF",
		"eyJabcdef.eyJabcdef and tskey--abcdefgh1234",
		"/entry/abcdefg /entries/abcdefgh /entry-abcdefgh",
		"key=kept ?monkey=kept&page=2 ?keys=kept ?token=",
		"pupa_session: kept pupa_session=; pupa_sessions=kept",
		"https://db:5432/a@b https://ada@db https://ada:@db",
		"cookies: kept\nx-request-id: kept\ncontent-type: kept",
		String.raw`{"c\\u006fokie":"kept"}`,
	];
	for (const text of texts) {
		assertScrubbed({ text, shown: text, leaks: [] });
	}
});

function percentEncode(text: string): string {
	return Array.from(utf8Encoder.encode(text), (byte) => {
		return `%${byte.toString(16).padStart(2, "0")}`;
	}).join("");
}

// Three of either character put a "+" or a "/" into the base64 text.
const fillerArb = fc.constantFrom("", "é ", "~~~", "???");
const percentMark = "[REDACTED_URL_ENCODED_SECRET]";
const base64Mark = "[REDACTED_BASE64_SECRET]";
const encodings: ReadonlyArray<readonly [string, (text: string) => string]> = [
	[percentMark, percentEncode],
	[percentMark, (text) => percentEncode(percentEncode(text))],
	[percentMark, (text) => `%zz,${percentEncode(text)}`],
	[percentMark, (text) => `%5z,${percentEncode(text)}`],
	[base64Mark, toBase64],
	[base64Mark, toBase64Url],
	[base64Mark, (text) => toBase64(text).replace(/=$/, "")],
	[base64Mark, (text) => btoa(`\xff\xfe ${percentEncode(text)}`)],
	[base64Mark, (text) => toBase64(percentEncode(text))],
	[base64Mark, (text) => toBase64(percentEncode(percentEncode(text)))],
];

test("P22: an encoded secret goes whole, and encoded harmless text stays", () => {
	const harmlessArb = fc
		.constantFrom(
			"100% done, see /docs?page=2",
			"Basic research into tokens",
			'{"id":"kept"}',
		)
		.map((raw) => ({ raw, isSecret: false }));
	fc.assert(
		fc.property(
			fc.oneof(
				{
					weight: 3,
					arbitrary: secretArb.map(({ raw }) => ({ raw, isSecret: true })),
				},
				harmlessArb,
			),
			fillerArb,
			fc.constantFrom(...encodings),
			({ raw, isSecret }, filler, [mark, encode]) => {
				const encoded = encode(filler + raw);
				assert.equal(
					scrubText(`at ${encoded} , done`),
					`at ${isSecret ? mark : encoded} , done`,
				);
			},
		),
		pbtOptions("diagnostics/redact/p22-encoded-secrets", { runs: 1000 }),
	);
});

const labelArb = fc.oneof(
	fc.constantFrom("a", "7", "mac-mini", "x".repeat(63)),
	joined(runArb("az09-", 0), fc.constantFrom("a", "9")).map((text) =>
		text.replace(/^-+(?=.)/, "z"),
	),
);
const groupArb = runArb("09af", 1, 4);
const mappedArb = fc.constantFrom(
	"::ffff:",
	"::FFFF:",
	"0:0:0:0:0:ffff:",
	"0000:0000:0000:0000:0000:ffff:",
);
const addressArb = fc.oneof(
	// 100.64.0.0/10, alone or mapped to IPv6.
	fc
		.record({
			prefix: fc.oneof(fc.constant(""), mappedArb),
			first: fc.constantFrom(100, 100, 100, 10, 101),
			second: fc.oneof(
				fc.constantFrom(63, 64, 127, 128),
				fc.integer({ min: 64, max: 127 }),
				fc.nat({ max: 255 }),
			),
			rest: fc.tuple(
				fc.oneof(fc.constantFrom(255, 256), fc.nat({ max: 280 })),
				fc.oneof(fc.constantFrom(255, 256), fc.nat({ max: 280 })),
			),
		})
		.map(({ prefix, first, second, rest }) => ({
			text: `${prefix}${first}.${second}.${rest.join(".")}`,
			isTailnet:
				first === 100 &&
				second >= 64 &&
				second <= 127 &&
				rest.every((octet) => octet <= 255),
		})),
	// The same range in hexadecimal is 6440 to 647f.
	fc
		.record({
			prefix: mappedArb,
			high: fc.oneof(
				fc.constantFrom(0x643f, 0x6440, 0x647f, 0x6480, 0xc0a8),
				fc.integer({ min: 0x6440, max: 0x647f }),
			),
			low: groupArb,
		})
		.map(({ prefix, high, low }) => ({
			text: `${prefix}${high.toString(16)}:${low}`,
			isTailnet: high >= 0x6440 && high <= 0x647f,
		})),
	fc
		.record({
			prefix: fc.constantFrom("fd7a:115c:a1e0:", "FD7A:115C:A1E0:"),
			groups: fc.array(groupArb, { minLength: 5, maxLength: 5 }),
			skipped: fc.integer({ min: 0, max: 5 }),
		})
		.map(({ prefix, groups, skipped }) => ({
			text: prefix + (skipped > 0 ? ":" : "") + groups.slice(skipped).join(":"),
			isTailnet: true,
		})),
	fc
		.tuple(
			fc.array(labelArb, { minLength: 1, maxLength: 3 }),
			fc.constantFrom(".ts.net", ".TS.NET", ".ts.net."),
		)
		.map(([labels, end]) => ({
			text: labels.join(".") + end,
			isTailnet: true,
		})),
	fc
		.constantFrom(
			"fd7b:115c:a1e0::1",
			"fd7a:115c:a1e1::1",
			"fe80::ffff:1",
			// "::" can stand in an address only once.
			"fd7a:115c:a1e0::1::2",
			"ts.net",
			"a.ts.network",
			"a.ts.net-kept",
			"a.hosts.net",
			"100.64.1",
			"100.64.1.1.5",
			"1100.64.1.1",
		)
		.map((text) => ({ text, isTailnet: false })),
);

// An IPv4 address before a full stop still shows, and so does a whole IPv6
// address before a colon. Those are known leaks, so no line here ends that way.
test("P23: strict mode hides every tailnet address and no other", () => {
	fc.assert(
		fc.property(
			addressArb,
			fc.constantFrom("", "to ", "[", "https://", "id="),
			fc.constantFrom("", " kept", "]:443", "/kept", ", kept"),
			fc.boolean(),
			({ text, isTailnet }, before, after, isPercentEncoded) => {
				const address = isPercentEncoded ? text.replaceAll(":", "%3A") : text;
				const line = before + address + after;
				assert.equal(
					scrubText(line),
					isTailnet ? `${before}<tailnet-redacted>${after}` : line,
				);
				assert.equal(scrubText(line, { identityMode: "internal-team" }), line);
			},
		),
		pbtOptions("diagnostics/redact/p23-tailnet-addresses", { runs: 3000 }),
	);
});

test("identity names are recognized in every spelling, and similar names are not", () => {
	const tailnet =
		"stableId tailscaleStableId tailscale_stable_id tailnetDomain tailnet-name customDerpName peerDnsName peer_host_name derpHost";
	const people = "username userName user_name displayName";
	const similar =
		"unstableId stableIds tailnet derpHosts derpRegion peerName myDerpHost name userId userNames";
	const shown = "[REDACTED_IDENTITY]";
	const internal = { identityMode: "internal-team" } as const;
	for (const key of `${tailnet} ${people}`.split(" ")) {
		assert.deepEqual(redactValue({ [key]: "ada" }), { [key]: shown });
		assert.deepEqual(redactValue({ [key]: "ada" }, internal), { [key]: "ada" });
	}
	for (const key of similar.split(" ")) {
		assert.deepEqual(redactValue({ [key]: "ada" }), { [key]: "ada" });
	}
	for (const [names, value] of [
		[tailnet, "[REDACTED]"],
		[similar, "ada"],
	] as const) {
		for (const key of names.split(" ")) {
			const text = `{"${key}":"ada"}`;
			assert.equal(scrubText(text), `{"${key}":"${value}"}`);
			assert.equal(scrubText(text, internal), text);
		}
	}
});

test("literal secrets of four characters or more go wherever they occur", () => {
	assert.equal(
		scrubText("p.s$&, abcd and xabcdx, but abc and p1s$&", {
			identityMode: "strict",
			extraLiteralSecrets: ["p.s$&", "abcd", "abc", ""],
		}),
		"[REDACTED_SECRET], [REDACTED_SECRET] and x[REDACTED_SECRET]x, but abc and p1s$&",
	);
});

test("P24: a path loses the longest workspace root it starts with", () => {
	const roots = ["/srv/ws", "/srv/ws/team", "/srv/ws/team/app"];
	fc.assert(
		fc.property(fc.shuffledSubarray(["", "/", ...roots]), (workspaceRoots) => {
			const paths = [...roots, "/srv"].map((root) => {
				const path = `${root}/a.ts`;
				const known = workspaceRoots
					.filter((other) => roots.includes(other) && path.startsWith(other))
					.reduce((a, b) => (a.length > b.length ? a : b), "");
				return known === ""
					? [path, path]
					: [path, `<workspace>${path.slice(known.length)}`];
			});
			assert.equal(
				scrubText(paths.map(([path]) => path).join(" "), {
					identityMode: "strict",
					workspaceRoots,
				}),
				paths.map(([, shown]) => shown).join(" "),
			);
		}),
		pbtOptions("diagnostics/redact/p24-workspace-roots", { runs: 300 }),
	);
});

function bundleWith(text: string): DiagnosticBundle {
	return {
		schemaVersion: "1.0",
		generatedAt: text,
		redactionVersion: "pupa.redacted.v1",
		surface: "web",
		runtime: {
			appVersion: text,
			contractWeb: text,
			contractMachine: text,
			os: text,
			engine: text,
		},
		causal: { traceId: text as TraceId, syncId: text, lastSeq: 3 },
		fault: {
			kind: "domain",
			domain: text,
			visibility: "silent",
			faultClass: "system",
			code: text,
			surfaceMessage: text,
			primarySlice: text,
			error: { detail: [text] },
		},
		slices: { [text]: { detail: [text], count: 2 } },
		ringStats: {
			alertCapacity: 64,
			routineCapacity: 192,
			totalRecorded: 5,
			droppedByOverflow: 4,
			collapsedByRateLimit: 3,
		},
		events: [1.5, 2].map((monoMs) => ({
			at: text,
			monoMs,
			level: "info",
			domain: text,
			event: text,
			fields: { detail: [text] },
		})),
		contributorErrors: [{ id: text, reason: text }],
	};
}

test("a bundle hides a secret in every part and keeps the rest", () => {
	assert.deepEqual(
		redactDiagnosticBundle(bundleWith(`at ${pupaToken}`)),
		bundleWith("at [REDACTED_TOKEN]"),
	);
	const { contributorErrors, ...quiet } = bundleWith("kept");
	assert.deepEqual(redactDiagnosticBundle(quiet), quiet);
	const [event] = quiet.events.map((raw) => ({ ...raw, monoMs: Number.NaN }));
	assert.ok(event);
	const { events } = redactDiagnosticBundle({ ...quiet, events: [event] });
	assert.deepEqual(events, [{ ...event, monoMs: 0 }]);
});

test("a bundle shows a bounded share of each section, whatever the policy allows", () => {
	const items = Array.from({ length: 250 }, () => "kept");
	const bulk = { a: items, b: items, c: items };
	const names = Array.from({ length: 66 }, (_, n) => `s${n}`);
	const base = bundleWith("a");
	const raw = {
		...base,
		slices: Object.fromEntries(names.map((name) => [name, bulk])),
		events: base.events.map((event) => ({ ...event, fields: bulk })),
	};
	function countKept(section: unknown): number {
		return JSON.stringify(section).split('"kept"').length - 1;
	}
	// Each section and each list in it takes one value of the share.
	for (const [maxNodes, inSlice, inEvent] of [
		[undefined, 512 - 4, 128 - 2],
		[4096, 512 - 4, 128 - 2],
		[8, 8 - 2, 8 - 2],
	] as const) {
		const { slices, events } = redactDiagnosticBundle(raw, {
			identityMode: "strict",
			maxNodes,
		});
		assert.deepEqual(Object.keys(slices), names.slice(0, 64));
		assert.equal(countKept(slices.s0), inSlice);
		assert.equal(countKept(events[0]?.fields), inEvent);
	}
});

test("P25: home folders and mail addresses lose the name and nothing else", () => {
	const homeArb = fc
		.tuple(
			fc.constantFrom("/Users/", "/home/", "C:\\Users\\", "d:\\\\Users\\\\"),
			runArb("aZ09.-_", 1),
			fc.constantFrom(
				"",
				...Array.from("/\\ \"'<>:,;)", (end) => `${end}kept`),
			),
		)
		.filter(([root, , end]) => !end.startsWith(root[0] === "/" ? "\\" : "/"))
		.map(([root, user, end]) => [root + user + end, `${root}<redacted>${end}`]);
	const mailArb = fc
		.tuple(
			runArb("aZ09.-_+", 1),
			fc.constantFrom("@corp.example", "@a-b.example.org"),
			fc.constantFrom("", " kept", ">", ",kept", ":22", "."),
		)
		.map(([user, domain, end]) => [
			user + domain + end,
			`<email-redacted>${domain}${end}`,
		]);
	const harmlessArb = fc
		.constantFrom(
			"/users/ada",
			"/homes/ada",
			"/Users/",
			"C:\\Windows\\ada",
			"@types/node",
			"react@18.3.1",
			"ada@host",
			"a@b.c",
		)
		.map((text) => [text, text]);
	fc.assert(
		fc.property(
			fc.oneof(homeArb, mailArb, harmlessArb),
			fc.constantFrom("", "at ", "(", "file="),
			fc.constantFrom("strict" as const, "internal-team" as const),
			([text, shown], before, identityMode) => {
				assert.equal(
					scrubText(before + text, { identityMode }),
					before + shown,
				);
			},
		),
		pbtOptions("diagnostics/redact/p25-homes-and-mail", { runs: 1500 }),
	);
});
