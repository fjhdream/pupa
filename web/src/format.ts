import type { Locale } from "@pupa/contract/language.ts";
import { locale, t } from "./i18n.ts";

function formatters(language: Locale) {
	const clock = new Intl.DateTimeFormat(language, {
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: language === "zh-CN" ? "h23" : undefined,
	});

	const full = new Intl.DateTimeFormat(language, {
		dateStyle: "full",
		timeStyle: "medium",
		hourCycle: language === "zh-CN" ? "h23" : undefined,
	});

	const monthDay = new Intl.DateTimeFormat(language, {
		month: "long",
		day: "numeric",
	});

	const yearMonthDay = new Intl.DateTimeFormat(language, {
		year: "numeric",
		month: "long",
		day: "numeric",
	});

	const proof = new Intl.DateTimeFormat(language, {
		dateStyle: "medium",
		timeStyle: "short",
		hourCycle: language === "zh-CN" ? "h23" : undefined,
	});
	return { clock, full, monthDay, yearMonthDay, proof };
}

const dates = { "zh-CN": formatters("zh-CN"), en: formatters("en") };

export function proofDate(iso: string) {
	return dates[locale()].proof.format(new Date(iso));
}

export const clockTime = (iso: string) =>
	dates[locale()].clock.format(new Date(iso));

export const fullTimestamp = (iso: string) =>
	dates[locale()].full.format(new Date(iso));

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

export const listDate = (iso: string, now: Date) => {
	const date = new Date(iso);
	if (sameDay(date, now)) return dates[locale()].clock.format(date);
	return date.getFullYear() === now.getFullYear()
		? dates[locale()].monthDay.format(date)
		: dates[locale()].yearMonthDay.format(date);
};

export const duration = (ms: number) => {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 1) return t("不到 1 秒", "Under 1 sec");
	if (seconds < 60) return t(`${seconds} 秒`, `${seconds} sec`);
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		return seconds % 60 === 0
			? t(`${minutes} 分钟`, `${minutes} min`)
			: t(
					`${minutes} 分 ${seconds % 60} 秒`,
					`${minutes} min ${seconds % 60} sec`,
				);
	}
	const hours = Math.floor(minutes / 60);
	return minutes % 60 === 0
		? t(`${hours} 小时`, `${hours} hr`)
		: t(`${hours} 小时 ${minutes % 60} 分`, `${hours} hr ${minutes % 60} min`);
};

export const splitPath = (path: string): { head: string; tail: string } => {
	const cut = path.lastIndexOf("/", path.length - 2);
	return cut <= 0
		? { head: "", tail: path }
		: { head: path.slice(0, cut), tail: path.slice(cut) };
};

export const formatBytes = (bytes: number): string => {
	const safe = Math.max(0, bytes);
	if (safe < 1024) return `${safe} B`;
	const kb = safe / 1024;
	if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
	const mb = kb / 1024;
	return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
};

export const initial = (name: string) =>
	(Array.from(name.trim())[0] ?? "?").toUpperCase();
