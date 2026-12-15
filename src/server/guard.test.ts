import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createGuard,
	type GuardInput,
	reachableFromOtherComputers,
} from "./guard.ts";

const request = (overrides: Partial<GuardInput>): GuardInput => ({
	method: "GET",
	path: "/api/deliveries",
	host: "localhost:8787",
	origin: undefined,
	contentType: undefined,
	...overrides,
});

const localGuard = createGuard(undefined);
const publicGuard = createGuard(new URL("https://pupa.example.com"));

const codeOf = (overrides: Partial<GuardInput>, guard = localGuard) =>
	guard(request(overrides))?.code ?? null;

test("accepts requests addressed to a loopback host", () => {
	for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787"]) {
		assert.equal(codeOf({ host }), null);
		assert.equal(codeOf({ host }, publicGuard), null);
	}
});

test("rejects a host that is not loopback or the public URL's", () => {
	for (const host of ["evil.example", "evil.example:8787", "", "a b"]) {
		assert.equal(codeOf({ host }), "forbidden_origin");
		assert.equal(codeOf({ host }, publicGuard), "forbidden_origin");
	}
	assert.equal(codeOf({ host: "pupa.example.com" }), "forbidden_origin");
});

test("accepts the public URL's host and origin", () => {
	assert.equal(codeOf({ host: "pupa.example.com" }, publicGuard), null);
	assert.equal(
		codeOf(
			{
				host: "pupa.example.com",
				method: "POST",
				origin: "https://pupa.example.com",
				contentType: "application/json",
			},
			publicGuard,
		),
		null,
	);
});

test("accepts a loopback origin and a request without one", () => {
	for (const origin of [
		undefined,
		"http://localhost:5173",
		"http://127.0.0.1:8787",
		"http://[::1]:8787",
	]) {
		assert.equal(codeOf({ origin }), null);
	}
});

test("rejects a foreign origin", () => {
	for (const origin of [
		"https://evil.example",
		"http://localhost.evil.example",
		"https://pupa.example.com.evil.example",
		"null",
	]) {
		assert.equal(codeOf({ origin }), "forbidden_origin");
		assert.equal(codeOf({ origin }, publicGuard), "forbidden_origin");
	}
});

test("leaves the origin of machine routes alone but still checks their host", () => {
	for (const path of ["/api/machine/jobs", "/api/machine/jobs/run_x/steps"]) {
		assert.equal(codeOf({ path, origin: "https://evil.example" }), null);
		assert.equal(
			codeOf({ path, host: "evil.example", origin: "https://evil.example" }),
			"forbidden_origin",
		);
	}
	assert.equal(
		codeOf({ path: "/api/machines", origin: "https://evil.example" }),
		"forbidden_origin",
	);
});

test("requires a JSON content type on API writes", () => {
	assert.equal(
		codeOf({ method: "POST", contentType: "text/plain" }),
		"invalid_request",
	);
	assert.equal(codeOf({ method: "POST" }), "invalid_request");
	assert.equal(
		codeOf({ method: "DELETE", path: "/api/machines/x" }),
		"invalid_request",
	);
	assert.equal(
		codeOf({ method: "POST", path: "/api/machine/jobs/x/result" }),
		"invalid_request",
	);
	assert.equal(
		codeOf({ method: "POST", contentType: "application/json; charset=utf-8" }),
		null,
	);
	assert.equal(
		codeOf({
			method: "POST",
			path: "/api/deliveries/dlv_abc/images",
			contentType: "image/png",
		}),
		null,
	);
	assert.equal(
		codeOf({
			method: "POST",
			path: "/api/deliveries/dlv_abc/artifacts",
			contentType: "application/pdf",
		}),
		null,
	);
	assert.equal(
		codeOf({
			method: "POST",
			path: "/api/machine/workspaces/wsp_abc/artifacts",
			contentType: "application/octet-stream",
		}),
		null,
	);
	assert.equal(
		codeOf({
			method: "PUT",
			path: "/api/machine/workspaces/wsp_abc/blobs/0123456789abcdef",
			contentType: "application/octet-stream",
		}),
		null,
	);
});

