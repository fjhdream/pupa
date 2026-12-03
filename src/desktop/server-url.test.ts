import assert from "node:assert/strict";
import { test } from "node:test";
import {
	cloudOrigin,
	defaultCloudOrigin,
	parseServerUrl,
} from "./server-url.ts";

test("the cloud default is https://pupa.neosober.tech, and a saved address is not overwritten", () => {
	assert.equal(defaultCloudOrigin, "https://pupa.neosober.tech");
	assert.deepEqual(parseServerUrl(defaultCloudOrigin), {
		ok: true,
		origin: "https://pupa.neosober.tech",
		unencrypted: false,
	});
	assert.equal(cloudOrigin(undefined), "https://pupa.neosober.tech");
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
