import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { loadProof, proofMarkdown } from "./artifact-proof.ts";

const signal = new AbortController().signal;
const load = (bytes: number, name = "说明.md") =>
	loadProof("/local", name, "application/octet-stream", bytes, signal);

test("skips downloads for empty, unsupported and oversized files", async (t) => {
	const fetch = t.mock.method(globalThis, "fetch", () => assert.fail());
	for (const preview of [
		await load(0),
		await load(4, "设计.svg"),
		await load(128 * 1024 + 1),
	]) {
		assert.ok("message" in preview);
	}
	assert.equal(fetch.mock.callCount(), 0);
});

test("reads local UTF-8 only and disables redirects and caching", async (t) => {
	t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
		assert.equal(url, "/local");
		assert.equal(options.mode, "same-origin");
		assert.equal(options.redirect, "error");
		assert.equal(options.cache, "no-store");
		assert.equal(options.signal, signal);
		return new Response("# 说明");
	});
	assert.deepEqual(await load(8), { text: "# 说明", markdown: true });
	assert.deepEqual(await load(8, "说明.txt"), {
		text: "# 说明",
		markdown: false,
	});
	assert.ok("message" in (await load(10)));
});

test("cancels oversized streams without showing partial content", async (t) => {
	let cancelled = false;
	t.mock.method(
		globalThis,
		"fetch",
		() =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new Uint8Array([65, 66]));
						controller.enqueue(new Uint8Array([67]));
					},
					cancel() {
						cancelled = true;
					},
				}),
			),
	);
	assert.ok("message" in (await load(2)));
	assert.equal(cancelled, true);
});

test("rejects invalid UTF-8 and binary control characters", async (t) => {
	const inputs = [255, 0, 7];
	t.mock.method(
		globalThis,
		"fetch",
		() => new Response(Uint8Array.of(inputs.pop() ?? 65)),
	);
	while (inputs.length) assert.ok("message" in (await load(1)));
});

test("Markdown preserves text without active HTML, links or image requests", () => {
	const html = renderToStaticMarkup(
		createElement(
			Markdown,
			proofMarkdown,
			"# 标题\n\n[文档](https://example.test/) ![图示](//example.test/x)\n\n<img src='/private'>\n\n<script>alert(1)</script>",
		),
	);
	assert.match(html, /<h1>标题<\/h1>/);
	assert.match(html, /〔链接〕文档 .*https:\/\/example\.test\//);
	assert.match(html, /〔图片〕图示 .*\/\/example\.test\/x/);
	assert.doesNotMatch(html, /<(a|img|link|script)\b/);
});

test("Markdown shows dangerous, relative and reference destinations verbatim", () => {
	const html = renderToStaticMarkup(
		createElement(
			Markdown,
			proofMarkdown,
			"[**说明**](javascript:alert(1)) ![](data:text/html,abc) [稿件][a] ![插图][b]\n\n[a]: <../草稿 1.md>\n[b]: ./图%20片.png",
		),
	);
	assert.match(html, /〔链接〕<strong>说明<\/strong>/);
	assert.ok(html.includes("javascript:alert(1)"));
	assert.match(html, /〔图片〕 .*data:text\/html,abc/);
	assert.ok(html.includes("../草稿 1.md"));
	assert.ok(html.includes("./图%20片.png"));
	assert.doesNotMatch(html, /<(a|img|link|script)\b|(?:href|src)=/);
});

test("Markdown limits expanded link and image destinations per render", () => {
	const source = `[稿][a] ![图][a]\n\n[a]: ${"x".repeat(16 * 1024)}`;
	const render = (text: string) =>
		renderToStaticMarkup(createElement(Markdown, proofMarkdown, text));
	assert.match(render(source), /〔图片〕/);
	assert.throws(() => render(`[甲](x) ${source}`), /引用地址总长度超限/);
	assert.match(render(source), /〔链接〕/);
});

test("larger Markdown files stay readable as plain text", async (t) => {
	const text = "#".repeat(32 * 1024 + 1);
	t.mock.method(globalThis, "fetch", () => new Response(text));
	assert.deepEqual(await load(text.length), { text, markdown: false });
});
