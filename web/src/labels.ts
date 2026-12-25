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
			return t(
				`本机挂载:${backing.mountName}`,
				`Local mount · ${backing.mountName}`,
			);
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
		return t("正在检查", "Checking");
	},
	get "not-ready"() {
		return t("还不能用", "Not ready");
	},
} satisfies Record<BlockedState, string>;

export const restingLabels = {
	get preparing() {
		return {
			label: t("准备中", "Preparing"),
			sentence: t(
				"云端沙箱正在准备，@ 它会排队等待。",
				"The cloud sandbox is being prepared, so @mentions wait in line.",
			),
		};
	},
	get asleep() {
		return {
			label: t("休眠中", "Asleep"),
			sentence: t(
				"云端沙箱休眠中，@ 它会自动唤醒。",
				"The cloud sandbox is asleep, and an @mention wakes it.",
			),
		};
	},
} satisfies Record<Resting, { label: string; sentence: string }>;

export const onlineLabel = (online: boolean) =>
	online ? t("在线", "Online") : agentBlockLabels.offline;

export const programStateLabel = (status: ProgramStatus) =>
	status.state === "ready"
		? t("可以正常使用", "Ready to use")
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
	return t("重新发起可能重复上次的修改。", "Retrying may repeat past changes.");
}

export const failureSentence = (failure: RunFailure, host?: AgentHost) => {
	const sandbox = inSandbox(host);
	switch (failure.reason) {
		case "agent":
			return t("Agent 运行出错。", "The agent encountered an error.");
		case "sandbox-unavailable":
			return t(
				"沙箱启动失败，Agent 未运行。Linux 上请安装 bubblewrap 后重试。",
				"The sandbox failed to start, so the agent didn’t run. On Linux, install bubblewrap and try again.",
			);
		case "no-reply":
			return t(
				"Agent 未回复，请补充要求后再 @ 它。",
				"The agent didn’t reply. Add more detail and @mention it again.",
			);
		case "machine-offline":
			if (sandbox) {
				return t(
					"云端沙箱没能启动，这次没有运行。再 @ 一次可重试。",
					"The cloud sandbox didn’t start, so the agent didn’t run. @mention the agent again to retry.",
				);
			}
			return t(
				`「${failure.machineName}」离线，请机主启动 Pupa 机器程序后重试。`,
				`“${failure.machineName}” is offline. Ask its owner to start the Pupa machine client, then try again.`,
			);
		case "machine-disconnected":
			if (sandbox) {
				return t(
					"云端沙箱在运行中断开，再 @ 一次可重试。",
					"The cloud sandbox disconnected during the run. @mention the agent again to retry.",
				);
			}
			return t(
				`「${failure.machineName}」连接中断，再 @ 一次可重试。`,
				`“${failure.machineName}” disconnected. @mention the agent again to retry.`,
			);
		case "machine-revoked":
			if (sandbox) {
				return t(
					"这个云端沙箱已停用，请重新添加 Agent。",
					"This cloud sandbox was retired. Add the agent again.",
				);
			}
			return t(
				`「${failure.machineName}」的凭证已撤销，原 Agent 无法重试。请重新添加机器和 Agent。`,
				`The credentials for “${failure.machineName}” were revoked. This agent can’t retry. Add the machine and agent again.`,
			);
		case "machine-not-ready":
			return failure.state === undefined
				? failure.hint
				: blockedText({ ...failure, state: failure.state }, host);
		case "server-restarted":
			return t(
				"服务重启中断了任务，再 @ 一次可重试。",
				"A server restart interrupted the task. @mention the agent again to retry.",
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

const install = {
	get "claude-code"() {
		return t("请先安装", "Install it");
	},
	get codex() {
		return t("请先安装 Codex CLI", "Install Codex CLI");
	},
	get cursor() {
		return t(
			"请先安装 Grok CLI（命令 grok）",
			"Install Grok CLI (command grok)",
		);
	},
	get antigravity() {
		return t(
			"请先安装 Antigravity CLI（命令 agy）",
			"Install Antigravity CLI (command agy)",
		);
	},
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
			`检查 ${program} 超时了。${check} 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。`,
			`The ${program} check timed out. Run ${check} directly on this machine and make sure it exits.`,
		);
	}
	return t(
		`检查 ${program} 超时了。请确认命令 ${command[runner]} 能直接运行。`,
		`The ${program} check timed out. Make sure you can run ${command[runner]} directly.`,
	);
};

const logIn = {
	get "claude-code"() {
		return t(
			"请在这台电脑上登录后再重新连接。",
			"Sign in on this machine, then reconnect.",
		);
	},
	get codex() {
		return t(
			"请在这台电脑上运行 codex login，然后再重新连接。",
			"Run codex login on this machine, then reconnect.",
		);
	},
	get cursor() {
		return t(
			"请在这台电脑上运行 grok login，然后再重新连接。",
			"Run grok login on this machine, then reconnect.",
		);
	},
	get antigravity() {
		return t(
			"请在这台电脑上运行 agy 完成登录，然后再重新连接。Gemini API key 或 ADC 留在这台电脑上，Pupa 不收集。",
			"Run agy on this machine to sign in, then reconnect. Your Gemini API key or ADC stays on this machine. Pupa doesn’t collect it.",
		);
	},
} as const satisfies Record<RunnerKind, string>;

export const problemText = (
	runner: RunnerKind,
	problem: ProbeProblem,
): string => {
	const program = runnerLabels[runner];
	const runs = t(
		`请确认命令 ${command[runner]} 能直接运行，然后重新连接。`,
		`Make sure you can run ${command[runner]} directly, then reconnect.`,
	);
	switch (problem) {
		case "missing":
			return t(
				`没有安装 ${program}。${install[runner]}，然后重新连接这台机器。`,
				`${program} isn’t installed. ${install[runner]}, then reconnect this machine.`,
			);
		case "logged-out":
			return t(
				`${program} 还没登录。${logIn[runner]}`,
				`You’re signed out of ${program}. ${logIn[runner]}`,
			);
		case "login-unknown":
			return t(
				`没能确认 ${program} 是否已登录。请先登录，然后重新连接这台机器。`,
				`Couldn’t verify your ${program} sign-in. Sign in, then reconnect this machine.`,
			);
		case "timeout":
			return timeoutText(runner, false);
		case "broken":
			return t(
				`${program} 没有正常响应。${runs}`,
				`${program} didn’t respond as expected. ${runs}`,
			);
		case "outdated":
			return t(
				`${program} 版本太旧。请升级到 2.1.295 或更高，然后重新连接。`,
				`${program} is out of date. Update to version 2.1.295 or later, then reconnect.`,
			);
		case "inside-workspace":
			return t(
				`PATH 上先找到的 ${command[runner]} 在工作目录或 Agent 的临时目录里。请把 ${program} 装到这些目录以外，然后重新连接。`,
				`The first ${command[runner]} on PATH is in the working directory or the agent’s temporary directory. Install ${program} outside those directories, then reconnect.`,
			);
		case "machine-outdated":
			return t(
				`这台机器上的 Pupa 机器程序版本过旧，还不支持 ${program}。请先更新那台电脑上的 Pupa，然后再重新连接。`,
				`The Pupa machine client is too old to support ${program}. Update Pupa on that machine, then reconnect.`,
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
			"服务器暂时无法启动云端沙箱，请联系服务器管理员。",
			"The server can’t start cloud sandboxes right now. Contact the server admin.",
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
				`${machine}已经撤销，这个 Agent 不能再运行了。请添加一个放在别的机器上的 Agent。`,
				`${machine} was revoked. This agent can no longer run. Add an agent on another machine.`,
			);
		case "offline":
			return t(
				`${machine}还没连上。请先在那台电脑上启动机器程序，连上后再试。`,
				`${machine} isn’t connected. Start the Pupa machine client there, then retry after it connects.`,
			);
		case "checking":
			return t(
				`正在检查${machine}上的 ${program}，请稍等几秒再试。`,
				`Checking ${program} on ${machine}. Try again in a few seconds.`,
			);
		case "not-ready": {
			if (blocked.problem === undefined) return blocked.hint;
			const problem = problemText(runner, blocked.problem);
			return t(
				`${machine}上的 ${program} 还不能用。${problem}`,
				`${program} isn’t ready on ${machine}. ${problem}`,
			);
		}
		default: {
			const _exhaustive: never = blocked.state;
			return _exhaustive;
		}
	}
};
