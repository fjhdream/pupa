import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLanguageChoice, resolveLocale } from "./language.ts";

test("an explicit language wins, invalid preferences follow the system", () => {
	assert.equal(resolveLocale(parseLanguageChoice("en"), ["zh-CN"]), "en");
	assert.equal(resolveLocale(parseLanguageChoice("zh-CN"), ["en"]), "zh-CN");
	for (const value of [null, "system", "xx", ["en"], "zh"]) {
		assert.equal(parseLanguageChoice(value), "system");
	}
});

test("use the first supported language in preference order and fall back to English", () => {
	assert.equal(resolveLocale("system", ["fr", "zh-Hans-SG", "en"]), "zh-CN");
	assert.equal(resolveLocale("system", ["en-GB", "zh-TW"]), "en");
	assert.equal(resolveLocale("system", ["ZH-hk"]), "zh-CN");
	assert.equal(resolveLocale("system", ["zho"]), "en");
	assert.equal(resolveLocale("system", []), "en");
});
