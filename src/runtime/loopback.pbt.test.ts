import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { pbtOptions } from "../../packages/contract/src/pbt.ts";
import { isLoopbackHostname, normalizeHostname } from "./loopback.ts";

test("loopback hostnames include mapped and expanded IP literals", () => {
	for (const host of [
		"localhost",
		"LOCALHOST",
		"localhost.",
		"127.0.0.1",
		"127.0.0.0",
		"127.255.255.255",
		"::1",
		"[::1]",
		"0:0:0:0:0:0:0:1",
		"[0:0:0:0:0:0:0:1%lo0]",
		"::ffff:127.0.0.1",
		"[::ffff:7f00:0001]",
	]) {
		assert.equal(isLoopbackHostname(host), true, `expected loopback: ${host}`);
	}

	for (const host of [
		"",
		"0.0.0.0",
		"127.999.0.1",
		"127.01.0.1",
		"127.0.0.1.",
		"127.0.0.1:8080",
		"127.0.0.1/32",
		"127.0.1",
		":::1",
		"::1::1",
		"::ffff:127.0.0.256",
		"::ffff:7f00:10000",
		"192.168.1.1",
		"[localhost]",
		"localhost.evil.example",
		"::",
		"::2",
		"100.64.0.1",
		"192.0.2.1",
	]) {
		assert.equal(
			isLoopbackHostname(host),
			false,
			`expected non-loopback: ${host}`,
		);
	}
});

test("normalizeHostname strips brackets, zones, trailing DNS dot, and unwraps IPv4-mapped IPv6", () => {
	assert.equal(normalizeHostname("  LOCALHOST.  "), "localhost");
	assert.equal(normalizeHostname("[::1]"), "::1");
	assert.equal(normalizeHostname("[2001:0DB8:0:0:0:0:0:1]"), "2001:db8::1");
	assert.equal(normalizeHostname("[fe80::1%en0]"), "fe80::1");
	assert.equal(normalizeHostname("Box.EXAMPLE.ORG."), "box.example.org");
	assert.equal(normalizeHostname("::ffff:100.64.0.1"), "100.64.0.1");
	assert.equal(normalizeHostname("[::FFFF:6440:0001]"), "100.64.0.1");
	assert.equal(normalizeHostname("0:0:0:0:0:ffff:192.0.2.1"), "192.0.2.1");
	assert.equal(normalizeHostname("::ffff:c000:0201"), "192.0.2.1");
	assert.equal(normalizeHostname("100.64.0.1."), "100.64.0.1.");
	assert.equal(normalizeHostname("box.example.org.."), "box.example.org..");
});

test("normalizeHostname stays stable after stripping a zone or a trailing dot", () => {
	for (const raw of [
		"& %:",
		"! .",
		"&.%:",
		"/.%:",
		"[::1].",
		"::ffff:127.0.0.1.",
		"[localhost].",
	]) {
		const once = normalizeHostname(raw);
		assert.equal(normalizeHostname(once), once);
		assert.equal(once, once.trim());
	}
	assert.equal(normalizeHostname("& %:"), "&");
	assert.equal(normalizeHostname("! ."), "!");
	assert.equal(normalizeHostname("&.%:"), "&");
	assert.equal(normalizeHostname("/.%:"), "/");
	assert.equal(normalizeHostname("[::1]."), "::1");
	assert.equal(normalizeHostname("::ffff:127.0.0.1."), "127.0.0.1");
	assert.equal(normalizeHostname("[localhost]."), "localhost");
});

test("PBT: normalizeHostname is idempotent", () => {
	fc.assert(
		fc.property(fc.string({ maxLength: 80 }), (raw) => {
			const once = normalizeHostname(raw);
			const twice = normalizeHostname(once);
			assert.equal(twice, once);
		}),
		pbtOptions("runtime/loopback/invariants", {
			runs: 300,
			examples: [
				["& %:"],
				["! ."],
				["&.%:"],
				["/.%:"],
				["[::1]."],
				["::ffff:127.0.0.1."],
				["[localhost]."],
			],
		}),
	);
});
