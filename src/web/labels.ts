import type {
	AgentHost,
	AgentModel,
	RunFailure,
	RunnerKind,
} from "../../packages/contract/src/events.ts";
import type { ProgramStatus } from "../../packages/contract/src/web-api.ts";
import type { AgentBlock } from "./readiness.ts";

export const modelLabels = {
	"claude-opus-5-5": "Opus 5.5",
	"claude-sonnet-5-5": "Sonnet 5.5",
	"claude-haiku-5-5": "Haiku 5.5",
	"claude-fable-5-2": "Fable 5.2",
	"gpt-6.2-sol": "GPT-6.2 Sol",
	"gpt-6.1-sol": "GPT-6.1 Sol",
	"gpt-6.1-terra": "GPT-6.1 Terra",
	"gpt-6-sol": "GPT-6 Sol",
	"gpt-6-luna": "GPT-6 Luna",
	"grok-4.7": "Grok 4.7",
	"grok-4.6": "Grok 4.6",
	"grok-4.5": "Grok 4.5",
	"composer-2.5": "Composer 2.5",
} satisfies Record<AgentModel, string>;

export const runnerLabels = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Cursor",
} satisfies Record<RunnerKind, string>;

export const quotaLabels = {
	"claude-code": "Claude",
	codex: "Codex",
	cursor: "Cursor",
} satisfies Record<RunnerKind, string>;

export const defaultNames = {
	"claude-code": "Claude",
	codex: "Codex",
	cursor: "Cursor",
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

export const agentBlockLabels = {
	revoked: "已撤销",
	offline: "离线",
	checking: "正在检查",
	"not-ready": "还不能用",
} satisfies Record<AgentBlock["state"], string>;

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

export const failureSentence = (failure: RunFailure) => {
	switch (failure.reason) {
		case "agent":
			return "Agent 运行出错，下面是它报告的原因。";
		case "sandbox-unavailable":
			return "Pupa 没能启动限制 Agent 的沙箱，所以 Agent 没有运行。运行它的电脑是 Linux 时要先装好 bubblewrap，装好后再 @ 它一次。下面是具体原因。";
		case "no-reply":
			return "Agent 跑完了，但没有写回复。请把要求说得更具体，再 @ 它一次。";
		case "machine-offline":
			return `「${failure.machineName}」没有连接。请这台机器的主人在上面启动 Pupa 机器程序，然后再 @ 这个 Agent。`;
		case "machine-disconnected":
			return `「${failure.machineName}」在运行结束前断开了连接。再 @ 一次即可重试。`;
		case "machine-not-ready":
			return failure.hint;
		case "server-restarted":
			return "服务在这次运行结束前重启了。再 @ 一次即可重试。";
		default: {
			const _exhaustive: never = failure;
			return _exhaustive;
		}
	}
};
