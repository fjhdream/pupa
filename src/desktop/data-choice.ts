import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { t } from "./language.ts";
import { parseServerUrl } from "./server-url.ts";

// Keep legacy "this-computer" and "database" values readable as tombstones so
// profiles upgraded from older desktop builds cleanly prompt for a mode or server.
const StoredData = z.enum(["this-computer", "database", "server", "tailnet"]);

export type OpenChoice =
	| {
			data: "server";
			serverUrl: string;
	  }
	| {
			data: "tailnet";
	  };

export interface RememberedChoice {
	data: z.infer<typeof StoredData>;
	serverUrl?: string;
}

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
				? undefined
				: { data: "server", serverUrl };
		}
		if (parsed.data === "tailnet") {
			return serverUrl === undefined
				? { data: "tailnet" }
				: { data: "tailnet", serverUrl };
		}
		return serverUrl === undefined
			? { data: parsed.data }
			: { data: parsed.data, serverUrl };
	} catch {
		return undefined;
	}
};

export const rememberChoice = (file: string, choice: OpenChoice) => {
	if (choice.data === "tailnet") {
		writeFileSync(file, `${JSON.stringify({ data: "tailnet" })}\n`);
		return;
	}
	const serverUrl = originOf(choice.serverUrl);
	if (serverUrl === undefined) {
		throw new Error(t("填写 Pupa 的地址。", "Enter the Pupa server address."));
	}
	writeFileSync(file, `${JSON.stringify({ data: "server", serverUrl })}\n`);
};

export const asksForServerAddress = (
	remembered: RememberedChoice | undefined,
	env: NodeJS.ProcessEnv = {},
): boolean =>
	remembered?.data === "database" ||
	(remembered === undefined && (env.DATABASE_URL ?? "").trim() !== "");

export type Startup =
	| { kind: "ask-mode" }
	| { kind: "ask-address"; current: string | undefined }
	| { kind: "open"; choice: OpenChoice };

export const startupChoice = (
	remembered: RememberedChoice | undefined,
	env: NodeJS.ProcessEnv = {},
	askAgain = false,
): Startup => {
	if (asksForServerAddress(remembered, env)) {
		return {
			kind: "ask-address",
			current:
				remembered?.data === "database" ? remembered.serverUrl : undefined,
		};
	}
	if (!askAgain && remembered?.data === "tailnet") {
		return {
			kind: "open",
			choice: { data: "tailnet" },
		};
	}
	if (
		!askAgain &&
		remembered?.data === "server" &&
		remembered.serverUrl !== undefined
	) {
		return {
			kind: "open",
			choice: { data: "server", serverUrl: remembered.serverUrl },
		};
	}
	return { kind: "ask-mode" };
};
