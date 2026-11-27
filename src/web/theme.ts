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

const apply = () => {
	document.documentElement.dataset.theme = resolveTheme(
		choice,
		matchMedia(darkQuery).matches,
	);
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
