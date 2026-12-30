import {
	type BlockedState,
	legacyModels,
	modelsFor,
	type ProbeProblem,
	type RunnerKind,
} from "./events.ts";
import type { MachineProgramsReport, ProgramProbe } from "./machine-api.ts";
import {
	compareVersions,
	type Version,
	version,
	versionOf,
} from "./version.ts";
import type { MachinePrograms, ProgramStatus } from "./web-api.ts";

// Machine contract where the `cursor` runner switched from Cursor CLI (`agent`)
// to Grok CLI (`grok`). Earlier 2.x machines still probe and execute Cursor
// under this key, so their `cursor` report cannot represent Grok availability.
export const grokSince = "2.1.0";
const grokAt = version(grokSince);

export const machineSupportsGrok = (
	contract: Version | string | null | undefined,
): boolean => {
	const parsed =
		typeof contract === "string"
			? versionOf(contract)
			: (contract ?? undefined);
	return parsed !== undefined && compareVersions(parsed, grokAt) >= 0;
};

export const grokMachineOutdatedStatus = (): ProgramStatus => ({
	state: "not-ready",
	installed: false,
	loggedIn: false,
	problem: "machine-outdated",
	hint: "这台机器上的 Pupa 机器程序版本过旧，还不支持 Grok CLI。请先更新那台电脑上的 Pupa，然后再重新连接。",
});

/** What people call each program. */
export const programTitle = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Grok CLI",
	antigravity: "Antigravity CLI",
} as const satisfies Record<RunnerKind, string>;

const offline = (): ProgramStatus => ({ state: "offline" });
const checking = (): ProgramStatus => ({ state: "checking" });

export const antigravityNotInstalled = (): ProgramProbe => ({
	installed: false,
	loggedIn: false,
	problem: "missing",
	hint: "没有安装 Antigravity CLI。请先安装 Antigravity CLI（命令 agy），然后重新连接这台机器。",
});

export const offlinePrograms = (): MachinePrograms => ({
	"claude-code": offline(),
	codex: offline(),
	cursor: offline(),
	antigravity: offline(),
});

export const checkingPrograms = (): MachinePrograms => ({
	"claude-code": checking(),
	codex: checking(),
	cursor: checking(),
	antigravity: checking(),
});

export function statusFromProbe(
	probe: ProgramProbe,
	models = probe.models,
): ProgramStatus {
	return probe.installed && probe.loggedIn
		? {
				state: "ready",
				installed: true,
				loggedIn: true,
				...(models && { models }),
			}
		: {
				state: "not-ready",
				installed: probe.installed,
				loggedIn: probe.loggedIn && probe.installed,
				...(probe.problem === undefined ? {} : { problem: probe.problem }),
				hint: probe.hint ?? "还不能用。请重新连接这台机器。",
			};
}

const modelCatalogSince = version("2.3.0");

export function programsFromReport(
	programs: MachineProgramsReport["programs"],
	contract: Version | string | null | undefined,
): MachinePrograms {
	const client = typeof contract === "string" ? versionOf(contract) : contract;
	const legacy = !client || compareVersions(client, modelCatalogSince) < 0;
	function status(runner: RunnerKind) {
		const probe = programs[runner];
		if (legacy) return statusFromProbe(probe, [...legacyModels[runner]]);
		if (!probe.models) return statusFromProbe(probe);
		return statusFromProbe(probe, [...modelsFor(runner, probe.models)]);
	}
	return {
		"claude-code": status("claude-code"),
		codex: status("codex"),
		cursor: machineSupportsGrok(contract)
			? status("cursor")
			: grokMachineOutdatedStatus(),
		antigravity: status("antigravity"),
	};
}

const usableProbe = {
	installed: true,
	loggedIn: true,
	hint: null,
} as const satisfies ProgramProbe;

export const readyReport = (): MachineProgramsReport["programs"] => ({
	"claude-code": { ...usableProbe },
	codex: { ...usableProbe },
	cursor: { ...usableProbe },
	antigravity: { ...usableProbe },
});

// A sandbox machine the server can wake is never offline: it is preparing
// until its program first connects, asleep whenever it is not connected, and
// preparing again while a connected program has not reported what it can run.
export type MachinePresence =
	| "online"
	| "offline"
	| "revoked"
	| "preparing"
	| "asleep";

export type Resting = Extract<MachinePresence, "preparing" | "asleep">;

// Why an agent cannot run, as facts the page words itself. hint is the
// wording pages before contract 1.2.0 show, and goes away at 2.0.0.
export type Blocked = {
	kind: BlockedState;
	machineName: string;
	runner: RunnerKind;
	problem?: ProbeProblem;
	hint: string;
	// Set while a disconnected machine is still inside its grace period.
	// The agent can be mentioned. The run waits instead of failing.
	mentionable?: boolean;
};

export type Admission =
	| { kind: "ready"; models?: string[]; resting?: Resting }
	| Blocked;

export const admissionOf = (
	machineName: string,
	runner: RunnerKind,
	presence: MachinePresence,
	status: ProgramStatus,
	mentionable = false,
): Admission => {
	const program = programTitle[runner];
	const about = { machineName, runner };
	if (presence === "revoked") {
		return {
			kind: "revoked",
			...about,
			hint: `「${machineName}」已经撤销，这个 Agent 不能再运行了。请添加一个放在别的机器上的 Agent。`,
		};
	}
	if (presence === "preparing" || presence === "asleep") {
		return { kind: "ready", resting: presence };
	}
	if (presence === "offline" || status.state === "offline") {
		return {
			kind: "offline",
			...about,
			hint: `「${machineName}」还没连上。请先在那台电脑上启动机器程序，连上后再试。`,
			...(presence === "offline" && mentionable ? { mentionable: true } : {}),
		};
	}
	switch (status.state) {
		case "checking":
			return {
				kind: "checking",
				...about,
				hint: `正在检查「${machineName}」上的 ${program}，请稍等几秒再试。`,
			};
		case "ready":
			return { kind: "ready", ...(status.models && { models: status.models }) };
		case "not-ready":
			return {
				kind: "not-ready",
				...about,
				...(status.problem === undefined ? {} : { problem: status.problem }),
				hint: `「${machineName}」上的 ${program} 还不能用。${status.hint}`,
			};
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};

export type BlockedAdmission = Blocked;

export const blocksMention = (
	admission: Admission,
): admission is BlockedAdmission =>
	admission.kind !== "ready" && admission.mentionable !== true;

export const blocksImageMention = (
	admission: Admission,
): admission is BlockedAdmission => admission.kind !== "ready";
