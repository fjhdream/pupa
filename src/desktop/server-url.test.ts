import assert from "node:assert/strict";
import { test } from "node:test";
import {
	cloudOrigin,
	defaultCloudOrigin,
	isTailnetHttpOrigin,
	isTailnetServerOrigin,
	parseServerUrl,
	tailnetHttpWarning,
} from "./server-url.ts";

test("the cloud default is https://app.pupa-ai.com, and a saved address is not overwritten", () => {
	assert.equal(defaultCloudOrigin, "https://app.pupa-ai.com");
	assert.deepEqual(parseServerUrl(defaultCloudOrigin), {
		ok: true,
		origin: "https://app.pupa-ai.com",
		unencrypted: false,
	});
	assert.equal(cloudOrigin(undefined), "https://app.pupa-ai.com");
	assert.equal(cloudOrigin("https://pupa-ai.com"), "https://pupa-ai.com");
	assert.equal(
		cloudOrigin("https://pupa.example.com"),
		"https://pupa.example.com",
	);
});

test("an https address is the origin of that service", () => {
	assert.deepEqual(parseServerUrl("  https://pupa.example.com/room  "), {
		ok: true,
		origin: "https://pupa.example.com",
		unencrypted: false,
	});
});

test("a public http address is accepted and marked unencrypted", () => {
	assert.deepEqual(parseServerUrl("http://203.0.113.10:8787/x"), {
		ok: true,
		origin: "http://203.0.113.10:8787",
		unencrypted: true,
	});
});

test("http on this computer is accepted without the unencrypted warning", () => {
	for (const input of [
		"http://127.0.0.1:8787",
		"http://localhost:8787/",
		"http://[::1]:8787",
	]) {
		const parsed = parseServerUrl(input);
		assert.equal(parsed.ok, true, input);
		if (parsed.ok) assert.equal(parsed.unencrypted, false, input);
	}
});

test("a database URL, a blank address, and an address with a password are refused", () => {
	assert.equal(parseServerUrl("").ok, false);
	assert.equal(parseServerUrl("   ").ok, false);
	assert.equal(parseServerUrl("postgres://pupa:pupa@db/pupa").ok, false);
	assert.equal(parseServerUrl("ftp://pupa.example.com").ok, false);
	assert.equal(
		parseServerUrl("https://user:secret@pupa.example.com").ok,
		false,
	);
});

test("Quad100 is always refused as a Pupa server address", () => {
	for (const input of [
		"http://100.100.100.100",
		"https://100.100.100.100",
		"http://100.100.100.100:8787",
		"http://[::ffff:100.100.100.100]:8787",
		"https://[::ffff:6464:6464]",
	]) {
		const plain = parseServerUrl(input);
		assert.equal(plain.ok, false, input);
		if (!plain.ok) assert.match(plain.message, /100\.100\.100\.100/);

		const withOptIn = parseServerUrl(input, {
			allowTailnetHttp: true,
			tailnetOnly: true,
		});
		assert.equal(withOptIn.ok, false, `${input} with opt-in`);
		if (!withOptIn.ok) assert.match(withOptIn.message, /100\.100\.100\.100/);
	}
});

test("Tailnet addresses require https:// by default and accept http:// only with explicit opt-in", () => {
	for (const warning of tailnetHttpWarning) {
		assert.match(warning, /WireGuard/);
		assert.match(warning, /secure cookie/i);
	}

	for (const httpsUrl of [
		"https://pupa.tail1234.ts.net",
		"https://pupa.tail1234.ts.net/room",
		"https://100.64.0.1:8443",
		"https://[fd7a:115c:a1e0::1]:8443",
	]) {
		const parsed = parseServerUrl(httpsUrl);
		assert.equal(parsed.ok, true, httpsUrl);
		if (parsed.ok) {
			assert.equal(parsed.unencrypted, false, httpsUrl);
			assert.equal(isTailnetServerOrigin(parsed.origin), true, httpsUrl);
			assert.equal(isTailnetHttpOrigin(parsed.origin), false, httpsUrl);
		}
		assert.equal(parseServerUrl(httpsUrl, { tailnetOnly: true }).ok, true);
	}

	for (const httpUrl of [
		"http://pupa.tail1234.ts.net:8787",
		"http://100.64.0.1:8787",
		"http://100.127.255.254:8787",
		"http://[fd7a:115c:a1e0::1]:8787",
		"http://[::ffff:100.64.0.1]:8787",
	]) {
		const refused = parseServerUrl(httpUrl);
		assert.equal(refused.ok, false, httpUrl);
		if (!refused.ok) assert.match(refused.message, /https:\/\/\*\.ts\.net/);

		const allowed = parseServerUrl(httpUrl, { allowTailnetHttp: true });
		assert.equal(allowed.ok, true, `${httpUrl} allowed`);
		if (allowed.ok) {
			assert.equal(allowed.unencrypted, true, httpUrl);
			assert.equal(isTailnetServerOrigin(allowed.origin), true, httpUrl);
			assert.equal(isTailnetHttpOrigin(allowed.origin), true, httpUrl);
		}
	}
});

test("tailnetOnly rejects non-Tailnet hosts with a Tailnet-specific message", () => {
	for (const input of [
		"https://pupa.example.com",
		"https://app.pupa-ai.com",
		"http://127.0.0.1:8787",
		"http://203.0.113.10:8787",
	]) {
		const parsed = parseServerUrl(input, {
			tailnetOnly: true,
			allowTailnetHttp: true,
		});
		assert.equal(parsed.ok, false, input);
		if (!parsed.ok) assert.match(parsed.message, /Tailnet/);
	}
});
