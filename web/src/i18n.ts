import {
	type LanguageChoice,
	type Locale,
	parseLanguageChoice,
	resolveLocale,
} from "@pupa/contract/language.ts";
import { useSyncExternalStore } from "react";

declare global {
	interface Window {
		pupaLanguage?: {
			choice: LanguageChoice;
			languages: readonly string[];
			set(choice: LanguageChoice): void;
			onChange(
				callback: (choice: LanguageChoice, resolved: Locale) => void,
			): () => void;
		};
	}
}

const key = "pupa.language";
let choice: LanguageChoice = "system";
let current: Locale = "zh-CN";
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function locale() {
	return current;
}
let labels: Array<[string, string]> = [];
export function t(zh: string, en: string): string;
export function t(zh: string | number, ...values: string[]) {
	if (typeof zh === "string") return current === "zh-CN" ? zh : values[0];
	const pair = labels[zh];
	if (!pair) throw new Error("Missing interface copy");
	const text = current === "zh-CN" ? pair[0] : pair[1];
	if (!values.length) return text;
	return text.replace(
		/\{(\d+)\}/g,
		(token, slot: string) => values[Number(slot)] ?? token,
	);
}

export async function loadCopy() {
	const link = document.querySelector<HTMLLinkElement>("#interface-copy");
	if (!link) return;
	const response = await fetch(link.href);
	if (!response.ok) throw new Error("Cannot load interface copy");
	const pairs: unknown = await response.json();
	if (
		!Array.isArray(pairs) ||
		pairs.length !== Number(link.dataset.count) ||
		!pairs.every(
			(pair) =>
				Array.isArray(pair) &&
				pair.length === 2 &&
				pair.every((text) => typeof text === "string"),
		)
	) {
		throw new Error("Invalid interface copy");
	}
	labels = pairs;
}

export function useLocale() {
	return useSyncExternalStore(subscribe, locale);
}
export function useLanguageChoice() {
	return useSyncExternalStore(subscribe, () => choice);
}

export function applyLanguage(
	next: LanguageChoice,
	languages: readonly string[],
) {
	choice = next;
	current = resolveLocale(choice, languages);
	for (const listener of listeners) {
		listener();
	}
}

function apply(next: LanguageChoice, resolved?: Locale) {
	applyLanguage(next, resolved ? [resolved] : navigator.languages);
	document.documentElement.lang = current;
	const description = document.querySelector<HTMLMetaElement>(
		'meta[name="description"]',
	);
	if (description) {
		description.content = t(
			"Pupa · 团队与 AI 协作，定稿可溯源",
			"Pupa · Work with AI and trace each contribution to the final delivery.",
		);
	}
}

function storedChoice() {
	try {
		return parseLanguageChoice(localStorage.getItem(key));
	} catch {
		return "system";
	}
}

export function startLanguage() {
	const desktop = window.pupaLanguage;
	if (desktop) {
		apply(desktop.choice, resolveLocale(desktop.choice, desktop.languages));
		desktop.onChange(apply);
	} else {
		apply(storedChoice());
		window.addEventListener("storage", (event) => {
			if (event.key === key || event.key === null) apply(storedChoice());
		});
		window.addEventListener("languagechange", () => apply(choice));
	}
}

export function chooseLanguage(next: LanguageChoice) {
	if (window.pupaLanguage) {
		window.pupaLanguage.set(next);
		return;
	}
	try {
		if (next === "system") {
			localStorage.removeItem(key);
		} else {
			localStorage.setItem(key, next);
		}
	} catch {
		// If storage is disabled, keep the selection for this page.
	}
	apply(next);
}
