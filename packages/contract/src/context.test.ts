import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyContext,
	type ContextPatch,
	contextLimits,
	emptyContext,
	openingFocus,
	type SharedContext,
} from "./context.ts";

const focus = "周五中午前，发布付费功能的内测版";

const agreed = (patch: ContextPatch[]): SharedContext => {
	const applied = applyContext(emptyContext, patch);
	if (!applied.ok) throw new Error(applied.reason);
	return applied.context;
};

test("typed fields are the agreement, and a summary does not change them", () => {
	const context = agreed([
		{ op: "set", field: "goal", value: focus },
		{ op: "set", field: "focus", value: focus },
		{ op: "set-list", field: "constraints", value: ["不能动正式环境"] },
		{ op: "set", field: "summary", value: "Ship the paid beta whenever." },
	]);

	const summarized = applyContext(context, [
		{ op: "set", field: "summary", value: "A different story." },
	]);
	assert.equal(summarized.ok, true);
	if (!summarized.ok) return;
	assert.equal(summarized.context.summary, "A different story.");
	assert.equal(summarized.context.goal, focus);
	assert.equal(summarized.context.focus, focus);
	assert.deepEqual(summarized.context.constraints, ["不能动正式环境"]);
});

test("advancing the focus keeps the previous one, and a rewrite does not", () => {
	const context = agreed([{ op: "set", field: "focus", value: "先写公告" }]);

	const advanced = applyContext(context, [
		{ op: "advance-focus", focus: "给内测用户发使用说明" },
	]);
	assert.equal(advanced.ok, true);
	if (!advanced.ok) return;
	assert.equal(advanced.context.focus, "给内测用户发使用说明");
	assert.deepEqual(advanced.context.decisions, ["先写公告"]);

	const rewritten = applyContext(context, [
		{ op: "set", field: "focus", value: "先写公告的标题" },
	]);
	assert.equal(rewritten.ok, true);
	if (!rewritten.ok) return;
	assert.equal(rewritten.context.focus, "先写公告的标题");
	assert.deepEqual(rewritten.context.decisions, []);
});

test("completing the focus records it once and clears it", () => {
	const context = agreed([
		{ op: "set", field: "focus", value: "先写公告" },
		{ op: "append", field: "decisions", value: "入口放在设置页" },
	]);
	const completed = applyContext(context, [{ op: "complete-focus" }]);
	assert.equal(completed.ok, true);
	if (!completed.ok) return;
	assert.equal(completed.context.focus, "");
	assert.deepEqual(completed.context.decisions, ["入口放在设置页", "先写公告"]);

	const again = applyContext(completed.context, [{ op: "complete-focus" }]);
	assert.equal(again.ok, true);
	if (!again.ok) return;
	assert.equal(again.context, completed.context);
});

test("a full decision list refuses to drop the current focus", () => {
	const context = agreed([
		{ op: "set", field: "focus", value: "先写公告" },
		{
			op: "set-list",
			field: "decisions",
			value: Array.from(
				{ length: contextLimits.items },
				(_, index) => `定了 ${index}`,
			),
		},
	]);
	const advanced = applyContext(context, [
		{ op: "advance-focus", focus: "下一步" },
	]);
	assert.deepEqual(advanced, {
		ok: false,
		reason: "decisions are full, so the current focus cannot be kept",
	});
});

test("a list patch stays inside its field", () => {
	const context = agreed([
		{ op: "set", field: "goal", value: focus },
		{ op: "append", field: "constraints", value: "不能动正式环境" },
		{ op: "append", field: "openQuestions", value: "要不要发说明" },
	]);
	const replaced = applyContext(context, [
		{ op: "replace", field: "constraints", index: 0, value: "文案必须是中文" },
	]);
	assert.equal(replaced.ok, true);
	if (!replaced.ok) return;
	assert.deepEqual(replaced.context.constraints, ["文案必须是中文"]);
	assert.equal(replaced.context.goal, focus);
	assert.deepEqual(replaced.context.openQuestions, ["要不要发说明"]);
	assert.equal(
		applyContext(context, [{ op: "remove", field: "constraints", index: 3 }])
			.ok,
		false,
	);
});

test("the opening step summarizes the title, the brief, and the directory", () => {
	const title = "给 pupa 增加日间夜间模式随 system 的切换";
	const directory = "/Users/carota/Documents/GitHub/pupa";

	assert.equal(openingFocus({ title, brief: "", workspaceDir: null }), title);
	assert.equal(
		openingFocus({ title, brief: `  ${title}  `, workspaceDir: null }),
		title,
	);
	assert.equal(
		openingFocus({
			title,
			brief: "默认随 system 切换，设置里可以改回手动。",
			workspaceDir: null,
		}),
		`${title}。默认随 system 切换，设置里可以改回手动。`,
	);
	assert.equal(
		openingFocus({
			title: "暗色模式",
			brief: "暗色模式，并且记住手动选择",
			workspaceDir: null,
		}),
		"暗色模式，并且记住手动选择",
	);
	assert.equal(
		openingFocus({
			title: "App",
			brief: "Apply database migrations",
			workspaceDir: null,
		}),
		"App。Apply database migrations",
	);
	assert.equal(
		openingFocus({
			title: "  给官网加上暗色模式 \n",
			brief: "跟随\n系统  ",
			workspaceDir: directory,
		}),
		"在 pupa：给官网加上暗色模式。跟随 系统",
	);
	assert.equal(
		openingFocus({ title, brief: "", workspaceDir: directory }),
		`在 pupa：${title}`,
	);
	assert.equal(
		openingFocus({ title, brief: "", workspaceDir: directory }).includes(
			"/Users/carota",
		),
		false,
	);
});

test("the opening step fits in the focus field", () => {
	const title = "标题";
	const brief = "说".repeat(600);
	const clipped = openingFocus({ title, brief, workspaceDir: null });
	assert.equal(clipped.length, contextLimits.text);
	assert.equal(clipped.startsWith(`${title}。`), true);
	assert.equal(clipped.endsWith("…"), true);
	const applied = applyContext(emptyContext, [
		{ op: "set", field: "focus", value: clipped },
	]);
	assert.equal(applied.ok, true);
	if (!applied.ok) return;
	assert.equal(applied.context.focus, clipped);
	assert.deepEqual(applied.context.decisions, []);

	const place = `/hidden/${"x".repeat(590)}`;
	const located = openingFocus({
		title,
		brief: "说明",
		workspaceDir: place,
	});
	assert.equal(located.length, contextLimits.text);
	assert.equal(located.startsWith("…"), true);
	assert.equal(located.endsWith("x"), true);
	assert.equal(located.includes("hidden"), false);
	assert.equal(located.includes("说明"), false);
	const locatedApplied = applyContext(emptyContext, [
		{ op: "set", field: "focus", value: located },
	]);
	assert.equal(locatedApplied.ok, true);

	const emoji = "😀";
	const marked = `${"说".repeat(498)}${emoji}${"说".repeat(10)}`;
	const clippedMark = openingFocus({
		title: marked,
		brief: "",
		workspaceDir: null,
	});
	assert.equal(clippedMark.isWellFormed(), true);
	assert.equal(clippedMark.endsWith("…"), true);
	assert.equal(clippedMark.includes(emoji), false);

	const tail = `/${emoji}${"y".repeat(498)}`;
	const clippedTail = openingFocus({
		title: "标题",
		brief: "说明",
		workspaceDir: tail,
	});
	assert.equal(clippedTail.isWellFormed(), true);
	assert.equal(clippedTail.includes(emoji), false);
	assert.equal(clippedTail.endsWith("y"), true);
});
