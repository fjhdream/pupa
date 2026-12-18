import type { OpenChoice } from "./data-choice.ts";
import { t } from "./language.ts";
import { parseServerUrl } from "./server-url.ts";

export type DesktopSession = {
	choice: OpenChoice;
	url: string;
	close(): Promise<void>;
};

export interface OpenDesktopDataOptions {
	allowTailnetHttp?: boolean;
	startTailnet?: () => Promise<{ url: string; close(): Promise<void> }>;
}

export const openDesktopData = async (
	choice: OpenChoice,
	options?: OpenDesktopDataOptions,
): Promise<DesktopSession> => {
	if (choice.data === "tailnet") {
		if (options?.startTailnet === undefined) {
			throw new Error(
				t(
					"未配置 Tailscale 联机节点启动器。",
					"The Tailscale node launcher has not been configured.",
				),
			);
		}
		const started = await options.startTailnet();
		return {
			choice: { data: "tailnet" },
			url: started.url,
			close: started.close,
		};
	}
	const parsed = parseServerUrl(choice.serverUrl, options);
	if (!parsed.ok) throw new Error(parsed.message);
	return {
		choice: { data: "server", serverUrl: parsed.origin },
		url: `${parsed.origin}/`,
		close: async () => {},
	};
};
