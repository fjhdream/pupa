import { useSyncExternalStore } from "react";
import {
	parseThemeChoice,
	resolveTheme,
	type ThemeChoice,
	themeStorageKey,
} from "./theme-choice.ts";

const darkQuery = "(prefers-color-scheme: dark)";

const storedChoice = (): ThemeChoice => {
	try {
		return parseThemeChoice(localStorage.getItem(themeStorageKey));
	} catch {
		return "system";
	}
};

let choice: ThemeChoice = "system";
const listeners = new Set<() => void>();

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
	apply();
	matchMedia(darkQuery).addEventListener("change", apply);
	addEventListener("storage", (event) => {
		if (event.key === themeStorageKey || event.key === null) {
			update(storedChoice());
		}
	});
};

export const chooseTheme = (next: ThemeChoice) => {
	try {
		if (next === "system") localStorage.removeItem(themeStorageKey);
		else localStorage.setItem(themeStorageKey, next);
	} catch {
		// Without storage the choice lasts for this page only.
	}
	update(next);
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

export const useThemeChoice = () =>
	useSyncExternalStore(subscribe, () => choice);
