import { resolve } from "node:path";
import { z } from "zod";
import {
	AllowedDomain,
	type Isolation,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";

const commaList = z
	.string()
	.default("")
	.transform((list) =>
		list
			.split(",")
			.map((item) => item.trim())
			.filter((item) => item !== ""),
	);

const postgresUrl = z
	.string()
	.trim()
	.min(1)
	.refine(
		(value) => /^postgres(ql)?:\/\//i.test(value),
		"a postgres:// or postgresql:// URL",
	);

const Environment = z.object({
	PORT: z.coerce.number().int().min(1).max(65535).optional(),
	DATABASE_URL: postgresUrl,
	PUPA_DATA_DIR: z.string().min(1).optional(),
	PUPA_WEB_DIR: z.string().min(1).optional(),
	PUPA_HOST: z.string().trim().min(1).default("127.0.0.1"),
	PUPA_PUBLIC_URL: z
		.url({ protocol: /^https?$/ })
		.transform((url) => new URL(url))
		.optional(),
	PUPA_AGENT_ALLOW_READ: commaList.pipe(z.array(ReadablePath)),
	PUPA_AGENT_ALLOW_DOMAINS: commaList.pipe(z.array(AllowedDomain)),
	PUPA_AGENT_ALLOW_ENV: commaList.pipe(z.array(VariableName)),
});

const expected = {
	PORT: "a whole number from 1 to 65535",
	DATABASE_URL: "a postgres:// or postgresql:// URL",
	PUPA_DATA_DIR: "a path that is not empty",
	PUPA_WEB_DIR: "a path that is not empty",
	PUPA_HOST: "an address to listen on, such as 127.0.0.1 or 0.0.0.0",
	PUPA_PUBLIC_URL: "an http or https address, such as https://pupa.example.com",
	PUPA_AGENT_ALLOW_READ:
		"absolute paths, or paths that start with ~/, separated by commas",
	PUPA_AGENT_ALLOW_DOMAINS:
		"host names such as registry.example.com or *.example.com, separated by commas",
	PUPA_AGENT_ALLOW_ENV:
		"names of environment variables, separated by commas, and not NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable",
} satisfies Record<keyof z.infer<typeof Environment>, string>;

export class ConfigError extends Error {
	override name = "ConfigError";
}

export type Config = {
	port: number;
	dataDir: string;
	webDir: string;
	databaseUrl: string;
	host: string;
	publicUrl: URL | undefined;
	isolation: Isolation;
};

export const loadConfig = (
	env: NodeJS.ProcessEnv,
	defaults: { port: number; dataDir: string; webDir: string },
): Config => {
	const parsed = Environment.safeParse(env);
	if (!parsed.success) {
		const rejected = Object.entries(expected).filter(([name]) =>
			parsed.error.issues.some((issue) => issue.path[0] === name),
		);
		throw new ConfigError(
			rejected.map(([name, rule]) => `${name} must be ${rule}.`).join(" "),
		);
	}
	const dataDir = resolve(parsed.data.PUPA_DATA_DIR ?? defaults.dataDir);
	return {
		port: parsed.data.PORT ?? defaults.port,
		dataDir,
		webDir: resolve(parsed.data.PUPA_WEB_DIR ?? defaults.webDir),
		databaseUrl: parsed.data.DATABASE_URL,
		host: parsed.data.PUPA_HOST,
		publicUrl: parsed.data.PUPA_PUBLIC_URL,
		isolation: {
			denyRead: [dataDir],
			allowRead: parsed.data.PUPA_AGENT_ALLOW_READ,
			allowDomains: parsed.data.PUPA_AGENT_ALLOW_DOMAINS,
			allowEnv: parsed.data.PUPA_AGENT_ALLOW_ENV,
		},
	};
};
