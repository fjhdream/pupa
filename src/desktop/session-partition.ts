import type { OpenChoice } from "./data-choice.ts";

export const sessionPartition = (choice: OpenChoice): string =>
	`persist:${encodeURIComponent(choice.serverUrl)}`;
