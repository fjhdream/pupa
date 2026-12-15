import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { newId } from "../ids.ts";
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
import type { DiagnosticBundle, DiagnosticEventRecord } from "./types.ts";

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

test("P2: zero leak of OS home paths, workspace roots, and strict-vs-internal identity modes", () => {
	fc.assert(
		fc.property(
			safeUserSegment,
			fc.constantFrom("mac", "linux", "win", "win-json"),
			fc.stringMatching(/^[a-z0-9_-]{3,12}$/),
			(user, osKind, repoName) => {
				if (
					"redacted".includes(user) ||
					"workspace".includes(user) ||
					"identity".includes(user)
				) {
					return;
				}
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

				const strictOut = JSON.stringify(
					redactValue(input, {
						identityMode: "strict",
						workspaceRoots: [wsRoot],
					}),
				);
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
	];

	for (const maxStringChars of [8192, Number.POSITIVE_INFINITY]) {
		for (let i = 0; i < vectors.length; i += 1) {
			const vector = vectors[i] ?? "";
			const t0 = performance.now();
			const out = scrubText(vector, {
				identityMode: "strict",
				maxStringChars,
			});
			const elapsedMs = performance.now() - t0;
			assert.equal(typeof out, "string");
			assert.ok(
				elapsedMs < 100,
				`ReDoS vector #${i} (${vector.length} chars, max=${maxStringChars}) took ${elapsedMs.toFixed(2)}ms`,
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
				mode: "shared",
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
				mode: "shared",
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
					mode: "shared",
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
