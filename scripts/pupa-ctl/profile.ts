import { z } from "zod";

export const CpuProfile = z.object({
	nodes: z.array(
		z.object({
			id: z.number(),
			callFrame: z.object({
				functionName: z.string(),
				url: z.string(),
				lineNumber: z.number(),
			}),
		}),
	),
	samples: z.array(z.number()).default([]),
	timeDeltas: z.array(z.number()).default([]),
});
export type CpuProfile = z.infer<typeof CpuProfile>;

export type SelfTime = {
	name: string;
	where: string;
	ms: number;
	share: number;
};
export type ProfileSummary = {
	sampledMs: number;
	idleMs: number;
	rows: SelfTime[];
};

const skipped = new Set(["(idle)", "(root)"]);

const whereOf = (url: string, line: number) => {
	if (url === "") return "";
	const segments = url
		.replace(/[?#].*$/, "")
		.split("/")
		.filter((part) => part !== "");
	return `${segments.slice(-2).join("/")}:${line + 1}`;
};

export const summarizeProfile = (
	profile: CpuProfile,
	top: number,
): ProfileSummary => {
	const microsByNode = new Map<number, number>();
	profile.samples.forEach((nodeId, index) => {
		microsByNode.set(
			nodeId,
			(microsByNode.get(nodeId) ?? 0) + (profile.timeDeltas[index] ?? 0),
		);
	});
	const byFunction = new Map<string, SelfTime>();
	let sampled = 0;
	let idle = 0;
	for (const node of profile.nodes) {
		const micros = microsByNode.get(node.id) ?? 0;
		const { functionName, url, lineNumber } = node.callFrame;
		sampled += micros;
		if (functionName === "(idle)") idle += micros;
		if (skipped.has(functionName) || micros === 0) continue;
		const name = functionName === "" ? "(anonymous)" : functionName;
		const where = whereOf(url, lineNumber);
		const key = `${name} ${url}:${lineNumber}`;
		const row = byFunction.get(key) ?? { name, where, ms: 0, share: 0 };
		byFunction.set(key, { ...row, ms: row.ms + micros / 1000 });
	}
	const busy = Math.max(sampled - idle, 1) / 1000;
	return {
		sampledMs: sampled / 1000,
		idleMs: idle / 1000,
		rows: [...byFunction.values()]
			.sort((a, b) => b.ms - a.ms)
			.slice(0, top)
			.map((row) => ({ ...row, share: row.ms / busy })),
	};
};

export const formatProfile = (summary: ProfileSummary): string[] => [
	`sampled ${summary.sampledMs.toFixed(0)} ms, idle ${summary.idleMs.toFixed(0)} ms, busy ${(summary.sampledMs - summary.idleMs).toFixed(0)} ms`,
	...summary.rows.map(
		(row) =>
			`  ${row.ms.toFixed(1).padStart(8)} ms ${(row.share * 100).toFixed(1).padStart(5)}%  ${row.name}${row.where === "" ? "" : `  ${row.where}`}`,
	),
];
