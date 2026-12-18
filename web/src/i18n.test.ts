import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { type ESTree, parseSync, Visitor } from "vite";
import { errorText } from "./error-text.ts";
import { clockTime, duration, fullTimestamp, proofDate } from "./format.ts";
import { applyLanguage } from "./i18n.ts";
import { formatReviewLabel } from "./review.ts";

test("a previously loaded edition and an existing error follow the viewer’s language", (t) => {
	t.after(() => applyLanguage("zh-CN", []));
	const timestamp = new Date(2026, 10, 24, 21, 40, 0).toISOString();
	const error = {
		kind: "api",
		code: "stale_edition",
		message: "original",
	} as const;
	const chinese = errorText(error);
	applyLanguage("system", ["en-GB"]);
	assert.match(fullTimestamp(timestamp), /Tuesday, November 24, 2026/);
	assert.match(proofDate(timestamp), /Nov 24, 2026/);
	assert.match(clockTime(timestamp), /09:40\sPM/);
	assert.equal(duration(61000), "1 min 1 sec");
	assert.equal(formatReviewLabel("final", 1), "Signed off · Edition 1");
	assert.match(errorText(error), /Review the latest edition/);
	applyLanguage("zh-CN", ["en"]);
	assert.equal(clockTime(timestamp), "21:40");
	assert.equal(formatReviewLabel("final", 1), "已定稿 · 第 1 版");
	assert.equal(errorText(error), chinese);
	assert.equal(error.message, "original");
});

test("Web UI copy with Chinese text has an English rendering", () => {
	const root = new URL("./", import.meta.url);
	const missing: string[] = [];
	for (const file of globSync("**/*.{ts,tsx}", { cwd: root })) {
		if (file.endsWith(".test.ts")) continue;
		const source = readFileSync(new URL(file, root), "utf8");
		const { program, errors } = parseSync(file, source);
		assert.deepEqual(errors, [], file);
		let pairedUntil = 0;
		function inspect(node: ESTree.Node, text: unknown) {
			if (
				node.start < pairedUntil ||
				typeof text !== "string" ||
				!/[\p{Script=Han}]/u.test(text)
			) {
				return;
			}
			if (file === "LanguagePicker.tsx" && text.trim() === "简体中文") return;
			if (file === "labels.ts" && text === "重新连接") return;
			missing.push(
				`${file}:${source.slice(0, node.start).split("\n").length} ${text.trim()}`,
			);
		}

		function visitCallExpression(node: ESTree.CallExpression) {
			if (node.callee.type === "Identifier" && node.callee.name === "t") {
				pairedUntil = Math.max(pairedUntil, node.end);
			}
		}
		function visitConditionalExpression(node: ESTree.ConditionalExpression) {
			if (
				source.slice(node.test.start, node.test.end) === 'locale() === "zh-CN"'
			) {
				pairedUntil = Math.max(pairedUntil, node.consequent.end);
			}
		}
		function visitText(node: ESTree.Node) {
			if ("value" in node) inspect(node, node.value);
		}
		function visitTemplateElement(node: ESTree.TemplateElement) {
			inspect(node, node.value.cooked);
		}
		new Visitor({
			CallExpression: visitCallExpression,
			ConditionalExpression: visitConditionalExpression,
			JSXText: visitText,
			Literal: visitText,
			TemplateElement: visitTemplateElement,
		}).visit(program);
	}
	assert.deepEqual(missing, []);
});
