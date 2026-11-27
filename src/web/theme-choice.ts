export const themeChoices = ["system", "light", "dark"] as const;
export type ThemeChoice = (typeof themeChoices)[number];
export type Theme = "light" | "dark";

// index.html reads the same key before the page paints; keep them in step.
export const themeStorageKey = "pupa.theme";

export const parseThemeChoice = (raw: string | null): ThemeChoice =>
	themeChoices.find((choice) => choice === raw) ?? "system";

export const resolveTheme = (
	choice: ThemeChoice,
	systemDark: boolean,
): Theme => (choice === "system" ? (systemDark ? "dark" : "light") : choice);
