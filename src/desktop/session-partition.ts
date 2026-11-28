import type { OpenChoice } from "./data-choice.ts";

export const localSessionPartition = "persist:this-computer";

export const databaseSessionPartition = "persist:database";

export const sessionPartition = (choice: OpenChoice): string => {
	switch (choice.data) {
		case "this-computer":
			return localSessionPartition;
		case "database":
			return databaseSessionPartition;
		case "server":
			return `persist:${encodeURIComponent(choice.serverUrl)}`;
	}
};
