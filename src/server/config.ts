import { resolve } from "node:path";
import { z } from "zod";
import { isLoopbackHostname } from "../runtime/loopback.ts";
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

const common = {
	PORT: z.coerce.number().int().min(1).max(65535).optional(),
	PUPA_DATA_DIR: z.string().min(1).optional(),
	PUPA_WEB_DIR: z.string().min(1).optional(),
	PUPA_AGENT_ALLOW_READ: commaList.pipe(z.array(ReadablePath)),
	PUPA_AGENT_ALLOW_DOMAINS: commaList.pipe(z.array(AllowedDomain)),
	PUPA_AGENT_ALLOW_ENV: commaList.pipe(z.array(VariableName)),
};

const SharedEnvironment = z.object({
	...common,
	DATABASE_URL: postgresUrl,
	PUPA_HOST: z.string().trim().min(1).default("127.0.0.1"),
	PUPA_PUBLIC_URL: z
		.url({ protocol: /^https?$/ })
		.transform((url) => new URL(url))
		.optional(),
});

// A local server keeps its own database and answers only this computer, so
// it refuses the settings that would point it elsewhere. A blank value
// counts as unset.
const unset = z.string().trim().max(0).optional();
const LocalEnvironment = z.object({
	...common,
	DATABASE_URL: unset,
	PUPA_HOST: z
		.string()
		.trim()
		.refine((host) => host === "" || isLoopbackHostname(host))
		.optional(),
	PUPA_PUBLIC_URL: unset,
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
		"names of environment variables, separated by commas, and not DATABASE_URL, NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable",
} satisfies Record<keyof z.infer<typeof SharedEnvironment>, string>;

const expectedLocally = {
	...expected,
	DATABASE_URL:
		"unset, because local mode keeps its own database on this computer",
	PUPA_HOST:
		"unset or a loopback address such as 127.0.0.1, because local mode serves only this computer",
	PUPA_PUBLIC_URL: "unset, because local mode serves only this computer",
} satisfies Record<keyof z.infer<typeof LocalEnvironment>, string>;

export class ConfigError extends Error {
	override name = "ConfigError";
}

type Defaults = { port: number; dataDir: string; webDir: string };

type Common = {
	port: number;
	dataDir: string;
	webDir: string;
	isolation: Isolation;
};

export type SharedConfig = Common & {
	mode: {
		kind: "shared";
		databaseUrl: string;
		host: string;
		publicUrl: URL | undefined;
	};
};

export type LocalConfig = Common & { mode: { kind: "local" } };

const parse = <Schema extends z.ZodType>(
	schema: Schema,
	rules: Readonly<Record<string, string>>,
	env: NodeJS.ProcessEnv,
	advice = "",
): z.output<Schema> => {
	const parsed = schema.safeParse(env);
	if (parsed.success) return parsed.data;
	const rejected = Object.entries(rules).filter(([name]) =>
		parsed.error.issues.some((issue) => issue.path[0] === name),
	);
	throw new ConfigError(
		[...rejected.map(([name, rule]) => `${name} must be ${rule}.`), advice]
			.filter((sentence) => sentence !== "")
			.join(" "),
	);
};

const commonOf = (
	parsed: z.output<z.ZodObject<typeof common>>,
	defaults: Defaults,
): Common => {
	const dataDir = resolve(parsed.PUPA_DATA_DIR ?? defaults.dataDir);
	return {
		port: parsed.PORT ?? defaults.port,
		dataDir,
		webDir: resolve(parsed.PUPA_WEB_DIR ?? defaults.webDir),
		isolation: {
			denyRead: [dataDir],
			allowRead: parsed.PUPA_AGENT_ALLOW_READ,
			allowDomains: parsed.PUPA_AGENT_ALLOW_DOMAINS,
			allowEnv: parsed.PUPA_AGENT_ALLOW_ENV,
		},
	};
};

export function loadConfig(
	env: NodeJS.ProcessEnv,
	defaults: Defaults,
	mode: "shared",
): SharedConfig;
export function loadConfig(
	env: NodeJS.ProcessEnv,
	defaults: Defaults,
	mode: "local",
): LocalConfig;
export function loadConfig(
	env: NodeJS.ProcessEnv,
	defaults: Defaults,
	mode: "shared" | "local",
): SharedConfig | LocalConfig {
	if (mode === "local") {
		const parsed = parse(LocalEnvironment, expectedLocally, env);
		return { ...commonOf(parsed, defaults), mode: { kind: "local" } };
	}
	const parsed = parse(
		SharedEnvironment,
		expected,
		env,
		(env.DATABASE_URL ?? "").trim() === ""
			? "Without one, pnpm local runs Pupa on this computer alone."
			: "",
	);
	return {
		...commonOf(parsed, defaults),
		mode: {
			kind: "shared",
			databaseUrl: parsed.DATABASE_URL,
			host: parsed.PUPA_HOST,
			publicUrl: parsed.PUPA_PUBLIC_URL,
		},
	};
}
