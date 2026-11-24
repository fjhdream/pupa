import { resolve } from "node:path";
import { z } from "zod";
import {
	AllowedDomain,
	type Isolation,
	ReadablePath,
	VariableName,
} from "./runners/confine.ts";

const commaList = z
	.string()
	.default("")
	.transform((list) =>
		list
			.split(",")
			.map((item) => item.trim())
			.filter((item) => item !== ""),
	);

const Environment = z.object({
	PORT: z.coerce.number().int().min(1).max(65535).optional(),
	PUPA_DATA_DIR: z.string().min(1).optional(),
	PUPA_HOST: z.string().trim().min(1).default("127.0.0.1"),
	PUPA_PUBLIC_URL: z
		.url({ protocol: /^https?$/ })
		.transform((url) => new URL(url))
		.optional(),
	PUPA_AGENT_ALLOW_READ: commaList.pipe(z.array(ReadablePath)),
	PUPA_AGENT_ALLOW_DOMAINS: commaList.pipe(z.array(AllowedDomain)),
	PUPA_AGENT_ALLOW_ENV: commaList.pipe(z.array(VariableName)),
});

export type Config = {
	port: number;
	dataDir: string;
	host: string;
	publicUrl: URL | undefined;
	isolation: Isolation;
};

export const loadConfig = (
	env: NodeJS.ProcessEnv,
	defaults: { port: number; dataDir: string },
): Config => {
	const parsed = Environment.parse(env);
	const dataDir = resolve(parsed.PUPA_DATA_DIR ?? defaults.dataDir);
	return {
		port: parsed.PORT ?? defaults.port,
		dataDir,
		host: parsed.PUPA_HOST,
		publicUrl: parsed.PUPA_PUBLIC_URL,
		isolation: {
			denyRead: [dataDir],
			allowRead: parsed.PUPA_AGENT_ALLOW_READ,
			allowDomains: parsed.PUPA_AGENT_ALLOW_DOMAINS,
			allowEnv: parsed.PUPA_AGENT_ALLOW_ENV,
		},
	};
};
