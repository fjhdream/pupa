import type {
	AgentHost,
	AgentModel,
	BlockedState,
	Member,
	ProbeProblem,
	RunFailure,
	RunnerKind,
} from "@pupa/contract/events.ts";
import type { MemberId } from "@pupa/contract/ids.ts";
import type { OrgRole } from "@pupa/contract/orgs.ts";
import type { Resting } from "@pupa/contract/programs.ts";
import type { ProgramStatus } from "@pupa/contract/web-api.ts";
import type { WorkspaceBacking } from "@pupa/contract/workspaces.ts";
import { locale, t } from "./i18n.ts";

export function memberDisplayName(
	memberById: ReadonlyMap<MemberId, Member>,
	id: MemberId,
): string {
	const member = memberById.get(id);
	if (!member) return t("未知成员", "Unknown member");
	for (const other of memberById.values()) {
		if (other.id !== id && other.displayName === member.displayName) {
			return `${member.displayName} @${member.handle}`;
		}
	}
	return member.displayName;
}

const modelLabels: Partial<Record<AgentModel, string>> = {
	get opus() {
		return t("Opus（跟随 CLI）", "Opus (CLI version)");
	},
	get sonnet() {
		return t("Sonnet（跟随 CLI）", "Sonnet (CLI version)");
	},
	get haiku() {
		return t("Haiku（跟随 CLI）", "Haiku (CLI version)");
	},
	get fable() {
		return t("Fable（跟随 CLI）", "Fable (CLI version)");
	},
	"claude-opus-5-5": "Opus 5.5",
	"claude-sonnet-5-5": "Sonnet 5.5",
	"claude-haiku-5-5": "Haiku 5.5",
	"claude-fable-5-2": "Fable 5.2",
	"gpt-6.3-astra": "GPT-6.3 Astra",
	"gpt-6.2-astra": "GPT-6.2 Astra",
	"gpt-6-astra": "GPT-6 Astra",
	"gpt-5.6-luna": "GPT-5.6 Luna",
	"gpt-6.2-sol": "GPT-6.2 Sol",
	"gpt-6.1-sol": "GPT-6.1 Sol",
	"gpt-6.1-terra": "GPT-6.1 Terra",
	"gpt-6-sol": "GPT-6 Sol",
	"gpt-6-luna": "GPT-6 Luna",
	"grok-4.7-build-fast": "Grok 4.7 Build Fast",
	"grok-4.7": "Grok 4.7",
	"grok-4.6": "Grok 4.6",
	"grok-4.5": "Grok 4.5",
	"composer-2.5": "Composer 2.5",
	"gemini-4-hydrogen": "Gemini 4 Hydrogen",
	"gemini-4-carbon": "Gemini 4 Carbon",
	"gemini-4-neon": "Gemini 4 Neon",
	"gemini-4-argon": "Gemini 4 Argon",
	"gemini-pro-orchestrator-neon": "Orchestrator (Neon)",
	"gemini-pro-orchestrator": "Orchestrator (Carbon)",
};

// Claude Code keeps "Sonnet 5.5" and "Opus 5.5". The same ids on Antigravity
// name the vendor, because the picker is a different program.
export const modelLabel = (runner: RunnerKind, model: AgentModel): string => {
	if (runner === "antigravity" && model === "claude-sonnet-5-5") {
		return "Claude Sonnet 5.5";
	}
	if (runner === "antigravity" && model === "claude-opus-5-5") {
		return "Claude Opus 5.5";
	}
	return modelLabels[model] ?? model;
};

export const orgRoleLabels = {
	get owner() {
		return t("所有者", "Owner");
	},
	get admin() {
		return t("管理员", "Admin");
	},
	get member() {
		return t("成员", "Member");
	},
} satisfies Record<OrgRole, string>;

export const runnerLabels = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Grok CLI",
	antigravity: "Antigravity CLI",
} satisfies Record<RunnerKind, string>;

export const quotaLabels = {
	"claude-code": "Claude",
	codex: "Codex",
	cursor: "Grok",
	antigravity: "Antigravity",
} satisfies Record<RunnerKind, string>;

