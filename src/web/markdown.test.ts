import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { Handle, type Member } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { markdownOptions } from "./markdown.ts";

const claude: Member = {
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse("claude"),
	displayName: "Claude",
	agent: {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: defaultClaudePermissions,
	},
};

const render = (
	body: string,
	mentioned: readonly Member[] = [claude],
	typed = false,
) =>
	renderToStaticMarkup(
		createElement(Markdown, markdownOptions(mentioned, { typed }), body),
	);

const typed = (body: string) => render(body, [claude], true);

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

test("renders a GFM table inside a scroll wrapper, and strikethrough", () => {
	assert.equal(
		render("| 文件 | 状态 |\n| --- | --- |\n| a.ts | 通过 |"),
		'<div class="table-scroll"><table><thead><tr><th>文件</th><th>状态</th></tr></thead><tbody><tr><td>a.ts</td><td>通过</td></tr></tbody></table></div>',
	);
	assert.equal(render("~~旧方案~~"), "<p><del>旧方案</del></p>");
});

test("links a bare URL and still chips a mention beside it", () => {
	assert.equal(
		render("@claude 看 https://example.com/a"),
		'<p><span class="mention mention-agent" title="Claude · @claude">@claude</span> 看 <a href="https://example.com/a" target="_blank" rel="noreferrer">https://example.com/a</a></p>',
	);
});

test("shows an image as a link and does not load it", () => {
	assert.equal(
		render("![build chart](https://example.com/c.png)"),
		'<p><a href="https://example.com/c.png" target="_blank" rel="noreferrer">build chart</a></p>',
	);
	assert.equal(
		render("![](https://example.com/c.png)"),
		'<p><a href="https://example.com/c.png" target="_blank" rel="noreferrer">https://example.com/c.png</a></p>',
	);
});

test("typed text keeps each line break as one break", () => {
	assert.equal(typed("第一行\n第二行"), "<p>第一行<br/>\n第二行</p>");
	assert.equal(
		typed("- 第一项\n  接着写\n- 第二项"),
		"<ul>\n<li>第一项<br/>\n接着写</li>\n<li>第二项</li>\n</ul>",
	);
	assert.equal(typed("第一行  \n第二行"), "<p>第一行<br/>\n第二行</p>");
	assert.equal(
		typed("请 @claude 看\n两行"),
		'<p>请 <span class="mention mention-agent" title="Claude · @claude">@claude</span> 看<br/>\n两行</p>',
	);
});

test("typed text leaves the lines of a code block alone", () => {
	assert.equal(typed("```\na\nb\n```"), "<pre><code>a\nb\n</code></pre>");
	assert.equal(typed("`a b`"), "<p><code>a b</code></p>");
});

test("text that was not typed by a person wraps as Markdown does", () => {
	assert.equal(
		render("一段被折成\n两行的回复"),
		"<p>一段被折成\n两行的回复</p>",
	);
});
