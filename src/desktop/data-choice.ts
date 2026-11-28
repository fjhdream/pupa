import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { parseServerUrl } from "./server-url.ts";

export const DataChoice = z.enum(["this-computer", "database", "server"]);
export type DataChoice = z.infer<typeof DataChoice>;

export type OpenChoice =
	| { data: "this-computer" }
	| { data: "database" }
	| { data: "server"; serverUrl: string };

export type RememberedChoice = {
	data: DataChoice;
	serverUrl?: string;
};

const Remembered = z.object({
	data: DataChoice,
	serverUrl: z.string().optional(),
});

const originOf = (value: string | undefined): string | undefined => {
	if (value === undefined) return undefined;
	const parsed = parseServerUrl(value);
	return parsed.ok ? parsed.origin : undefined;
};

export const rememberedChoice = (
	file: string,
): RememberedChoice | undefined => {
	try {
		const parsed = Remembered.parse(JSON.parse(readFileSync(file, "utf8")));
		const serverUrl = originOf(parsed.serverUrl);
		if (parsed.data === "server") {
			return serverUrl === undefined
				? { data: "this-computer" }
				: { data: "server", serverUrl };
		}
		return serverUrl === undefined
			? { data: parsed.data }
			: { data: parsed.data, serverUrl };
	} catch {
		return undefined;
	}
};

export const rememberChoice = (file: string, choice: RememberedChoice) => {
	const serverUrl = originOf(choice.serverUrl);
	if (choice.data === "server" && serverUrl === undefined) {
		throw new Error("填写 Pupa 的地址。");
	}
	const body =
		serverUrl === undefined
			? { data: choice.data }
			: { data: choice.data, serverUrl };
	writeFileSync(file, `${JSON.stringify(body)}\n`);
};

export const dataToOpen = (
	remembered: RememberedChoice | undefined,
	databaseAvailable: boolean,
): OpenChoice => {
	if (remembered?.data === "server" && remembered.serverUrl !== undefined) {
		return { data: "server", serverUrl: remembered.serverUrl };
	}
	if (remembered?.data === "this-computer") return { data: "this-computer" };
	if (remembered?.data === "database" && databaseAvailable) {
		return { data: "database" };
	}
	if (remembered === undefined && databaseAvailable)
		return { data: "database" };
	return { data: "this-computer" };
};
