export type Locale = "zh-CN" | "en";
export type LanguageChoice = "system" | Locale;

export function parseLanguageChoice(raw: unknown): LanguageChoice {
	return raw === "zh-CN" || raw === "en" ? raw : "system";
}

export function resolveLocale(
	choice: LanguageChoice,
	languages: readonly string[],
): Locale {
	if (choice !== "system") return choice;
	for (const tag of languages) {
		if (/^zh(?:-|$)/i.test(tag)) return "zh-CN";
		if (/^en(?:-|$)/i.test(tag)) return "en";
	}
	return "en";
}
