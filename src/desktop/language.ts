import type { Locale } from "../../packages/contract/src/language.ts";

let locale: Locale = "zh-CN";

export function desktopLocale() {
	return locale;
}

export function setDesktopLocale(next: Locale) {
	locale = next;
}

export function t(zh: string, en: string) {
	return locale === "en" ? en : zh;
}
