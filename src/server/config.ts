import { resolve } from "node:path";
import { z } from "zod";
import { AllowedDomain, ReadablePath } from "./runners/confine.ts";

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
	PORT: z.coerce.number().int().min(1).max(65535).default(8787),
	PUPA_DATA_DIR: z.string().min(1).default("./data"),
	PUPA_HOST: z.string().trim().min(1).default("127.0.0.1"),
	PUPA_PUBLIC_URL: z
		.url({ protocol: /^https?$/ })
		.transform((url) => new URL(url))
		.optional(),
	PUPA_AGENT_ALLOW_READ: commaList.pipe(z.array(ReadablePath)),
	PUPA_AGENT_ALLOW_DOMAINS: commaList.pipe(z.array(AllowedDomain)),
});

export type Config = {
	port: number;
	dataDir: string;
	host: string;
	publicUrl: URL | undefined;
	agentAllowRead: string[];
	agentAllowDomains: string[];
};

export const loadConfig = (env: NodeJS.ProcessEnv): Config => {
	const parsed = Environment.parse(env);
	return {
		port: parsed.PORT,
		dataDir: resolve(parsed.PUPA_DATA_DIR),
		host: parsed.PUPA_HOST,
		publicUrl: parsed.PUPA_PUBLIC_URL,
		agentAllowRead: parsed.PUPA_AGENT_ALLOW_READ,
		agentAllowDomains: parsed.PUPA_AGENT_ALLOW_DOMAINS,
	};
};
