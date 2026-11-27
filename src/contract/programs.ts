import type { Member, RunnerKind } from "./events.ts";
import type { MachineProgramsReport, ProgramProbe } from "./machine-api.ts";
import { parseMentions } from "./mentions.ts";
import type { MachinePrograms, ProgramStatus } from "./web-api.ts";

const programTitle = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Cursor",
} as const satisfies Record<RunnerKind, string>;

const offline = (): ProgramStatus => ({ state: "offline" });
const checking = (): ProgramStatus => ({ state: "checking" });

export const offlinePrograms = (): MachinePrograms => ({
	"claude-code": offline(),
	codex: offline(),
	cursor: offline(),
});

export const checkingPrograms = (): MachinePrograms => ({
	"claude-code": checking(),
	codex: checking(),
	cursor: checking(),
});

export const statusFromProbe = (probe: ProgramProbe): ProgramStatus =>
	probe.installed && probe.loggedIn
		? { state: "ready", installed: true, loggedIn: true }
		: {
				state: "not-ready",
				installed: probe.installed,
				loggedIn: probe.loggedIn && probe.installed,
				hint: probe.hint ?? "还不能用。请重新连接这台机器。",
			};

export const programsFromReport = (
	programs: MachineProgramsReport["programs"],
): MachinePrograms => ({
	"claude-code": statusFromProbe(programs["claude-code"]),
	codex: statusFromProbe(programs.codex),
	cursor: statusFromProbe(programs.cursor),
});

const usableProbe = {
	installed: true,
	loggedIn: true,
	hint: null,
} as const satisfies ProgramProbe;

export const readyReport = (): MachineProgramsReport["programs"] => ({
	"claude-code": { ...usableProbe },
	codex: { ...usableProbe },
	cursor: { ...usableProbe },
});

export type MachinePresence = "online" | "offline" | "revoked";

export type Admission =
	| { kind: "ready" }
	| { kind: "revoked"; hint: string }
	| { kind: "offline"; hint: string }
	| { kind: "checking"; hint: string }
	| { kind: "not-ready"; hint: string };

export const admissionOf = (
	machineName: string,
	runner: RunnerKind,
	presence: MachinePresence,
	status: ProgramStatus,
): Admission => {
	const program = programTitle[runner];
	if (presence === "revoked") {
		return {
			kind: "revoked",
			hint: `「${machineName}」已经撤销，这个 Agent 不能再运行了。请添加一个放在别的机器上的 Agent。`,
		};
	}
	if (presence === "offline" || status.state === "offline") {
		return {
			kind: "offline",
			hint: `「${machineName}」还没连上。请先在那台电脑上启动机器程序，连上后再试。`,
		};
	}
	switch (status.state) {
		case "checking":
			return {
				kind: "checking",
				hint: `正在检查「${machineName}」上的 ${program}，请稍等几秒再试。`,
			};
		case "ready":
			return { kind: "ready" };
		case "not-ready":
			return {
				kind: "not-ready",
				hint: `「${machineName}」上的 ${program} 还不能用。${status.hint}`,
			};
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};

export type BlockedAdmission = Exclude<Admission, { kind: "ready" }>;

export const blocksMention = (
	admission: Admission,
): admission is BlockedAdmission => admission.kind !== "ready";

export const mentionBlock = (
	members: readonly Member[],
	body: string,
	admissions: ReadonlyMap<string, Admission>,
): string | null => {
	for (const id of parseMentions(body, members)) {
		const admission = admissions.get(id);
		if (admission !== undefined && blocksMention(admission)) {
			return admission.hint;
		}
	}
	return null;
};

export const firstMentionBlock = (
	body: string,
	members: readonly Member[],
	blocked: ReadonlyMap<string, { hint: string }>,
): string | null => {
	for (const id of parseMentions(body, members)) {
		const block = blocked.get(id);
		if (block !== undefined) return block.hint;
	}
	return null;
};
