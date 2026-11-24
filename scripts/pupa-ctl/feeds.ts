export type Feed<T> = {
	push(item: T): void;
	all(): readonly T[];
	count(): number;
	since(count: number): readonly T[];
	clear(): void;
	follow(listener: (item: T) => void): () => void;
};

export const createFeed = <T>(limit = 5000): Feed<T> => {
	let items: T[] = [];
	let dropped = 0;
	const listeners = new Set<(item: T) => void>();
	return {
		push: (item) => {
			items.push(item);
			if (items.length > limit) {
				items = items.slice(-limit);
				dropped += 1;
			}
			for (const listener of listeners) listener(item);
		},
		all: () => items,
		count: () => dropped + items.length,
		since: (count) => items.slice(Math.max(0, count - dropped)),
		clear: () => {
			dropped += items.length;
			items = [];
		},
		follow: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
};

export type ConsoleEntry = {
	at: string;
	type: string;
	text: string;
	where: string;
};

export type NetworkEntry = {
	at: string;
	method: string;
	url: string;
	path: string;
	kind: string;
	state: "pending" | "open" | "done" | "failed";
	status: number | null;
	ms: number | null;
	bytes: number | null;
	failure: string | null;
};

export type ServerLine = {
	at: string;
	source: "server" | "vite";
	line: string;
};

const clock = (at: string) => at.slice(11, 23);

export const isProblem = (entry: ConsoleEntry) =>
	entry.type === "error" || entry.type === "pageerror";

export const formatConsole = (entry: ConsoleEntry) =>
	`${clock(entry.at)} ${entry.type.padEnd(9)} ${entry.text}${entry.where === "" ? "" : `  (${entry.where})`}`;

export const isFailure = (entry: NetworkEntry) =>
	entry.state === "failed" || (entry.status !== null && entry.status >= 400);

const outcome = (entry: NetworkEntry) => {
	switch (entry.state) {
		case "pending":
			return "…";
		case "open":
			return `${entry.status ?? "?"}~`;
		case "done":
			return String(entry.status ?? "?");
		case "failed":
			return "FAIL";
		default: {
			const _exhaustive: never = entry.state;
			return _exhaustive;
		}
	}
};

export const formatNetwork = (entry: NetworkEntry) =>
	[
		clock(entry.at),
		outcome(entry).padEnd(4),
		entry.method.padEnd(4),
		(entry.ms === null ? "" : `${Math.round(entry.ms)}ms`).padStart(7),
		(entry.bytes === null ? "" : `${entry.bytes}B`).padStart(8),
		entry.path,
		entry.failure === null ? "" : ` ${entry.failure}`,
	].join(" ");

const readable = (line: string) => {
	if (!line.startsWith("{")) return line;
	try {
		const parsed: unknown = JSON.parse(line);
		if (typeof parsed !== "object" || parsed === null) return line;
		const fields = new Map<string, unknown>(Object.entries(parsed));
		const event = fields.get("event");
		const level = fields.get("level");
		if (typeof event !== "string") return line;
		for (const name of ["at", "level", "event"]) fields.delete(name);
		return [
			typeof level === "string" ? level : "",
			event,
			...[...fields].map(
				([name, value]) =>
					`${name}=${typeof value === "string" ? value : JSON.stringify(value)}`,
			),
		]
			.filter((part) => part !== "")
			.join(" ");
	} catch {
		return line;
	}
};

export const formatServer = (entry: ServerLine) =>
	`${clock(entry.at)} ${entry.source.padEnd(6)} ${readable(entry.line)}`;

export const routeOf = (path: string) =>
	path
		.replace(/\?.*$/, "")
		.replace(/\bdlv_[0-9a-z]{16}\b/g, ":delivery")
		.replace(/\brun_[0-9a-z]{16}\b/g, ":run");

const dataKinds = new Set(["fetch", "xhr", "eventsource", "document"]);

const routeLabel = (entry: NetworkEntry) =>
	dataKinds.has(entry.kind)
		? `${entry.method} ${routeOf(entry.path)}`
		: `${entry.method} (${entry.kind} files)`;

const countBy = <T>(items: readonly T[], key: (item: T) => string) => {
	const counts = new Map<string, number>();
	for (const item of items) {
		counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
	}
	return [...counts].sort(([, a], [, b]) => b - a);
};

const statusClass = (entry: NetworkEntry) => {
	if (entry.state === "failed") return "failed";
	if (entry.state === "pending") return "pending";
	if (entry.state === "open") return "open stream";
	return entry.status === null
		? "unknown"
		: `${Math.floor(entry.status / 100)}xx`;
};

export const summarizeNetwork = (
	entries: readonly NetworkEntry[],
): string[] => {
	if (entries.length === 0) return ["no requests recorded"];
	const bytes = entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
	const failures = entries.filter(isFailure);
	const slowest = entries
		.filter((entry) => entry.ms !== null)
		.sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))
		.slice(0, 5);
	return [
		`${entries.length} requests, ${bytes} bytes received`,
		"",
		"by outcome",
		...countBy(entries, statusClass).map(
			([name, count]) => `  ${String(count).padStart(5)}  ${name}`,
		),
		"",
		"by route",
		...countBy(entries, routeLabel)
			.slice(0, 10)
			.map(([name, count]) => `  ${String(count).padStart(5)}  ${name}`),
		"",
		"slowest",
		...slowest.map((entry) => `  ${formatNetwork(entry)}`),
		"",
		failures.length === 0 ? "no failures" : "failures",
		...failures.map((entry) => `  ${formatNetwork(entry)}`),
	];
};
