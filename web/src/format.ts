const clock = new Intl.DateTimeFormat("zh-CN", {
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

const full = new Intl.DateTimeFormat("zh-CN", {
	dateStyle: "full",
	timeStyle: "medium",
	hourCycle: "h23",
});

const monthDay = new Intl.DateTimeFormat("zh-CN", {
	month: "long",
	day: "numeric",
});

const yearMonthDay = new Intl.DateTimeFormat("zh-CN", {
	year: "numeric",
	month: "long",
	day: "numeric",
});

export const clockTime = (iso: string) => clock.format(new Date(iso));

export const fullTimestamp = (iso: string) => full.format(new Date(iso));

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

export const listDate = (iso: string, now: Date) => {
	const date = new Date(iso);
	if (sameDay(date, now)) return clock.format(date);
	return date.getFullYear() === now.getFullYear()
		? monthDay.format(date)
		: yearMonthDay.format(date);
};

export const duration = (ms: number) => {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 1) return "不到 1 秒";
	if (seconds < 60) return `${seconds} 秒`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		return seconds % 60 === 0
			? `${minutes} 分钟`
			: `${minutes} 分 ${seconds % 60} 秒`;
	}
	const hours = Math.floor(minutes / 60);
	return minutes % 60 === 0
		? `${hours} 小时`
		: `${hours} 小时 ${minutes % 60} 分`;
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
