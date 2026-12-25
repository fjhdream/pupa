import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { residentDir } from "../machine/resident.ts";
import { savedTokenDir } from "../machine/saved-token.ts";
import {
	AllowedDomain,
	type Isolation,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";
import { parseServerUrl, type ServerAddress } from "./server-url.ts";

const defaultCloudOrigin = "https://app.pupa-ai.com";
const preferences = "data-choice.json";

const savedServer = z.object({ serverUrl: z.string().optional() });

function readServerAddress(userData: string): ServerAddress {
	try {
		const raw = readFileSync(join(userData, preferences), "utf8");
		const { serverUrl } = savedServer.parse(JSON.parse(raw));
		return parseServerUrl(serverUrl ?? defaultCloudOrigin);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return parseServerUrl(defaultCloudOrigin);
		}
		return {
			ok: false,
			messages: [
				"无法读取保存的服务地址，请重新填写。",
				"Could not read the saved server address. Enter it again.",
			],
		};
	}
}

export function saveServerAddress(userData: string, serverUrl: string) {
	const file = join(userData, preferences);
	const temporary = `${file}.tmp`;
	writeFileSync(temporary, `${JSON.stringify({ serverUrl })}\n`, {
		mode: 0o600,
	});
	renameSync(temporary, file);
}

const bundledWeb = fileURLToPath(new URL("../../dist/web", import.meta.url));

const commaList = z
	.string()
	.default("")
	.transform((list) =>
		list
			.split(",")
			.map((item) => item.trim())
			.filter((item) => item !== ""),
	);

const DesktopEnvironment = z.object({
	PUPA_DATA_DIR: z.string().min(1).optional(),
	PUPA_AGENT_ALLOW_READ: commaList.pipe(z.array(ReadablePath)),
	PUPA_AGENT_ALLOW_DOMAINS: commaList.pipe(z.array(AllowedDomain)),
	PUPA_AGENT_ALLOW_ENV: commaList.pipe(z.array(VariableName)),
});

export interface DesktopConfig {
	server: ServerAddress;
	webDir: string;
	isolation: Isolation;
}

export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): DesktopConfig => {
	const parsed = DesktopEnvironment.parse(env);
	return {
		server: readServerAddress(userData),
		webDir: resolve(bundledWeb),
		isolation: {
			denyRead: [
				userData,
				savedTokenDir(),
				residentDir(),
				...(parsed.PUPA_DATA_DIR ? [resolve(parsed.PUPA_DATA_DIR)] : []),
			],
			allowRead: parsed.PUPA_AGENT_ALLOW_READ,
			allowDomains: parsed.PUPA_AGENT_ALLOW_DOMAINS,
			allowEnv: parsed.PUPA_AGENT_ALLOW_ENV,
		},
	};
};
