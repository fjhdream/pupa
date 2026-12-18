import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { type ESTree, parseSync, Visitor } from "vite";

function exempt(node: ESTree.JSXElement) {
	return node.openingElement.attributes.some(
		(attr) =>
			attr.type === "JSXAttribute" &&
			attr.name.type === "JSXIdentifier" &&
			attr.value?.type === "Literal" &&
			((attr.name.name === "role" && attr.value.value === "alert") ||
				(attr.name.name === "data-copy" &&
					/^(permission|recovery|story)$/.test(String(attr.value.value))) ||
				(attr.name.name === "className" &&
					/\b(sr-only|consent-check|new-machine-warning|invite-note|settings-risk)\b/.test(
						String(attr.value.value),
					))),
	);
}

function joined(children: ESTree.JSXChild[], language: 0 | 1) {
	let parts = [""];
	for (const child of children) {
		const next = copies(child, language);
		parts = parts.flatMap((start) => next.map((end) => start + end));
	}
	return parts;
}

function copies(node: ESTree.Node | null, language: 0 | 1): string[] {
	switch (node?.type) {
		case "CallExpression":
			return node.callee.type === "Identifier" && node.callee.name === "t"
				? copies(node.arguments[language] ?? null, language)
				: [""];
		case "Literal":
		case "JSXText":
			return [typeof node.value === "string" ? node.value : ""];
		case "JSXExpressionContainer":
			return copies(node.expression, language);
		case "TemplateLiteral":
			return [node.quasis.map((part) => part.value.cooked).join("")];
		case "LogicalExpression":
			return copies(node.right, language);
		case "ConditionalExpression":
			return [
				...new Set([
					...copies(node.consequent, language),
					...copies(node.alternate, language),
				]),
			];
		case "JSXFragment":
			return joined(node.children, language);
		case "JSXElement": {
			const tag = node.openingElement.name;
			return tag.type === "JSXIdentifier" &&
				/^(strong|em|b|i|a|bdi|span)$/.test(tag.name) &&
				!exempt(node) &&
				!node.openingElement.attributes.some(
					(attr) =>
						attr.type === "JSXAttribute" &&
						attr.name.name === "className" &&
						attr.value?.type === "Literal" &&
						/^(field-label|field-hint)$/.test(String(attr.value.value)),
				)
				? joined(node.children, language)
				: [""];
		}
		default:
			return [""];
	}
}

function violations(file: string, source: string) {
	const { program, errors } = parseSync(file, source);
	assert.deepEqual(errors, [], file);
	const problems: string[] = [];
	function check(node: ESTree.Node, variants: string[], limit = 32) {
		const text = variants
			.map((variant) => variant.trim())
			.find(
				(part) =>
					[...part.replace(/\s/g, "")].length > limit ||
					/[。！？!?]\s*\S|(?<!e\.g)\.\s+[A-Z]/.test(part),
			);
		if (!text) return;
		const line = source.slice(0, node.start).split("\n").length;
		problems.push(`${file}:${line} 常驻提示限一句、${limit} 字以内。\n${text}`);
	}
	let exemptUntil = 0;
	function checkElement(node: ESTree.JSXElement) {
		const { name } = node.openingElement;
		if (node.start < exemptUntil) return;
		if (exempt(node)) {
			exemptUntil = node.end;
			return;
		}
		if (
			name.type !== "JSXIdentifier" ||
			!/^[a-z]/.test(name.name) ||
			/^(code|pre|kbd|script|style)$/.test(name.name)
		) {
			return;
		}
		check(node, [...joined(node.children, 0), ...joined(node.children, 1)]);
	}
	function checkAttribute(node: ESTree.JSXAttribute) {
		if (node.name.type !== "JSXIdentifier") return;
		if (node.start < exemptUntil && node.name.name !== "placeholder") return;
		const key = node.name.name;
		if (/^(placeholder|hint|detail|label|title)$/.test(key)) {
			check(
				node,
				[...copies(node.value, 0), ...copies(node.value, 1)],
				key === "placeholder" ? 16 : 32,
			);
		}
	}
	new Visitor({ JSXElement: checkElement, JSXAttribute: checkAttribute }).visit(
		program,
	);
	return problems;
}

test("print copy checks JSX and placeholders without counting user content or recovery instructions", () => {
	function check(source: string) {
		return violations("Sample.tsx", source);
	}
	assert.equal(
		check("<p>先点击<strong>添加</strong>。<br/>然后填写名称。</p>").length,
		1,
	);
	assert.equal(
		check('<input placeholder={"这是一段不该放进输入框里的冗长说明"} />')
			.length,
		1,
	);
	assert.deepEqual(check('<p role="alert">连接失败。请重试。</p>'), []);
	assert.deepEqual(
		check('<div role="alert"><p>失败。需要重试。</p></div>'),
		[],
	);
	assert.deepEqual(
		check('<p>快捷键<span className="sr-only">说明。下一句。</span></p>'),
		[],
	);
	assert.deepEqual(check("<p>{delivery.brief}</p>"), []);
	assert.equal(
		check(
			'<input placeholder={t("名字", "This placeholder is far too long")} />',
		).length,
		1,
	);
	assert.equal(check('<p>{t("欢迎。", "Welcome. Click here.")}</p>').length, 1);
	assert.deepEqual(
		check('<p>{t("完整的一句话。", "Welcome")}{t("", " back.")}</p>'),
		[],
	);
	assert.equal(check("<aside>按此开始。再点这里。</aside>").length, 1);
	assert.equal(check('<Field hint="请点这里。请填写名称。" />').length, 1);
	assert.deepEqual(check(`<p>${"字".repeat(32)}</p>`), []);
	assert.equal(check(`<p>${"字".repeat(33)}</p>`).length, 1);
	assert.deepEqual(check(`<input placeholder="${"字".repeat(16)}" />`), []);
	assert.equal(check(`<input placeholder="${"字".repeat(17)}" />`).length, 1);
	assert.deepEqual(check('<p>{ready ? "完成。" : "待处理。"}</p>'), []);
	assert.equal(
		check('<p>{ready ? "完成。" : "等待。还有一步。"}</p>').length,
		1,
	);
});

test("every web component keeps permanent copy to one short sentence", () => {
	const src = new URL("./", import.meta.url);
	const files = globSync("**/*.{jsx,tsx}", { cwd: src });
	assert.ok(files.length > 0);
	const problems = files.flatMap((file) =>
		violations(file, readFileSync(new URL(file, src), "utf8")),
	);
	assert.equal(problems.length, 0, problems.join("\n"));
});
