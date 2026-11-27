import assert from "node:assert/strict";
import { test } from "node:test";
import { contextLimits } from "../../packages/contract/src/context.ts";
import {
	patchesForList,
	patchesForText,
	saveListEdit,
	saveTextEdit,
} from "./context-edit.ts";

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