test("refuses HEAD on the API, which would open a stream nobody reads", () => {
	for (const path of ["/api/deliveries/x/events", "/api/machine/jobs"]) {
		const head = { method: "HEAD", path, contentType: "application/json" };
		assert.equal(localGuard(request(head))?.status, 405);
	}
	assert.equal(codeOf({ method: "HEAD", path: "/index.html" }), null);
});

test("leaves non-API requests and API reads without a body type alone", () => {
	assert.equal(codeOf({ method: "GET" }), null);
	assert.equal(codeOf({ method: "POST", path: "/index.html" }), null);
	assert.equal(codeOf({ method: "POST", path: "/apiary" }), null);
});

test("allows configured Tailnet FQDNs, IPv4, IPv6, IPv4-mapped forms, and short names", () => {
	const tailnetGuard = createGuard(new URL("https://pupa.tail1234.ts.net"), {
		allowedHosts: [
			"pupa.tail1234.ts.net.",
			"100.64.12.34",
			"fd7a:115c:a1e0:0:0:0:0:42",
		],
		allowTailnetShortNames: new Set(["pupa"]),
	});
	for (const host of [
		"pupa.tail1234.ts.net",
		"PUPA.TAIL1234.TS.NET.:443",
		"100.64.12.34:8787",
		"[::ffff:100.64.12.34]:8787",
		"[fd7a:115c:a1e0::42]:8787",
		"fd7a:115c:a1e0::42",
		"pupa:8787",
		"127.0.5.9:8787",
	]) {
		assert.equal(
			codeOf({ host }, tailnetGuard),
			null,
			`expected allowed host: ${host}`,
		);
	}
	assert.equal(
		codeOf(
			{
				host: "pupa.tail1234.ts.net",
				origin: "https://pupa.tail1234.ts.net",
				method: "POST",
				contentType: "application/json",
			},
			tailnetGuard,
		),
		null,
	);
	assert.equal(
		codeOf(
			{
				host: "[fd7a:115c:a1e0::42]:8787",
				origin: "https://[fd7a:115c:a1e0::42]:8787",
			},
			tailnetGuard,
		),
		null,
	);
	for (const forbidden of [
		"other.tail1234.ts.net",
		"100.64.12.35:8787",
		"[fd7a:115c:a1e0::43]:8787",
		"otherbox:8787",
	]) {
		assert.equal(
			codeOf({ host: forbidden }, tailnetGuard),
			"forbidden_origin",
			`expected rejected host: ${forbidden}`,
		);
	}
});

test("always rejects Quad100 even when explicitly configured", () => {
	const misconfigured = createGuard(new URL("http://100.100.100.100:8787"), {
		allowedHosts: ["100.100.100.100", "::ffff:100.100.100.100"],
	});
	for (const host of [
		"100.100.100.100",
		"100.100.100.100:8787",
		"[::ffff:100.100.100.100]:8787",
	]) {
		assert.equal(codeOf({ host }, misconfigured), "forbidden_origin");
	}
	assert.equal(
		codeOf({ origin: "http://100.100.100.100" }, misconfigured),
		"forbidden_origin",
	);
	assert.equal(
		codeOf({ origin: "http://[::ffff:100.100.100.100]:8787" }, misconfigured),
		"forbidden_origin",
	);
});

test("rejects any request carrying a Tailscale-Funnel-Request header", () => {
	const tailnetGuard = createGuard(new URL("https://pupa.tail1234.ts.net"), {
		allowedHosts: ["pupa.tail1234.ts.net"],
	});
	for (const path of ["/api/session", "/api/machine/heartbeat", "/"]) {
		const rejection = tailnetGuard(
			request({
				path,
				host: "pupa.tail1234.ts.net",
				funnelHeader: "?1",
			}),
		);
		assert.equal(rejection?.status, 403);
		assert.equal(rejection?.code, "forbidden_origin");
	}
	assert.equal(
		codeOf({ host: "pupa.tail1234.ts.net", funnelHeader: "   " }, tailnetGuard),
		null,
	);
});

test("reachableFromOtherComputers treats Tailscale exposure as reachable", () => {
	assert.equal(reachableFromOtherComputers("127.0.0.1", undefined), false);
	assert.equal(reachableFromOtherComputers("127.0.0.1", undefined, true), true);
	assert.equal(
		reachableFromOtherComputers("127.0.0.1", new URL("https://a.ts.net")),
		true,
	);
});
