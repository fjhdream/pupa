import { appendFileSync } from "node:fs";
import type { Summary } from "./histogram.ts";

export type Cell = string | number | undefined;

const show = (value: Cell): string => {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	if (Number.isNaN(value)) return "–";
	if (Number.isInteger(value)) return String(value);
	return Math.abs(value) >= 100
		? value.toFixed(0)
		: Math.abs(value) >= 10
			? value.toFixed(1)
			: value.toFixed(2);
};

export const table = (
	headers: readonly string[],
	rows: readonly (readonly Cell[])[],
) =>
	[
		`| ${headers.join(" | ")} |`,
		`| ${headers.map(() => "---").join(" | ")} |`,
		...rows.map((row) => `| ${row.map(show).join(" | ")} |`),
	].join("\n");

export const percentiles = (summary: Summary) =>
	`${show(summary.p50)} / ${show(summary.p95)} / ${show(summary.p99)} / ${show(summary.max)}`;

// Writes to the report file and to the terminal as it goes, so a long run
// that stops early still leaves what it measured.
export const createReport = (file: string) => {
	const append = (text: string) => {
		appendFileSync(file, text);
		process.stdout.write(text);
	};
	return {
		write: (text: string) => append(`${text}\n\n`),
		// A table whose rows are written as they are measured.
		table: (headers: readonly string[]) => {
			let started = false;
			let ended = false;
			return {
				row: (cells: readonly Cell[]) => {
					if (!started) {
						started = true;
						append(`${table(headers, [])}\n`);
					}
					append(`| ${cells.map(show).join(" | ")} |\n`);
				},
				end: () => {
					if (started && !ended) append("\n");
					ended = true;
				},
			};
		},
	};
};
export type Report = ReturnType<typeof createReport>;