export const defaultNames = {
	"claude-code": "Claude",
	codex: "Codex",
	cursor: "Grok",
	antigravity: "Antigravity",
} satisfies Record<RunnerKind, string>;

export function inSandbox(host: AgentHost | undefined): boolean {
	return host?.kind === "machine" && host.sandbox === true;
}

const hostText = (host: AgentHost) => {
	switch (host.kind) {
		case "server":
			return {
				label: t("服务器", "Server"),
				runs: t("在服务器上运行", "Runs on the server"),
			};
		case "machine":
			if (host.sandbox === true) {
				return {
					label: t("云端沙箱", "Cloud sandbox"),
					runs: t("在云端沙箱里运行", "Runs in a cloud sandbox"),
				};
			}
			return {
				label: host.machineName,
				runs: t(
					`在「${host.machineName}」上运行`,
					`Runs on “${host.machineName}”`,
				),
			};
		default: {
			const _exhaustive: never = host;
			return _exhaustive;
		}
	}
};

export const hostLabel = (host: AgentHost) => hostText(host).label;

export const runsWhere = (host: AgentHost) => hostText(host).runs;

export const workspaceBackingLabel = (backing: WorkspaceBacking): string => {
	switch (backing.kind) {
		case "remote-desk":
			return t("远程工作桌", "Remote desk");
		case "host-mount":
			return t(`挂载 · ${backing.mountName}`, `Mount · ${backing.mountName}`);
		default: {
			const _exhaustive: never = backing;
			return _exhaustive;
		}
	}
};

export const agentBlockLabels = {
	get revoked() {
		return t("已撤销", "Revoked");
	},
	get offline() {
		return t("离线", "Offline");
	},
	get checking() {
		return t("检查中", "Checking");
	},
	get "not-ready"() {
		return t("未就绪", "Not ready");
	},
} satisfies Record<BlockedState, string>;

export const restingLabels = {
	get preparing() {
		return {
			label: t("准备中", "Preparing"),
			sentence: t(
				"云端沙箱准备中，@ 将排队。",
				"Cloud sandbox is preparing, @mentions will queue.",
			),
		};
	},
	get asleep() {
		return {
			label: t("休眠中", "Asleep"),
			sentence: t(
				"云端沙箱休眠中，@ 可唤醒。",
				"Cloud sandbox is asleep, an @mention wakes it.",
			),
		};
	},
} satisfies Record<Resting, { label: string; sentence: string }>;

export const onlineLabel = (online: boolean) =>
	online ? t("在线", "Online") : agentBlockLabels.offline;

export const programStateLabel = (status: ProgramStatus) =>
	status.state === "ready"
		? t("可用", "Ready")
		: agentBlockLabels[status.state];

export const programStateShort = (status: ProgramStatus) => {
	if (status.state === "ready") return t("可用", "Ready");
	if (status.state === "checking") return t("检查中", "Checking");
	return agentBlockLabels[status.state];
};

export type ProgramFact = {
	kind: "installed" | "signed-in";
	on: boolean;
	label: string;
};

