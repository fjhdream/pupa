import assert from "node:assert/strict";
import { test } from "node:test";
import { type GuardInput, guardRequest } from "./guard.ts";

const request = (overrides: Partial<GuardInput>): GuardInput => ({
	method: "GET",
	path: "/api/deliveries",
	host: "localhost:8787",
	origin: undefined,
	contentType: undefined,
	...overrides,
});

const codeOf = (overrides: Partial<GuardInput>) =>
	guardRequest(request(overrides))?.code ?? null;

test("accepts requests addressed to a loopback host", () => {
	for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787"]) {
		assert.equal(codeOf({ host }), null);
	}
});

test("rejects a host that is not loopback", () => {
	for (const host of ["evil.example", "evil.example:8787", "", "a b"]) {
		assert.equal(codeOf({ host }), "forbidden_origin");
	}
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
		"null",
	]) {
		assert.equal(codeOf({ origin }), "forbidden_origin");
	}
});

test("requires a JSON content type on API writes", () => {
	assert.equal(
		codeOf({ method: "POST", contentType: "text/plain" }),
		"invalid_request",
	);
	assert.equal(codeOf({ method: "POST" }), "invalid_request");
	assert.equal(
		codeOf({ method: "DELETE", path: "/api/deliveries/x" }),
		"invalid_request",
	);
	assert.equal(
		codeOf({ method: "POST", contentType: "application/json; charset=utf-8" }),
		null,
	);
});

test("leaves non-API requests and API reads without a body type alone", () => {
	assert.equal(codeOf({ method: "GET" }), null);
	assert.equal(codeOf({ method: "POST", path: "/index.html" }), null);
	assert.equal(codeOf({ method: "POST", path: "/apiary" }), null);
});
