import type { AgentHost, ClaudeModel, RunFailure } from "../shared/events.ts";

export const modelLabels = {
	"claude-opus-5-5": "Opus 5.5",
	"claude-sonnet-5-5": "Sonnet 5.5",
	"claude-haiku-5-5": "Haiku 5.5",
	"claude-fable-5-2": "Fable 5.2",
} satisfies Record<ClaudeModel, string>;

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

export const onlineLabel = (online: boolean) => (online ? "在线" : "离线");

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
		case "server-restarted":
			return "服务在这次运行结束前重启了。再 @ 一次即可重试。";
		default: {
			const _exhaustive: never = failure;
			return _exhaustive;
		}
	}
};
