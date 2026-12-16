import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	AllowedDomain,
	type Isolation,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";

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
	dataDir: string;
	webDir: string;
	isolation: Isolation;
}

export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): DesktopConfig => {
	const parsed = DesktopEnvironment.parse(env);
	const dataDir = resolve(parsed.PUPA_DATA_DIR ?? join(userData, "data"));
	return {
		dataDir,
		webDir: resolve(bundledWeb),
		isolation: {
			denyRead: [dataDir],
			allowRead: parsed.PUPA_AGENT_ALLOW_READ,
			allowDomains: parsed.PUPA_AGENT_ALLOW_DOMAINS,
			allowEnv: parsed.PUPA_AGENT_ALLOW_ENV,
		},
	};
};
