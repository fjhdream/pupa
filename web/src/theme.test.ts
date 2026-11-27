import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	parseThemeChoice,
	resolveTheme,
	type ThemeChoice,
	themeChoiceInCookies,
	themeCookie,
	themeCookieName,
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

const pairOf = (cookie: string) => cookie.split("; ")[0] ?? "";

test("a picked theme is kept in a cookie and following the system clears it", () => {
	for (const choice of ["light", "dark"] satisfies ThemeChoice[]) {
		const cookie = themeCookie(choice);
		assert.match(cookie, /; Path=\/;/);
		assert.match(cookie, /; Max-Age=[1-9]\d*;/);
		assert.equal(themeChoiceInCookies(`a=1; ${pairOf(cookie)}; b=2`), choice);
	}
	assert.match(themeCookie("system"), /; Max-Age=0;/);
	assert.equal(themeChoiceInCookies(pairOf(themeCookie("system"))), "system");
	assert.equal(themeChoiceInCookies(""), "system");
	assert.equal(themeChoiceInCookies(`x${themeCookieName}=dark`), "system");
});

test("the page sets the theme from the same cookie before it paints", () => {
	const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
	assert.ok(page.includes(`"${themeCookieName}"`));
	assert.ok(page.indexOf(themeCookieName) < page.indexOf("<body>"));
	assert.ok(!page.includes("localStorage"));
});
