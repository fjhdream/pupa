export const themeChoices = ["system", "light", "dark"] as const;
export type ThemeChoice = (typeof themeChoices)[number];
export type Theme = "light" | "dark";

// A cookie, not localStorage: the desktop app serves the page on a new port
// at every start, and storage is kept per port while cookies are not.
// index.html reads the same cookie before the page paints; keep them in step.
export const themeCookieName = "pupa.theme";
const keepFor = 400 * 24 * 60 * 60;

export const parseThemeChoice = (raw: string | null | undefined): ThemeChoice =>
	themeChoices.find((choice) => choice === raw) ?? "system";

export const themeChoiceInCookies = (cookies: string): ThemeChoice =>
	parseThemeChoice(
		cookies
			.split("; ")
			.find((cookie) => cookie.startsWith(`${themeCookieName}=`))
			?.slice(themeCookieName.length + 1),
	);

export const themeCookie = (choice: ThemeChoice) =>
	`${themeCookieName}=${choice === "system" ? "" : choice}; Path=/; Max-Age=${choice === "system" ? 0 : keepFor}; SameSite=Lax`;

export const resolveTheme = (
	choice: ThemeChoice,
	systemDark: boolean,
): Theme => (choice === "system" ? (systemDark ? "dark" : "light") : choice);
