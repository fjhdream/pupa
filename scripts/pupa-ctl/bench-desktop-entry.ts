import { readyReport } from "../../packages/contract/src/programs.ts";
import { runDesktop } from "../../src/desktop/app.ts";
import { benchRunners } from "./bench-runner.ts";

const parseNonNegativeInt = (
	raw: string | undefined,
	fallback: number,
): number => {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	return Number.isInteger(value) && value >= 0 ? value : fallback;
};

const runnerDefaults = {
	steps: parseNonNegativeInt(process.env.PUPA_BENCH_STEPS, 180),
	intervalMs: parseNonNegativeInt(process.env.PUPA_BENCH_INTERVAL_MS, 4),
};

void runDesktop({
	runners: () => benchRunners(runnerDefaults),
	probe: async () => readyReport(),
	show: process.env.PUPA_BENCH_SHOW === "1",
	update: false,
});
