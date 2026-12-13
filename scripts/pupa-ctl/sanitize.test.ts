import assert from "node:assert/strict";
import { test } from "node:test";
import {
	findLeakedSecrets,
	sanitizeJsonValue,
	sanitizeText,
} from "./sanitize.ts";

test("sanitizeText redacts all Pupa prefixed tokens including base64url dashes", () => {
	const pss = "pss_AbCdEfGh0123456789_xyz-";
	const pek = "pek_0123456789abcdef_XYZ";
	const pmt = "pmt_machineTokenValue_1234";
	const inv = "inv_inviteTokenValue_5678";
	const raw = `tokens: ${pss}, ${pek}, ${pmt}, ${inv}`;

	const cleaned = sanitizeText(raw);

	assert.equal(
		cleaned,
		"tokens: [REDACTED_TOKEN], [REDACTED_TOKEN], [REDACTED_TOKEN], [REDACTED_TOKEN]",
	);
	assert.deepEqual(findLeakedSecrets(cleaned), []);
});

test("sanitizeText preserves non-secret text and short prefixes", () => {
	const text =
		"room dlv_0123456789abcdef had pss_short and normal_pss_0123456789abcdef";
	assert.equal(sanitizeText(text), text);
	assert.deepEqual(findLeakedSecrets(text), []);
});

test("sanitizeText redacts HTTP header lines while preserving header names and line endings", () => {
	const raw = [
		"GET /api/deliveries HTTP/1.1",
		"Host: 127.0.0.1:4000",
		"Cookie: pupa_session=pss_secretvalue1234; theme=dark",
		"  Set-Cookie: pupa_session=pss_othervalue5678; HttpOnly; Path=/",
		"Authorization: Bearer pmt_machineSecret1234",
		"Content-Type: application/json",
	].join("\r\n");

	const cleaned = sanitizeText(raw);

	assert.equal(
		cleaned,
		[
			"GET /api/deliveries HTTP/1.1",
			"Host: 127.0.0.1:4000",
			"Cookie: [REDACTED]",
			"  Set-Cookie: [REDACTED]",
			"Authorization: [REDACTED]",
			"Content-Type: application/json",
		].join("\r\n"),
	);
	assert.deepEqual(findLeakedSecrets(cleaned), []);
});

test("sanitizeText redacts entry key query parameters and inline pupa_session cookies", () => {
	const raw =
		'url="http://127.0.0.1:4000/enter?key=pek_1234567890abcdef&next=/room#top" cookie="pupa_session=pss_abcdef12345678; Path=/"';

	const cleaned = sanitizeText(raw);

	assert.equal(
		cleaned,
		'url="http://127.0.0.1:4000/enter?key=[REDACTED]&next=/room#top" cookie="pupa_session=[REDACTED]; Path=/"',
	);
	assert.deepEqual(findLeakedSecrets(cleaned), []);
	assert.equal(sanitizeText(cleaned), cleaned);
});

test("sanitizeText redacts JSON header fields and HAR/CDP header entries while keeping JSON valid", () => {
	const raw = JSON.stringify({
		headers: {
			Cookie: "pupa_session=pss_1234567890abcdef",
			"Set-Cookie": "pupa_session=pss_9876543210fedcba; Path=/",
			authorization: "Bearer pmt_secret12345678",
			host: "127.0.0.1:4000",
		},
		entries: [
			{ name: "Cookie", value: "pupa_session=pss_1111222233334444" },
			{ name: "Authorization", value: "Bearer secret-jwt" },
			{ name: "Accept", value: "application/json" },
		],
		note: "pupa_session=raw_non_prefixed_cookie",
	});

	const cleaned = sanitizeText(raw);
	const parsed = JSON.parse(cleaned) as {
		headers: Record<string, string>;
		entries: { name: string; value: string }[];
		note: string;
	};

	assert.equal(parsed.headers.Cookie, "[REDACTED]");
	assert.equal(parsed.headers["Set-Cookie"], "[REDACTED]");
	assert.equal(parsed.headers.authorization, "[REDACTED]");
	assert.equal(parsed.headers.host, "127.0.0.1:4000");
	assert.equal(parsed.entries[0]?.value, "[REDACTED]");
	assert.equal(parsed.entries[1]?.value, "[REDACTED]");
	assert.equal(parsed.entries[2]?.value, "application/json");
	assert.equal(parsed.note, "pupa_session=[REDACTED]");
	assert.deepEqual(findLeakedSecrets(cleaned), []);
});

