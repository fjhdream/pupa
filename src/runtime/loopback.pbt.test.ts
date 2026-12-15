import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { pbtOptions } from "../../packages/contract/src/pbt.ts";
import {
	classifyHost,
	evaluateTailnetUrlPolicy,
	isLoopbackHostname,
	isTailnetFqdn,
	isTailnetHost,
	isTailnetIp,
	isTailnetIpv4,
	isTailnetIpv6,
	isTailnetShortName,
	isTailscaleQuad100,
	loopbackHostnames,
	normalizeHostname,
} from "./loopback.ts";

const rfc1123LabelArb = fc
	.oneof(
		fc.stringMatching(/^[a-z0-9]$/),
		fc
			.tuple(
				fc.stringMatching(/^[a-z0-9]$/),
				fc.stringMatching(/^[a-z0-9-]{0,18}$/),
				fc.stringMatching(/^[a-z0-9]$/),
			)
			.map(([first, mid, last]) => `${first}${mid}${last}`),
	)
	.filter((label) => label.length >= 1 && label.length <= 63);

const toHex16 = (hi: number, lo: number): string =>
	(((hi << 8) | lo) >>> 0).toString(16).padStart(4, "0");

test("backwards compatibility of loopbackHostnames and isLoopbackHostname", () => {
	assert.deepEqual(loopbackHostnames, ["localhost", "127.0.0.1", "[::1]"]);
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
		assert.equal(classifyHost(host), "loopback", `expected loopback: ${host}`);
	}

	for (const host of [
		"",
		"0.0.0.0",
		"127.999.0.1",
		"127.01.0.1",
		"127.0.0.1.",
		"192.168.1.1",
		"[localhost]",
		"localhost.evil.example",
		"::",
		"::2",
		"100.64.0.1",
		"100.100.100.100",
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
	assert.equal(normalizeHostname("[fe80::1%en0]"), "fe80::1");
	assert.equal(normalizeHostname("Box.Tail123.TS.NET."), "box.tail123.ts.net");
	assert.equal(normalizeHostname("::ffff:100.64.0.1"), "100.64.0.1");
	assert.equal(normalizeHostname("[::FFFF:6440:0001]"), "100.64.0.1");
	assert.equal(
		normalizeHostname("0:0:0:0:0:ffff:100.100.100.100"),
		"100.100.100.100",
	);
	assert.equal(normalizeHostname("::ffff:6464:6464"), "100.100.100.100");
	assert.equal(normalizeHostname("100.64.0.1."), "100.64.0.1.");
	assert.equal(normalizeHostname("box.tail.ts.net.."), "box.tail.ts.net..");
});

test("isTailscaleQuad100 detects all encodings of 100.100.100.100 and rejects neighbors", () => {
	for (const quad of [
		"100.100.100.100",
		" 100.100.100.100 ",
		"[100.100.100.100]",
		"::ffff:100.100.100.100",
		"[::ffff:100.100.100.100]",
		"::FFFF:6464:6464",
		"[::ffff:6464:6464%utun0]",
		"0000:0000:0000:0000:0000:ffff:6464:6464",
	]) {
		assert.equal(isTailscaleQuad100(quad), true, `expected quad100: ${quad}`);
		assert.equal(isTailnetIpv4(quad), false);
		assert.equal(isTailnetIpv4(quad, { allowQuad100: true }), true);
		assert.equal(isTailnetIp(quad), false);
		assert.equal(isTailnetIp(quad, { allowQuad100: true }), true);
		assert.equal(classifyHost(quad), "tailnet-quad100");
		assert.equal(isTailnetHost(quad), false);
	}

	for (const notQuad of [
		"100.100.100.99",
		"100.100.100.101",
		"100.100.100.100.",
		"100.100.100.0100",
		"::ffff:0:100.100.100.100",
	]) {
		assert.equal(isTailscaleQuad100(notQuad), false);
	}
});

test("PBT: RFC 6598 100.64.0.0/10 classification across dotted, mapped, hex, and bracketed forms", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 64, max: 127 }),
			fc.integer({ min: 0, max: 255 }),
			fc.integer({ min: 0, max: 255 }),
			fc.constantFrom(
				"plain",
				"mapped-dotted",
				"mapped-dotted-bracket",
				"mapped-hex",
				"mapped-hex-upper-zone",
			),
			(b, c, d, form) => {
				const isQuad = b === 100 && c === 100 && d === 100;
				const plain = `100.${b}.${c}.${d}`;
				const hex = `${toHex16(100, b)}:${toHex16(c, d)}`;
				let candidate = plain;
				if (form === "mapped-dotted") candidate = `::ffff:${plain}`;
				else if (form === "mapped-dotted-bracket")
					candidate = `[::ffff:${plain}]`;
				else if (form === "mapped-hex") candidate = `::ffff:${hex}`;
				else if (form === "mapped-hex-upper-zone")
					candidate = `[::FFFF:${hex.toUpperCase()}%utun4]`;

				assert.equal(normalizeHostname(candidate), plain);
				assert.equal(isTailscaleQuad100(candidate), isQuad);
				assert.equal(isTailnetIpv4(candidate), !isQuad);
				assert.equal(isTailnetIpv4(candidate, { allowQuad100: true }), true);
				assert.equal(isTailnetIp(candidate), !isQuad);
				assert.equal(
					classifyHost(candidate),
					isQuad ? "tailnet-quad100" : "tailnet-ipv4",
				);
				assert.equal(isTailnetHost(candidate), !isQuad);
			},
		),
		pbtOptions("runtime/loopback/tailnet-ipv4", { runs: 250 }),
	);
});

