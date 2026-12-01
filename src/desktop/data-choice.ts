import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { parseServerUrl } from "./server-url.ts";

const StoredData = z.enum(["this-computer", "database", "server"]);

export const DataChoice = z.enum(["this-computer", "server"]);
export type DataChoice = z.infer<typeof DataChoice>;

export type OpenChoice =
	| { data: "this-computer" }
	| { data: "server"; serverUrl: string };

export type RememberedChoice = {
	data: z.infer<typeof StoredData>;
	serverUrl?: string;
};

const Remembered = z.object({
	data: StoredData,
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

export const asksForServerAddress = (
	remembered: RememberedChoice | undefined,
	env: NodeJS.ProcessEnv = {},
): boolean =>
	remembered?.data === "database" ||
	(remembered === undefined && (env.DATABASE_URL ?? "").trim() !== "");

export const dataToOpen = (
	remembered: RememberedChoice | undefined,
): OpenChoice => {
	if (
		remembered?.serverUrl !== undefined &&
		remembered.data !== "this-computer"
	) {
		return { data: "server", serverUrl: remembered.serverUrl };
	}
	return { data: "this-computer" };
};

export type Startup =
	| { kind: "ask-mode" }
	| { kind: "ask-address"; current: string | undefined }
	| { kind: "open"; choice: OpenChoice };

export const startupChoice = (
	remembered: RememberedChoice | undefined,
	env: NodeJS.ProcessEnv = {},
	localDatabaseExists = false,
	askAgain = false,
): Startup => {
	if (asksForServerAddress(remembered, env)) {
		return {
			kind: "ask-address",
			current:
				remembered?.data === "database" ? remembered.serverUrl : undefined,
		};
	}
	if (remembered !== undefined) {
		return { kind: "open", choice: dataToOpen(remembered) };
	}
	if (askAgain || !localDatabaseExists) return { kind: "ask-mode" };
	return { kind: "open", choice: { data: "this-computer" } };
};
