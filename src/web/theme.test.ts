import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	parseThemeChoice,
	resolveTheme,
	themeStorageKey,
} from "./theme-choice.ts";

test("the theme follows the system until someone picks one", () => {
	assert.equal(parseThemeChoice(null), "system");
	assert.equal(parseThemeChoice("sepia"), "system");
	assert.equal(resolveTheme("system", true), "dark");
	assert.equal(resolveTheme("system", false), "light");
});

test("a picked theme holds whatever the system does", () => {
	for (const systemDark of [true, false]) {
		assert.equal(resolveTheme(parseThemeChoice("light"), systemDark), "light");
		assert.equal(resolveTheme(parseThemeChoice("dark"), systemDark), "dark");
	}
});

test("the page sets the theme from the same stored choice before it paints", () => {
	const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
	assert.ok(page.includes(`"${themeStorageKey}"`));
	assert.ok(page.indexOf(themeStorageKey) < page.indexOf("<body>"));
});