test("sanitizeText redacts oversized, escaped, HAR/CDP, and truncated JSON sensitive values", () => {
	assert.equal(
		sanitizeText(JSON.stringify({ cookie: `sessionid=${"a".repeat(600)}` })),
		'{"cookie":"[REDACTED]"}',
	);
	assert.equal(
		sanitizeText(JSON.stringify({ cookie: `a"b\\c${"d".repeat(5000)}` })),
		'{"cookie":"[REDACTED]"}',
	);

	const doubleSerialized = JSON.stringify(
		JSON.stringify({ authorization: `Bearer ${"x".repeat(1200)}` }),
	);
	const cleanedDouble = sanitizeText(doubleSerialized);
	assert.deepEqual(JSON.parse(JSON.parse(cleanedDouble) as string), {
		authorization: "[REDACTED]",
	});
	assert.ok(!cleanedDouble.includes("x".repeat(10)));
	assert.deepEqual(findLeakedSecrets(cleanedDouble), []);

	assert.equal(
		sanitizeText(
			JSON.stringify({ name: "Cookie", value: `s=${"z".repeat(2000)}` }),
		),
		'{"name":"Cookie","value":"[REDACTED]"}',
	);

	const prettyHar = JSON.stringify(
		{ name: "cookie", value: "sessionid=SUPERSECRET" },
		null,
		2,
	);
	assert.deepEqual(JSON.parse(sanitizeText(prettyHar)), {
		name: "cookie",
		value: "[REDACTED]",
	});
	assert.deepEqual(
		JSON.parse(sanitizeText('{\n  "cookie":\n  "sessionid=SUPERSECRET"\n}')),
		{ cookie: "[REDACTED]" },
	);
	assert.deepEqual(
		JSON.parse(JSON.parse(sanitizeText(JSON.stringify(prettyHar))) as string),
		{ name: "cookie", value: "[REDACTED]" },
	);
	assert.deepEqual(
		JSON.parse(
			sanitizeText(
				JSON.stringify({
					"set-cookie": ["sessionid=SUPERSECRET", "b=2"],
					client_secret: "CLIENT_SECRET_123",
				}),
			),
		),
		{ "set-cookie": ["[REDACTED]"], client_secret: "[REDACTED]" },
	);

	const cleanedTruncated = sanitizeText(
		`{"cookie":"sessionid=${"a".repeat(2000)}`,
	);
	assert.equal(cleanedTruncated, '{"cookie":"[REDACTED]');
	assert.ok(!cleanedTruncated.includes("a".repeat(10)));
});

test("sanitizeJsonValue recursively redacts nested leaves without mutating input", () => {
	const input = {
		url: "http://127.0.0.1:4000/enter?key=pek_1234567890abcdef",
		headers: {
			cookie: "raw-cookie-value",
			"set-cookie": ["pupa_session=pss_1234567890abcdef; HttpOnly"],
			authorization: "Bearer some-other-token",
			accept: "text/html",
		},
		cdpHeaders: [{ name: "Authorization", value: "Bearer hidden" }],
		nested: [
			{ token: "inv_1234567890abcdef", count: 3, ok: true, empty: null },
		],
	};
	const beforeSnapshot = structuredClone(input);

	const cleaned = sanitizeJsonValue(input);

	assert.deepEqual(input, beforeSnapshot);
	assert.equal(cleaned.url, "http://127.0.0.1:4000/enter?key=[REDACTED]");
	assert.equal(cleaned.headers.cookie, "[REDACTED]");
	assert.deepEqual(cleaned.headers["set-cookie"], ["[REDACTED]"]);
	assert.equal(cleaned.headers.authorization, "[REDACTED]");
	assert.equal(cleaned.headers.accept, "text/html");
	assert.equal(cleaned.cdpHeaders[0]?.value, "[REDACTED]");
	assert.equal(cleaned.nested[0]?.token, "[REDACTED_TOKEN]");
	assert.equal(cleaned.nested[0]?.count, 3);
	assert.equal(cleaned.nested[0]?.ok, true);
	assert.equal(cleaned.nested[0]?.empty, null);
	assert.deepEqual(findLeakedSecrets(JSON.stringify(cleaned)), []);
});

test("findLeakedSecrets catches unredacted tokens and cookies without returning raw secrets", () => {
	const raw =
		"pss_1234567890abcdef pek_abcdef12345678 pmt_11223344556677 inv_aabbccddeeff00 pupa_session=rawcookie pupa_session=[REDACTED]";

	const leaks = findLeakedSecrets(raw);

	assert.deepEqual(leaks, [
		"pss_…",
		"pek_…",
		"pmt_…",
		"inv_…",
		"pupa_session=…",
	]);
	for (const leak of leaks) {
		assert.ok(!leak.includes("1234567890abcdef"));
		assert.ok(!leak.includes("rawcookie"));
	}
});
