import type { OpenChoice } from "./data-choice.ts";
import { parseServerUrl } from "./server-url.ts";

export type DesktopSession = {
	choice: OpenChoice;
	url: string;
	close(): Promise<void>;
};

export const openDesktopData = async (
	choice: OpenChoice,
	options?: { allowTailnetHttp?: boolean },
): Promise<DesktopSession> => {
	const parsed = parseServerUrl(choice.serverUrl, options);
	if (!parsed.ok) throw new Error(parsed.message);
	return {
		choice: { data: "server", serverUrl: parsed.origin },
		url: `${parsed.origin}/`,
		close: async () => {},
	};
};
