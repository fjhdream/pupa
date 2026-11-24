import type { AgentHost, ClaudeModel } from "../shared/events.ts";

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
