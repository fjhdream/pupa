import type { OpenChoice } from "./data-choice.ts";

export const localSessionPartition = "persist:this-computer";

export const sessionPartition = (choice: OpenChoice): string => {
	switch (choice.data) {
		case "this-computer":
			return localSessionPartition;
		case "server":
			return `persist:${encodeURIComponent(choice.serverUrl)}`;
		default: {
			const exhaustive: never = choice;
			throw new Error(`Unhandled open choice: ${String(exhaustive)}`);
		}
	}
};