test("PBT: non-RFC-6598 IPv4 addresses are rejected by isTailnetIpv4", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: 255 }),
			fc.integer({ min: 0, max: 255 }),
			fc.integer({ min: 0, max: 255 }),
			fc.integer({ min: 0, max: 255 }),
			(a, b, c, d) => {
				fc.pre(!(a === 100 && b >= 64 && b <= 127));
				const ip = `${a}.${b}.${c}.${d}`;
				assert.equal(isTailnetIpv4(ip, { allowQuad100: true }), false);
				assert.equal(isTailnetIp(ip, { allowQuad100: true }), false);
				assert.equal(isTailscaleQuad100(ip), false);
			},
		),
		pbtOptions("runtime/loopback/non-tailnet-ipv4", { runs: 250 }),
	);
});

test("rejects malformed IPv4 and IPv6 literals", () => {
	for (const bad of [
		"100.064.0.1",
		"100.64.00.1",
		"100.64.0.01",
		"100.64.256.1",
		"100.64.-1.1",
		"100.64.0.1:8080",
		"100.64.0.1/32",
		"100.64.0",
		"100.64.0.1.2",
		"100.64.0.1.",
		"fd7a:115c:a1e0::gggg",
		"fd7a:115c:a1e0::12345",
		"fd7a:115c:a1e0:::1",
		"fd7a:115c:a1e0::1::2",
		"fd7a:115c:a1e0:1:2:3:4::5",
		"fd7a:115c:a1e0:1:2:3:4:5:6",
		"fd7a:115c:a1e0:1:2:3:4",
		"[fd7a:115c:a1e0::1",
		"fd7a:115c:a1e0::1]",
		"::ffff:100.64.999.1",
		"::ffff:10000:0001",
	]) {
		assert.equal(isTailnetIpv4(bad, { allowQuad100: true }), false, bad);
		assert.equal(isTailnetIpv6(bad), false, bad);
		assert.equal(isTailnetIp(bad, { allowQuad100: true }), false, bad);
	}
});

test("PBT: Tailscale IPv6 ULA fd7a:115c:a1e0::/48 classification across full, compressed, bracketed, and zoned forms", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 0, max: 0xffff }), {
				minLength: 5,
				maxLength: 5,
			}),
			fc.constantFrom("full", "compressed", "bracket-upper", "zoned"),
			(tail, form) => {
				const [h3, h4, h5, h6, h7] = tail;
				const hexTail = [h3, h4, h5, h6, h7].map((v) =>
					(v ?? 0).toString(16).padStart(4, "0"),
				);
				let candidate = `fd7a:115c:a1e0:${hexTail.join(":")}`;
				if (form === "compressed") {
					candidate = `fd7a:115c:a1e0::${(h6 ?? 0).toString(16)}:${(h7 ?? 0).toString(16)}`;
				} else if (form === "bracket-upper") {
					candidate = `[FD7A:115C:A1E0::${(h7 ?? 0).toString(16).toUpperCase()}]`;
				} else if (form === "zoned") {
					candidate = `[fd7a:115c:a1e0::${(h7 ?? 0).toString(16)}%utun3]`;
				}

				assert.equal(isTailnetIpv6(candidate), true);
				assert.equal(isTailnetIp(candidate), true);
				assert.equal(classifyHost(candidate), "tailnet-ipv6");
				assert.equal(isTailnetHost(candidate), true);
			},
		),
		pbtOptions("runtime/loopback/tailnet-ipv6", { runs: 250 }),
	);
});

test("PBT: non-Tailscale IPv6 prefixes are rejected by isTailnetIpv6", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: 0xffff }),
			fc.integer({ min: 0, max: 0xffff }),
			fc.integer({ min: 0, max: 0xffff }),
			fc.integer({ min: 0, max: 0xffff }),
			(h0, h1, h2, h7) => {
				fc.pre(!(h0 === 0xfd7a && h1 === 0x115c && h2 === 0xa1e0));
				const ip = `${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}::${h7.toString(16)}`;
				assert.equal(isTailnetIpv6(ip), false);
			},
		),
		pbtOptions("runtime/loopback/non-tailnet-ipv6", { runs: 200 }),
	);
});

