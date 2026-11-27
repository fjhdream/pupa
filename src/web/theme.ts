import { useSyncExternalStore } from "react";
import {
	parseThemeChoice,
	resolveTheme,
	type ThemeChoice,
	themeChoiceInCookies,
	themeCookie,
	themeCookieName,
} from "./theme-choice.ts";

const darkQuery = "(prefers-color-scheme: dark)";

const storedChoice = (): ThemeChoice => {
	try {
		return themeChoiceInCookies(document.cookie);
	} catch {
		return "system";
	}
};

const store = (next: ThemeChoice) => {
	try {
		// biome-ignore lint/suspicious/noDocumentCookie: index.html must read the cookie before the first paint, which only document.cookie can do synchronously; writing it the same way keeps one format.
		document.cookie = themeCookie(next);
	} catch {
		// Without cookies the choice lasts for this page only.
	}
};

let choice: ThemeChoice = "system";
const listeners = new Set<() => void>();
const otherTabs = new BroadcastChannel(themeCookieName);

const themeColor = () => {
	const existing = document.querySelector<HTMLMetaElement>(
		'meta[name="theme-color"]',
	);
	if (existing !== null) return existing;
	const meta = document.createElement("meta");
	meta.name = "theme-color";
	return document.head.appendChild(meta);
};

// The desktop app paints its window with the theme colour, so it has to
// change in the same step as the theme.
const apply = () => {
	const root = document.documentElement;
	root.dataset.theme = resolveTheme(choice, matchMedia(darkQuery).matches);
	themeColor().content = getComputedStyle(root).getPropertyValue("--bg").trim();
};

const update = (next: ThemeChoice) => {
	choice = next;
	apply();
	for (const listener of listeners) listener();
};

export const startTheme = () => {
	choice = storedChoice();
	// Writing it back restarts the cookie's expiry from this visit.
	store(choice);
	apply();
	matchMedia(darkQuery).addEventListener("change", apply);
	otherTabs.onmessage = (event: MessageEvent<unknown>) =>
		update(parseThemeChoice(String(event.data)));
};

export const chooseTheme = (next: ThemeChoice) => {
	store(next);
	update(next);
	otherTabs.postMessage(next);
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

export const useThemeChoice = () =>
	useSyncExternalStore(subscribe, () => choice);
