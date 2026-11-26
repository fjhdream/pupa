import assert from "node:assert/strict";
import { test } from "node:test";
import {
	agreementPatchesIn,
	applyContext,
	type ContextPatch,
	contextLimits,
	emptyContext,
	openingFocus,
	patchesForList,
	patchesForText,
	readContextReply,
	type SharedContext,
	saveListEdit,
	saveTextEdit,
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

test("a narrative is not a field patch", () => {
	assert.equal(
		readContextReply(
			'```pupa-context\n{"agreement":"overwrite everything"}\n```',
		).patches.length,
		0,
	);
	const read = readContextReply(
		[
			"写好了。",
			"```pupa-context",
			JSON.stringify({
				patches: [{ op: "advance-focus", focus: "写说明" }],
			}),
			"```",
		].join("\n"),
	);
	assert.equal(read.body, "写好了。");
	assert.deepEqual(read.patches, [{ op: "advance-focus", focus: "写说明" }]);
});

test("a context fence inside a larger code sample is not a patch", () => {
	const inside = JSON.stringify({
		patches: [{ op: "advance-focus", focus: "写说明" }],
	});
	const sample = [
		"例如：",
		"````",
		"```pupa-context",
		inside,
		"```",
		"````",
	].join("\n");
	const nested = readContextReply(sample);
	assert.deepEqual(nested.patches, []);
	assert.equal(nested.body, sample);

	const tilde = ["~~~", "```pupa-context", inside, "```", "~~~"].join("\n");
	assert.deepEqual(readContextReply(tilde).patches, []);
	assert.equal(readContextReply(tilde).body, tilde);

	const indented = ["    ```pupa-context", `    ${inside}`, "    ```"].join(
		"\n",
	);
	assert.deepEqual(readContextReply(indented).patches, []);

	const read = readContextReply(
		[
			sample,
			"```pupa-context",
			JSON.stringify({
				patches: [{ op: "advance-focus", focus: "写公告" }],
			}),
			"```",
		].join("\n"),
	);
	assert.deepEqual(read.patches, [{ op: "advance-focus", focus: "写公告" }]);
	assert.equal(read.body, sample);
});

test("a context fence followed by prose stays in the reply", () => {
	const sample = [
		"```pupa-context",
		JSON.stringify({
			patches: [{ op: "advance-focus", focus: "写说明" }],
		}),
		"```",
		"先别用这个。",
	].join("\n");
	const shown = readContextReply(sample);
	assert.deepEqual(shown.patches, []);
	assert.equal(shown.body, sample);

	const read = readContextReply(
		[
			sample,
			"```pupa-context",
			JSON.stringify({
				patches: [{ op: "advance-focus", focus: "写公告" }],
			}),
			"```",
		].join("\n"),
	);
	assert.deepEqual(read.patches, [{ op: "advance-focus", focus: "写公告" }]);
	assert.equal(read.body, sample);
});

test("chat turns a stated next step into a field patch and ignores code", () => {
	assert.deepEqual(agreementPatchesIn("下一步：给内测用户发使用说明"), [
		{ op: "advance-focus", focus: "给内测用户发使用说明" },
	]);
	assert.deepEqual(agreementPatchesIn("@claude 下一步：写使用说明"), [
		{ op: "advance-focus", focus: "写使用说明" },
	]);
	assert.deepEqual(agreementPatchesIn("当前焦点：先写公告的标题"), [
		{ op: "set", field: "focus", value: "先写公告的标题" },
	]);
	assert.deepEqual(agreementPatchesIn("这一步完成了"), [
		{ op: "complete-focus" },
	]);
	assert.deepEqual(agreementPatchesIn("下一步:给内测用户发使用说明"), [
		{ op: "advance-focus", focus: "给内测用户发使用说明" },
	]);
	assert.deepEqual(agreementPatchesIn("输入 `下一步：写说明` 就行"), []);
	assert.deepEqual(agreementPatchesIn("``下一步：部署``"), []);
	assert.deepEqual(agreementPatchesIn("`` `下一步：部署` ``"), []);
	assert.deepEqual(agreementPatchesIn("``下一步：部署``\n下一步：写说明"), [
		{ op: "advance-focus", focus: "写说明" },
	]);
	assert.deepEqual(agreementPatchesIn("```\n下一步：写说明\n```"), []);
	for (const body of [
		"~~~\n下一步：部署\n~~~",
		"~~~~\n下一步：部署\n~~~~",
		"~~~js\n下一步：部署\n~~~",
		"   ~~~\n下一步：部署\n   ~~~",
		"~~~\n下一步：部署\n```",
		"    下一步：部署",
		"说明\n\n    下一步：部署",
		"\t下一步：部署",
		"说明\n\n    下一步：部署\n\n    还在代码里",
	]) {
		assert.deepEqual(agreementPatchesIn(body), [], body);
	}
	assert.deepEqual(
		agreementPatchesIn("~~~\n下一步：部署\n~~~\n下一步：写说明"),
		[{ op: "advance-focus", focus: "写说明" }],
	);
	assert.deepEqual(agreementPatchesIn("说明\n    下一步：部署"), [
		{ op: "advance-focus", focus: "部署" },
	]);
	assert.deepEqual(agreementPatchesIn("先看一下构建"), []);
	assert.deepEqual(agreementPatchesIn("接下来我们先看构建"), []);
	assert.deepEqual(agreementPatchesIn("@claude 接下来帮我看看"), []);
	assert.deepEqual(agreementPatchesIn("下一步先看构建"), []);
	assert.deepEqual(agreementPatchesIn("接下来是写使用说明"), []);
	assert.deepEqual(agreementPatchesIn("> 下一步：部署正式环境"), []);
	assert.deepEqual(agreementPatchesIn("他写过：\n> 下一步：部署正式环境"), []);
	assert.deepEqual(agreementPatchesIn("> Alice wrote:\n下一步：部署"), []);
	assert.deepEqual(
		agreementPatchesIn("> foo\n>\n> bar\n下一步：部署正式环境"),
		[],
	);
	assert.deepEqual(agreementPatchesIn("> Alice wrote:\n\n下一步：部署"), [
		{ op: "advance-focus", focus: "部署" },
	]);
	assert.deepEqual(
		agreementPatchesIn("> Alice wrote:\n下一步：部署\n\n下一步：写说明"),
		[{ op: "advance-focus", focus: "写说明" }],
	);
	assert.deepEqual(
		agreementPatchesIn("下一步：写说明\n> 下一步：部署正式环境"),
		[{ op: "advance-focus", focus: "写说明" }],
	);
});

test("editing one field builds a patch for that field only", () => {
	assert.deepEqual(patchesForText("focus", "旧的", "新的"), [
		{ op: "set", field: "focus", value: "新的" },
	]);
	assert.deepEqual(patchesForText("focus", "一样", "一样"), []);
	assert.deepEqual(
		patchesForList(
			"constraints",
			["不能动正式环境", "文案必须是中文"],
			["不能动正式环境", "文案要短"],
		),
		[{ op: "replace", field: "constraints", index: 1, value: "文案要短" }],
	);
	assert.deepEqual(
		patchesForList(
			"decisions",
			["只开放给内部 20 人"],
			["只开放给内部 20 人", "入口放在设置页"],
		),
		[{ op: "append", field: "decisions", value: "入口放在设置页" }],
	);
	assert.deepEqual(
		patchesForList("openQuestions", ["要不要发说明", "谁来写"], ["谁来写"]),
		[{ op: "set-list", field: "openQuestions", value: ["谁来写"] }],
	);
});

test("a long list edit is one set-list patch, not more than the request allows", () => {
	const added = Array.from(
		{ length: contextLimits.patches + 1 },
		(_, index) => `条目 ${index}`,
	);
	assert.deepEqual(patchesForList("constraints", [], added), [
		{ op: "set-list", field: "constraints", value: added },
	]);

	const before = Array.from(
		{ length: contextLimits.patches + 1 },
		(_, index) => `旧 ${index}`,
	);
	const after = before.map((_, index) => `新 ${index}`);
	assert.deepEqual(patchesForList("constraints", before, after), [
		{ op: "set-list", field: "constraints", value: after },
	]);

	const two = [...before];
	two[0] = "甲";
	two[1] = "乙";
	const replaced = patchesForList("constraints", before, two);
	assert.equal(replaced.length, 2);
	assert.equal(replaced[0]?.op, "replace");
	assert.equal(replaced[1]?.op, "replace");
});

test("a list edit keeps the snapshot it started from and refuses a list that moved", () => {
	const kept = saveListEdit(
		"constraints",
		["不能动正式环境", "文案必须是中文"],
		["不能动正式环境", "文案要短"],
		["不能动正式环境", "文案必须是中文"],
	);
	assert.deepEqual(kept, {
		ok: true,
		patches: [
			{ op: "replace", field: "constraints", index: 1, value: "文案要短" },
		],
	});

	const moved = saveListEdit(
		"constraints",
		["不能动正式环境", "文案必须是中文"],
		["不能动正式环境", "文案要短"],
		["不能动正式环境", "文案必须是中文", "不对外公开进度"],
	);
	assert.deepEqual(moved, { ok: false });
	assert.equal(
		saveTextEdit("focus", "先写公告", "先写标题", "别人刚写的").ok,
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
