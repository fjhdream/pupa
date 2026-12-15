import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyLink } from "./links.ts";

const origin = "http://127.0.0.1:51234";

test("keeps a page of the app in the window", () => {
	assert.equal(classifyLink(`${origin}/d/dlv_123`, origin), "stay");
	assert.equal(classifyLink(`${origin}/`, origin), "stay");
});

test("opens another site or a mail address in the default browser", () => {
	assert.equal(
		classifyLink("https://example.com/docs", origin),
		"open-in-browser",
	);
	assert.equal(
		classifyLink("http://127.0.0.1:8787/", origin),
		"open-in-browser",
	);
	assert.equal(
		classifyLink("http://localhost:51234/", origin),
		"open-in-browser",
	);
	assert.equal(
		classifyLink("mailto:someone@example.com", origin),
		"open-in-browser",
	);
});

test("blocks every other kind of link", () => {
	for (const url of [
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,hi",
		"about:blank",
		`blob:${origin}/preview`,
		"ftp://example.com/",
		"not a url",
	]) {
		assert.equal(classifyLink(url, origin), "block", url);
	}
});
