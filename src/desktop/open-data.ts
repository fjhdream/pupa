import type { OpenChoice, RememberedChoice } from "./data-choice.ts";
import { parseServerUrl } from "./server-url.ts";

export type DesktopSession = {
	choice: OpenChoice;
	url: string;
	close(): Promise<void>;
};

type Started = { url: string; close(): Promise<void> };

export const openDesktopData = async (
	choice: OpenChoice,
	deps: {
		startLocal(): Promise<Started>;
		startDatabase(): Promise<Started>;
	},
): Promise<DesktopSession> => {
	switch (choice.data) {
		case "server": {
			const parsed = parseServerUrl(choice.serverUrl);
			if (!parsed.ok) throw new Error(parsed.message);
			return {
				choice: { data: "server", serverUrl: parsed.origin },
				url: `${parsed.origin}/`,
				close: async () => {},
			};
		}
		case "this-computer": {
			const started = await deps.startLocal();
			return { choice, ...started };
		}
		case "database": {
			const started = await deps.startDatabase();
			return { choice, ...started };
		}
		default: {
			const unreachable: never = choice;
			return unreachable;
		}
	}
};

export const storedChoice = (
	choice: OpenChoice,
	keptServerUrl: string | undefined,
): RememberedChoice =>
	choice.data === "server"
		? { data: "server", serverUrl: choice.serverUrl }
		: keptServerUrl === undefined
			? { data: choice.data }
			: { data: choice.data, serverUrl: keptServerUrl };
