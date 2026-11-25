import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyContext,
	emptyContext,
	type SharedContext,
} from "../shared/context.ts";
import {
	agreementSections,
	foldedSummary,
	relatedLine,
} from "./context-view.ts";

const example = (): SharedContext => {
	const applied = applyContext(emptyContext, [
		{ op: "set", field: "goal", value: "周五中午前，发布付费功能的内测版" },
		{ op: "set", field: "focus", value: "周五中午前，发布付费功能的内测版" },
		{
			op: "set-list",
			field: "constraints",
			value: ["不能动正式环境", "文案必须是中文", "不对外公开进度"],
		},
		{
			op: "set-list",
			field: "decisions",
			value: ["只开放给内部 20 人", "入口放在设置页"],
		},
		{
			op: "set-list",
			field: "openQuestions",
			value: ["要不要给内测用户发使用说明"],
		},
		{ op: "set", field: "summary", value: "这是一篇不能当约定的摘要。" },
	]);
	if (!applied.ok) throw new Error(applied.reason);
	return applied.context;
};

test("the collapsed card names the focus, one related line, and what stays folded", () => {
	const context = example();
	const related = relatedLine(context);

	assert.deepEqual(related, { field: "constraints", text: "不能动正式环境" });
	assert.equal(
		foldedSummary(context, related),
		"另有 2 条限制、1 个问题未展开",
	);
});

test("the expanded card is prose in a fixed order, and the summary is not a section", () => {
	const sections = agreementSections(example());

	assert.deepEqual(
		sections.map((section) => section.label),
		["我们要做", "不能做", "已经定了", "还没定"],
	);
	assert.equal(sections[0]?.text, "周五中午前，发布付费功能的内测版。");
	const shifted = agreementSections({ ...example(), focus: "先写内测公告" });
	assert.equal(shifted[0]?.text, "周五中午前，发布付费功能的内测版。");
	assert.equal(shifted[0]?.text.includes("先写内测公告"), false);
	assert.equal(
		sections[1]?.text,
		"不能动正式环境。文案必须是中文。不对外公开进度。",
	);
	assert.equal(sections[2]?.text, "只开放给内部 20 人。入口放在设置页。");
	assert.equal(sections[3]?.text, "要不要给内测用户发使用说明。");
	assert.equal(
		sections.some((section) => section.text.includes("不能当约定的摘要")),
		false,
	);
});

test("an empty agreement has no count line", () => {
	assert.equal(relatedLine(emptyContext), null);
	assert.equal(foldedSummary(emptyContext, null), null);
});

test("a related question still leaves every question in the count", () => {
	const context: SharedContext = {
		...emptyContext,
		focus: "谁来写使用说明",
		constraints: ["不能动正式环境"],
		openQuestions: ["谁来写标题"],
	};
	const related = relatedLine(context);

	assert.deepEqual(related, {
		field: "openQuestions",
		text: "谁来写标题",
	});
	assert.equal(
		foldedSummary(context, related),
		"另有 1 条限制、1 个问题未展开",
	);
});

test("the folded count hides a zero", () => {
	const context: SharedContext = {
		...emptyContext,
		focus: "先写公告",
		constraints: ["不能动正式环境"],
	};

	assert.equal(
		foldedSummary(context, { field: "constraints", text: "不能动正式环境" }),
		null,
	);
	assert.equal(
		foldedSummary(
			{ ...context, openQuestions: ["谁来写"] },
			{ field: "constraints", text: "不能动正式环境" },
		),
		"另有 1 个问题未展开",
	);
});
