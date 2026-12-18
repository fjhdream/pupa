import type {
	AgentHost,
	AgentModel,
	BlockedState,
	ProbeProblem,
	RunFailure,
	RunnerKind,
} from "@pupa/contract/events.ts";
import type { OrgRole } from "@pupa/contract/orgs.ts";
import type { ProgramStatus } from "@pupa/contract/web-api.ts";
import type { WorkspaceBacking } from "@pupa/contract/workspaces.ts";

const modelLabels: Partial<Record<AgentModel, string>> = {
	opus: "Opus（跟随 CLI）",
	sonnet: "Sonnet（跟随 CLI）",
	haiku: "Haiku（跟随 CLI）",
	fable: "Fable（跟随 CLI）",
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
	owner: "所有者",
	admin: "管理员",
	member: "成员",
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

const hostText = (host: AgentHost) => {
	switch (host.kind) {
		case "server":
			return { label: "服务器", runs: "在服务器上运行" };
		case "machine":
			return {
				label: host.machineName,
				runs: `在「${host.machineName}」上运行`,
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
			return "远程工作桌";
		case "host-mount":
			return `本机挂载:${backing.mountName}`;
		default: {
			const _exhaustive: never = backing;
			return _exhaustive;
		}
	}
};

export const agentBlockLabels = {
	revoked: "已撤销",
	offline: "离线",
	checking: "正在检查",
	"not-ready": "还不能用",
} satisfies Record<BlockedState, string>;

export const onlineLabel = (online: boolean) => (online ? "在线" : "离线");

export const programStateLabel = (status: ProgramStatus) => {
	switch (status.state) {
		case "offline":
			return "离线";
		case "checking":
			return "正在检查";
		case "ready":
			return "可以正常使用";
		case "not-ready":
			return "还不能用";
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};

export const programStateShort = (status: ProgramStatus) => {
	switch (status.state) {
		case "offline":
			return "离线";
		case "checking":
			return "检查中";
		case "ready":
			return "可用";
		case "not-ready":
			return "还不能用";
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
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
					label: status.installed ? "已安装" : "未安装",
				},
				{
					kind: "signed-in",
					on: status.loggedIn,
					label: status.loggedIn ? "已登录" : "未登录",
				},
			];
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};

export const retryWarning = "重新发起可能重复上次的修改。";

export const failureSentence = (failure: RunFailure) => {
	switch (failure.reason) {
		case "agent":
			return "Agent 运行出错。";
		case "sandbox-unavailable":
			return "沙箱启动失败，Agent 未运行。Linux 上请安装 bubblewrap 后重试。";
		case "no-reply":
			return "Agent 未回复，请补充要求后再 @ 它。";
		case "machine-offline":
			return `「${failure.machineName}」离线，请机主启动 Pupa 机器程序后重试。`;
		case "machine-disconnected":
			return `「${failure.machineName}」连接中断，再 @ 一次可重试。`;
		case "machine-revoked":
			return `「${failure.machineName}」的凭证已撤销，原 Agent 无法重试。请重新添加机器和 Agent。`;
		case "machine-not-ready":
			return failure.state === undefined
				? failure.hint
				: blockedText({ ...failure, state: failure.state });
		case "server-restarted":
			return "服务重启中断了任务，再 @ 一次可重试。";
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
	"claude-code": "请先安装",
	codex: "请先安装 Codex CLI",
	cursor: "请先安装 Grok CLI（命令 grok）",
	antigravity: "请先安装 Antigravity CLI（命令 agy）",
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
		return `检查 ${program} 超时了。${check} 没有在时限内结束。请在这台电脑上直接运行它，确认它会退出。`;
	}
	return `检查 ${program} 超时了。请确认命令 ${command[runner]} 能直接运行。`;
};

const logIn = {
	"claude-code": "请在这台电脑上登录后再重新连接。",
	codex: "请在这台电脑上运行 codex login，然后再重新连接。",
	cursor: "请在这台电脑上运行 grok login，然后再重新连接。",
	antigravity:
		"请在这台电脑上运行 agy 完成登录，然后再重新连接。Gemini API key 或 ADC 留在这台电脑上，Pupa 不收集。",
} as const satisfies Record<RunnerKind, string>;

export const problemText = (
	runner: RunnerKind,
	problem: ProbeProblem,
): string => {
	const program = runnerLabels[runner];
	const runs = `请确认命令 ${command[runner]} 能直接运行，然后重新连接。`;
	switch (problem) {
		case "missing":
			return `没有安装 ${program}。${install[runner]}，然后重新连接这台机器。`;
		case "logged-out":
			return `${program} 还没登录。${logIn[runner]}`;
		case "login-unknown":
			return `没能确认 ${program} 是否已登录。请先登录，然后重新连接这台机器。`;
		case "timeout":
			return timeoutText(runner, false);
		case "broken":
			return `${program} 没有正常响应。${runs}`;
		case "outdated":
			return `${program} 版本太旧。请升级到 2.1.295 或更高，然后重新连接。`;
		case "inside-workspace":
			return `PATH 上先找到的 ${command[runner]} 在工作目录或 Agent 的临时目录里。请把 ${program} 装到这些目录以外，然后重新连接。`;
		case "machine-outdated":
			return `这台机器上的 Pupa 机器程序版本过旧，还不支持 ${program}。请先更新那台电脑上的 Pupa，然后再重新连接。`;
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
	if (status.problem === "timeout" && !status.hint.includes("重新连接")) {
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
export const blockedText = (blocked: BlockedFacts): string => {
	const { machineName, runner } = blocked;
	if (machineName === undefined || runner === undefined) return blocked.hint;
	const machine = `「${machineName}」`;
	const program = runnerLabels[runner];
	switch (blocked.state) {
		case "revoked":
			return `${machine}已经撤销，这个 Agent 不能再运行了。请添加一个放在别的机器上的 Agent。`;
		case "offline":
			return `${machine}还没连上。请先在那台电脑上启动机器程序，连上后再试。`;
		case "checking":
			return `正在检查${machine}上的 ${program}，请稍等几秒再试。`;
		case "not-ready":
			return blocked.problem === undefined
				? blocked.hint
				: `${machine}上的 ${program} 还不能用。${problemText(runner, blocked.problem)}`;
		default: {
			const _exhaustive: never = blocked.state;
			return _exhaustive;
		}
	}
};
