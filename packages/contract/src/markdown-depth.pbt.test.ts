import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { fromMarkdown } from "mdast-util-from-markdown";
import { nestsTooDeep } from "./markdown-depth.ts";
import { pbtOptions } from "./pbt.ts";

type Root = ReturnType<typeof fromMarkdown>;

function depthOf(node: Root | Root["children"][number]): number {
	const own = node.type === "blockquote" || node.type === "listItem" ? 1 : 0;
	const inner = "children" in node ? node.children.map(depthOf) : [];
	return own + Math.max(0, ...inner);
}

const pieces = fc.constantFrom(
	...["- ", "* ", "+ ", "-", "> ", ">", "1. ", "12) ", "1.", "- - -"],
	...[" ", "  ", "    ", "\t", "a", "```", "\n", "\n", "\r\n"],
);
const texts = fc
	.array(pieces, { maxLength: 40, size: "max" })
	.map((parts) => parts.join(""));

test("PBT: Markdown never nests deeper than the count says", () => {
	fc.assert(
		fc.property(texts, (text) => {
			const depth = depthOf(fromMarkdown(text));
			assert.ok(depth === 0 || nestsTooDeep(text, depth - 1));
		}),
		pbtOptions("markdown-depth", { runs: 1_000 }),
	);
});

test("everyday Markdown does not nest too deep", () => {
	const table = `| a | b |\n${"| - ".repeat(200)}|`;
	const dashes = "-".repeat(500);
	const code = `\`\`\`\n${" ".repeat(150)}- item\n\`\`\``;
	const list = "- item\n  - item\n".repeat(5_000);
	for (const text of [table, dashes, code, list, "> ".repeat(100)]) {
		assert.equal(nestsTooDeep(text), false, text.slice(0, 20));
	}
	assert.equal(nestsTooDeep("> ".repeat(101)), true);
});
