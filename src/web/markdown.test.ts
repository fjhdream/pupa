import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { Handle, type Member } from "../shared/events.ts";
import { newId } from "../shared/ids.ts";
import { markdownOptions } from "./markdown.ts";

const claude: Member = {
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse("claude"),
	displayName: "Claude",
	agent: { runner: "claude-code", model: "claude-haiku-5-5" },
};

const render = (body: string, mentioned: readonly Member[] = [claude]) =>
	renderToStaticMarkup(
		createElement(Markdown, markdownOptions(mentioned), body),
	);

test("renders a mention of a member as a chip", () => {
	assert.equal(
		render("请 @claude 看看"),
		'<p>请 <span class="mention mention-agent" title="Claude · @claude">@claude</span> 看看</p>',
	);
});

test("leaves mentions in code and mentions the server did not resolve as text", () => {
	assert.equal(
		render("`@claude` and\n\n```\n@claude\n```"),
		"<p><code>@claude</code> and</p>\n<pre><code>@claude\n</code></pre>",
	);
	assert.equal(render("@claude", []), "<p>@claude</p>");
});

test("escapes raw HTML instead of rendering it", () => {
	assert.equal(
		render('<img src=x onerror="alert(1)">'),
		"&lt;img src=x onerror=&quot;alert(1)&quot;&gt;",
	);
	assert.equal(render("a <b>b</b>"), "<p>a &lt;b&gt;b&lt;/b&gt;</p>");
});

test("opens links in a new tab and drops script URLs", () => {
	assert.equal(
		render("[docs](https://example.com) [bad](javascript:alert(1))"),
		'<p><a href="https://example.com" target="_blank" rel="noreferrer">docs</a> <a href="" target="_blank" rel="noreferrer">bad</a></p>',
	);
});
