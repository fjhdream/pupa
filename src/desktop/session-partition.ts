import type { OpenChoice } from "./data-choice.ts";

export const sessionPartition = (choice: OpenChoice): string =>
	choice.data === "tailnet"
		? "persist:tailnet-mesh"
		: `persist:${encodeURIComponent(choice.serverUrl)}`;