test("PBT: MagicDNS FQDN and short name classification", () => {
	fc.assert(
		fc.property(
			rfc1123LabelArb,
			rfc1123LabelArb,
			fc.boolean(),
			fc.boolean(),
			(node, tailnet, upper, trailingDot) => {
				let fqdn = `${node}.${tailnet}.ts.net`;
				if (upper) fqdn = fqdn.toUpperCase();
				if (trailingDot) fqdn = `${fqdn}.`;

				assert.equal(isTailnetFqdn(fqdn), true);
				assert.equal(classifyHost(fqdn), "tailnet-fqdn");
				assert.equal(isTailnetHost(fqdn), true);

				if (node !== "localhost") {
					assert.equal(isTailnetShortName(node), true);
					const allow = new Set([node]);
					assert.equal(isTailnetShortName(node.toUpperCase(), allow), true);
					assert.equal(
						classifyHost(node, { allowedTailnetShortNames: allow }),
						"tailnet-short",
					);
					assert.equal(
						isTailnetHost(node, { allowedTailnetShortNames: allow }),
						true,
					);
					assert.equal(classifyHost(node), "other");
					assert.equal(isTailnetHost(node), false);
				}
			},
		),
		pbtOptions("runtime/loopback/magicdns", { runs: 200 }),
	);

	for (const badFqdn of [
		"ts.net",
		".ts.net",
		"node.ts.net.evil.com",
		"-bad.tail.ts.net",
		"bad-.tail.ts.net",
		"a..tail.ts.net",
		"a.tail.ts.net..",
		`${"a".repeat(64)}.tail.ts.net`,
		"a_b.tail.ts.net",
		"[a.tail.ts.net]",
	]) {
		assert.equal(isTailnetFqdn(badFqdn), false, badFqdn);
	}

	assert.equal(isTailnetShortName("localhost"), false);
	assert.equal(isTailnetShortName("LOCALHOST"), false);
	assert.equal(isTailnetShortName("a.b"), false);
	assert.equal(isTailnetShortName("-bad"), false);
	assert.equal(isTailnetShortName("bad-"), false);
	assert.equal(isTailnetShortName("[box]"), false);
	assert.equal(isTailnetShortName("box", new Set()), false);
});

test("evaluateTailnetUrlPolicy enforces Quad100 ban, HTTPS default on Tailnet, and opt-in WireGuard HTTP", () => {
	for (const rawUrl of [
		"http://100.100.100.100/",
		"https://100.100.100.100/",
		"http://[::ffff:100.100.100.100]:8787/",
		"https://[::ffff:6464:6464]/",
	]) {
		assert.deepEqual(
			evaluateTailnetUrlPolicy(new URL(rawUrl), { allowTailnetHttp: true }),
			{ allowed: false, reason: "quad100_forbidden" },
			rawUrl,
		);
	}

	const allowedShort = new Set(["mac-studio"]);
	for (const rawUrl of [
		"http://100.64.1.2:8787/",
		"http://[::ffff:100.64.1.2]:8787/",
		"http://[fd7a:115c:a1e0::1]:8787/",
		"http://box.tail123.ts.net:8787/",
		"http://mac-studio:8787/",
	]) {
		assert.deepEqual(
			evaluateTailnetUrlPolicy(new URL(rawUrl), {
				allowedTailnetShortNames: allowedShort,
			}),
			{ allowed: false, reason: "tailnet_https_required" },
			rawUrl,
		);
		assert.deepEqual(
			evaluateTailnetUrlPolicy(new URL(rawUrl), {
				allowTailnetHttp: true,
				allowedTailnetShortNames: allowedShort,
			}),
			{ allowed: true, secureCookie: false, wireguardOnlyHttp: true },
			rawUrl,
		);
	}

	for (const rawUrl of [
		"https://box.tail123.ts.net/",
		"https://100.64.1.2:8443/",
		"https://[fd7a:115c:a1e0::1]:8443/",
		"https://pupa.example.com/",
		"https://localhost:8443/",
	]) {
		assert.deepEqual(
			evaluateTailnetUrlPolicy(new URL(rawUrl)),
			{ allowed: true, secureCookie: true, wireguardOnlyHttp: false },
			rawUrl,
		);
	}

	for (const rawUrl of [
		"http://localhost:8787/",
		"http://127.0.0.1:8787/",
		"http://[::1]:8787/",
		"http://192.168.1.20:8787/",
		"http://pupa.example.com:8787/",
		"http://intranet:8787/",
	]) {
		assert.deepEqual(
			evaluateTailnetUrlPolicy(new URL(rawUrl)),
			{ allowed: true, secureCookie: false, wireguardOnlyHttp: false },
			rawUrl,
		);
	}
});

test("PBT: normalizeHostname is idempotent and host kinds partition consistently", () => {
	fc.assert(
		fc.property(fc.string({ maxLength: 80 }), (raw) => {
			const once = normalizeHostname(raw);
			const twice = normalizeHostname(once);
			assert.equal(twice, once);

			const kind = classifyHost(raw);
			const expectedTailnet =
				kind === "tailnet-ipv4" ||
				kind === "tailnet-ipv6" ||
				kind === "tailnet-fqdn" ||
				kind === "tailnet-short";
			assert.equal(isTailnetHost(raw), expectedTailnet);
		}),
		pbtOptions("runtime/loopback/invariants", { runs: 300 }),
	);
});