export const programFactMarks = (
	status: ProgramStatus,
): readonly ProgramFact[] | null => {
	switch (status.state) {
		case "offline":
		case "checking":
			return null;
		case "ready":
		case "not-ready":
			if (
				status.state === "not-ready" &&
				status.problem === "machine-outdated"
			) {
				return null;
			}
			return [
				{
					kind: "installed",
					on: status.installed,
					label: status.installed
						? t("已安装", "Installed")
						: t("未安装", "Not installed"),
				},
				{
					kind: "signed-in",
					on: status.loggedIn,
					label: status.loggedIn
						? t("已登录", "Signed in")
						: t("未登录", "Signed out"),
				},
			];
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};

export function retryWarning() {
	return t("可能重复之前的修改。", "May repeat past changes.");
}

export const failureSentence = (failure: RunFailure, host?: AgentHost) => {
	const sandbox = inSandbox(host);
	switch (failure.reason) {
		case "agent":
			return t("Agent 运行出错。", "The agent failed.");
		case "sandbox-unavailable":
			return t(
				"沙箱启动失败。Linux 请安装 bubblewrap。",
				"The sandbox failed to start. On Linux, install bubblewrap.",
			);
		case "no-reply":
			return t(
				"Agent 未回复，请补充要求后再 @ 它。",
				"No reply. Add detail and @mention it again.",
			);
		case "machine-offline":
			if (sandbox) {
				return t(
					"云端沙箱未启动，请重新 @ 它。",
					"The cloud sandbox didn’t start. @mention it again.",
				);
			}
			return t(
				`「${failure.machineName}」离线，请机主启动 Pupa。`,
				`“${failure.machineName}” is offline. Ask its owner to start Pupa.`,
			);
		case "machine-disconnected":
			if (sandbox) {
				return t(
					"云端沙箱中途断开，请重新 @ 它。",
					"The cloud sandbox disconnected. @mention it again.",
				);
			}
			return t(
				`「${failure.machineName}」中途断开，请重新 @ 它。`,
				`“${failure.machineName}” disconnected. @mention the agent again.`,
			);
		case "machine-revoked":
			if (sandbox) {
				return t(
					"云端沙箱已停用，请重新添加 Agent。",
					"Cloud sandbox retired. Add the agent again.",
				);
			}
			return t(
				`「${failure.machineName}」已撤销，请重新添加机器和 Agent。`,
				`“${failure.machineName}” was revoked. Add the machine and agent again.`,
			);
		case "machine-not-ready":
			return failure.state === undefined
				? failure.hint
				: blockedText({ ...failure, state: failure.state }, host);
		case "server-restarted":
			return t(
				"服务重启，任务中断，请重新 @ 它。",
				"A server restart interrupted this. @mention it again.",
			);
		default: {
			const _exhaustive: never = failure;
			return _exhaustive;
		}
	}
};

// The page words why a program or an agent on a member's machine cannot run.
// The server and the machine program still send a hint for pages older than
// contract 1.2.0. This page shows that hint only when a reply or a stored
// event lacks the facts.

const command = {
	"claude-code": "claude",
	codex: "codex",
	cursor: "grok",
	antigravity: "agy",
} as const satisfies Record<RunnerKind, string>;

const statusCommand = {
	"claude-code": "claude auth status",
	codex: "codex login status",
	cursor: "grok models",
	antigravity: "agy models",
} as const satisfies Record<RunnerKind, string>;

// A version timeout has not shown that the command runs. An auth timeout has:
// the login command itself did not exit. Reconnecting the computer does not
// finish that command.
const timeoutText = (runner: RunnerKind, installed: boolean) => {
	const program = runnerLabels[runner];
	if (installed) {
		const check = statusCommand[runner];
		return t(
			`${program} 检查超时，请在那台电脑运行 ${check}，确认它会退出。`,
			`${program} check timed out. Run ${check} there and make sure it exits.`,
		);
	}
	return t(
		`${program} 检查超时，请确认 ${command[runner]} 能运行。`,
		`${program} check timed out. Make sure ${command[runner]} runs.`,
	);
};

const logInCommand = {
	codex: "codex login",
	cursor: "grok login",
	antigravity: "agy",
} as const satisfies Record<Exclude<RunnerKind, "claude-code">, string>;

function logInText(runner: RunnerKind) {
	if (runner === "claude-code") {
		return t("请在那台电脑登录后重连。", "Sign in there, then reconnect.");
	}
	const run = t(
		`请在那台电脑运行 ${logInCommand[runner]} 后重连。`,
		`Run ${logInCommand[runner]} there, then reconnect.`,
	);
	return runner === "antigravity"
		? run +
				t(
					"Pupa 不收集 Gemini API key 和 ADC。",
					" Pupa never collects your Gemini API key or ADC.",
				)
		: run;
}

export const problemText = (
	runner: RunnerKind,
	problem: ProbeProblem,
): string => {
	const program = runnerLabels[runner];
	const runs = t(
		`请确认 ${command[runner]} 能运行后重连。`,
		`Make sure ${command[runner]} runs, then reconnect.`,
	);
	switch (problem) {
		case "missing":
			return t(
				`未安装 ${program}（${command[runner]}），请安装后重连。`,
				`${program} (${command[runner]}) isn’t installed. Install it, then reconnect.`,
			);
		case "logged-out":
			return t(
				`${program} 未登录。${logInText(runner)}`,
				`Signed out of ${program}. ${logInText(runner)}`,
			);
		case "login-unknown":
			return t(
				`无法确认 ${program} 登录状态，请登录后重连。`,
				`Couldn’t verify ${program} sign-in. Sign in, then reconnect.`,
			);
		case "timeout":
			return timeoutText(runner, false);
		case "broken":
			return t(
				`${program} 响应异常。${runs}`,
				`${program} didn’t respond as expected. ${runs}`,
			);
		case "outdated":
			return t(
				`${program} 版本过旧，请升级到 2.1.295 或更高后重连。`,
				`${program} is outdated. Update to 2.1.295 or later, then reconnect.`,
			);
		case "inside-workspace":
			return t(
				`${command[runner]} 位于工作目录或 Agent 临时目录，请将 ${program} 装到别处后重连。`,
				`${command[runner]} is inside the working or agent temp directory. Install ${program} elsewhere, then reconnect.`,
			);
		case "machine-outdated":
			return t(
				`该机器的 Pupa 不支持 ${program}，请更新后重连。`,
				`Pupa there is too old for ${program}. Update it, then reconnect.`,
			);
		default: {
			const _exhaustive: never = problem;
			return _exhaustive;
		}
	}
};

// A program on a machine, as the machines dialog lists it.
export const programProblemText = (
	runner: RunnerKind,
	status: {
		problem?: ProbeProblem | undefined;
		hint: string;
		installed?: boolean;
	},
) => {
	// The machine names the binary it actually ran. An older hint still says
	// to reconnect, and this page replaces that wording.
	if (
		status.problem === "timeout" &&
		!status.hint.includes("重新连接") &&
		(locale() === "zh-CN" || status.installed === undefined)
	) {
		return status.hint;
	}
	return status.problem === "timeout" && status.installed !== undefined
		? timeoutText(runner, status.installed)
		: status.problem === undefined
			? status.hint
			: problemText(runner, status.problem);
};

export type BlockedFacts = {
	state: BlockedState;
	machineName?: string | undefined;
	runner?: RunnerKind | undefined;
	problem?: ProbeProblem | undefined;
	hint: string;
};

// Why an agent cannot be mentioned or did not run.
export const blockedText = (
	blocked: BlockedFacts,
	host?: AgentHost,
): string => {
	const sandbox = host !== undefined && inSandbox(host);
	if (sandbox && blocked.state === "offline") {
		return t(
			"云端沙箱不可用，请联系服务器管理员。",
			"Cloud sandboxes are unavailable. Contact the server admin.",
		);
	}
	const { runner } = blocked;
	const machineName = sandbox ? hostLabel(host) : blocked.machineName;
	if (machineName === undefined || runner === undefined) return blocked.hint;
	const machine = t(`「${machineName}」`, `“${machineName}”`);
	const program = runnerLabels[runner];
	switch (blocked.state) {
		case "revoked":
			return t(
				`${machine}已撤销，请在别的机器上添加 Agent。`,
				`${machine} was revoked. Add an agent on another machine.`,
			);
		case "offline":
			return t(
				`${machine}未连接，请先启动那台电脑的 Pupa。`,
				`${machine} isn’t connected. Start Pupa there.`,
			);
		case "checking":
			return t(
				`正在检查${machine}上的 ${program}，请稍候。`,
				`Checking ${program} on ${machine}. Try again shortly.`,
			);
		case "not-ready": {
			if (blocked.problem === undefined) return blocked.hint;
			const problem = problemText(runner, blocked.problem);
			return t(
				`${machine}上的 ${program} 未就绪。${problem}`,
				`${program} isn’t ready on ${machine}. ${problem}`,
			);
		}
		default: {
			const _exhaustive: never = blocked.state;
			return _exhaustive;
		}
	}
};
