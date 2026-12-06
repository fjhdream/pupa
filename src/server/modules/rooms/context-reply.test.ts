import assert from "node:assert/strict";
import { test } from "node:test";
import { agreementPatchesIn, readContextReply } from "./context-reply.ts";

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
