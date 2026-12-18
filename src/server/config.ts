import { resolve } from "node:path";
import { z } from "zod";
import { evaluateTailnetUrlPolicy } from "../runtime/loopback.ts";
import {
	AllowedDomain,
	type Isolation,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";
import type { TailscaleOverlayConfig } from "./mode.ts";
import type { S3ObjectStoreOptions } from "./modules/images/index.ts";
import type { CoordinatorRole } from "./modules/runs/index.ts";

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

const httpUrlString = z
	.url({ protocol: /^https?$/ })
	.transform((url) => url.trim());

const common = {
	PORT: z.coerce.number().int().min(1).max(65535).optional(),
	PUPA_DATA_DIR: z.string().min(1).optional(),
	PUPA_WEB_DIR: z.string().min(1).optional(),
	PUPA_AGENT_ALLOW_READ: commaList.pipe(z.array(ReadablePath)),
	PUPA_AGENT_ALLOW_DOMAINS: commaList.pipe(z.array(AllowedDomain)),
	PUPA_AGENT_ALLOW_ENV: commaList.pipe(z.array(VariableName)),
	PUPA_TAILSCALE_MODE: z.enum(["off", "serve", "direct"]).optional(),
	PUPA_TAILSCALE_HTTPS_PORT: z.coerce
		.number()
		.int()
		.min(1)
		.max(65535)
		.optional(),
	PUPA_TAILSCALE_ALLOW_HTTP: z.enum(["1", "true", "0", "false"]).optional(),
	PUPA_TAILSCALE_PREFER_IPV6: z.enum(["1", "true", "0", "false"]).optional(),
};

const Environment = z.object({
	...common,
	DATABASE_URL: postgresUrl,
	PUPA_HOST: z.string().trim().min(1).default("127.0.0.1"),
	PUPA_PUBLIC_URL: z
		.url({ protocol: /^https?$/ })
		.transform((url) => new URL(url))
		.optional(),
	PUPA_ROLE: z.enum(["all", "control", "worker"]).optional(),
	PUPA_ORG_SIGNUP: z.enum(["open", "closed"]).optional(),
	PUPA_SERVER_AGENTS: z.enum(["all", "none"]).optional(),
	PUPA_S3_ENDPOINT: httpUrlString.optional(),
	PUPA_S3_PUBLIC_ENDPOINT: httpUrlString.optional(),
	PUPA_S3_BUCKET: z.string().trim().min(1).optional(),
	PUPA_S3_REGION: z.string().trim().min(1).optional(),
	PUPA_S3_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
	PUPA_S3_SECRET_ACCESS_KEY: z.string().trim().min(1).optional(),
	PUPA_PG_POOL_MAX: z.coerce.number().int().min(1).max(100).optional(),
	PUPA_PG_STREAM_POOL_MAX: z.coerce.number().int().min(1).max(20).optional(),
	PUPA_RECONCILE_INTERVAL_MS: z.coerce
		.number()
		.int()
		.min(50)
		.max(60_000)
		.optional(),
	PUPA_SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).max(60_000).optional(),
	PUPA_SIGNUP_RATE_LIMIT: z.coerce.number().int().min(0).max(10_000).optional(),
	PUPA_TRUST_PROXY: z.enum(["1", "true", "0", "false"]).optional(),
});

const expected = {
	PORT: "a whole number from 1 to 65535",
	DATABASE_URL: "a postgres:// or postgresql:// URL",
	PUPA_DATA_DIR: "a path that is not empty",
	PUPA_WEB_DIR: "a path that is not empty",
	PUPA_HOST: "an address to listen on, such as 127.0.0.1 or 0.0.0.0",
	PUPA_PUBLIC_URL: "an http or https address, such as https://pupa.example.com",
	PUPA_ROLE: "all, control, or worker",
	PUPA_ORG_SIGNUP:
		"open, so that anyone may sign up and start a team, or closed to take no sign-ups",
	PUPA_SERVER_AGENTS:
		"all, so that team owners and admins may run server agents, or none to disable server agents",
	PUPA_S3_ENDPOINT: "an http or https S3 endpoint URL",
	PUPA_S3_PUBLIC_ENDPOINT: "an http or https S3 endpoint URL",
	PUPA_S3_BUCKET: "a non-empty S3 bucket name",
	PUPA_S3_REGION: "a non-empty S3 region name, such as us-east-1",
	PUPA_S3_ACCESS_KEY_ID: "a non-empty S3 access key ID",
	PUPA_S3_SECRET_ACCESS_KEY: "a non-empty S3 secret access key",
	PUPA_PG_POOL_MAX: "a whole number from 1 to 100",
	PUPA_PG_STREAM_POOL_MAX: "a whole number from 1 to 20",
	PUPA_RECONCILE_INTERVAL_MS: "a whole number from 50 to 60000",
	PUPA_SHUTDOWN_DRAIN_MS: "a whole number from 0 to 60000",
	PUPA_SIGNUP_RATE_LIMIT: "a whole number from 0 to 10000",
	PUPA_TRUST_PROXY: "1, true, 0, or false",
	PUPA_AGENT_ALLOW_READ:
		"absolute paths, or paths that start with ~/, separated by commas",
	PUPA_AGENT_ALLOW_DOMAINS:
		"host names such as registry.example.com or *.example.com, separated by commas",
	PUPA_AGENT_ALLOW_ENV:
		"names of environment variables, separated by commas, and not DATABASE_URL, NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable",
	PUPA_TAILSCALE_MODE: "off, serve, or direct",
	PUPA_TAILSCALE_HTTPS_PORT: "a whole number from 1 to 65535",
	PUPA_TAILSCALE_ALLOW_HTTP: "1, true, 0, or false",
	PUPA_TAILSCALE_PREFER_IPV6: "1, true, 0, or false",
} satisfies Record<keyof z.infer<typeof Environment>, string>;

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

export type ServerConfig = Common & {
	mode: {
		databaseUrl: string;
		host: string;
		publicUrl: URL | undefined;
		role?: CoordinatorRole;
		s3?: S3ObjectStoreOptions;
		orgSignup: boolean;
		serverAgents: boolean;
		pgPoolMax?: number;
		pgStreamPoolMax?: number;
		reconcileIntervalMs?: number;
		shutdownDrainMs?: number;
		signupRateLimitPerHour?: number;
		trustProxy?: boolean;
		tailscale?: TailscaleOverlayConfig;
	};
};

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

const parseS3Options = (
	parsed: z.output<typeof Environment>,
): S3ObjectStoreOptions | undefined => {
	const anySet =
		parsed.PUPA_S3_ENDPOINT !== undefined ||
		parsed.PUPA_S3_PUBLIC_ENDPOINT !== undefined ||
		parsed.PUPA_S3_BUCKET !== undefined ||
		parsed.PUPA_S3_REGION !== undefined ||
		parsed.PUPA_S3_ACCESS_KEY_ID !== undefined ||
		parsed.PUPA_S3_SECRET_ACCESS_KEY !== undefined;
	if (!anySet) return undefined;
	const missing: string[] = [];
	if (parsed.PUPA_S3_ENDPOINT === undefined) {
		missing.push(`PUPA_S3_ENDPOINT must be ${expected.PUPA_S3_ENDPOINT}.`);
	}
	if (parsed.PUPA_S3_BUCKET === undefined) {
		missing.push(`PUPA_S3_BUCKET must be ${expected.PUPA_S3_BUCKET}.`);
	}
	if (parsed.PUPA_S3_ACCESS_KEY_ID === undefined) {
		missing.push(
			`PUPA_S3_ACCESS_KEY_ID must be ${expected.PUPA_S3_ACCESS_KEY_ID}.`,
		);
	}
	if (parsed.PUPA_S3_SECRET_ACCESS_KEY === undefined) {
		missing.push(
			`PUPA_S3_SECRET_ACCESS_KEY must be ${expected.PUPA_S3_SECRET_ACCESS_KEY}.`,
		);
	}
	if (missing.length > 0) throw new ConfigError(missing.join(" "));
	return {
		endpoint: parsed.PUPA_S3_ENDPOINT ?? "",
		...(parsed.PUPA_S3_PUBLIC_ENDPOINT === undefined
			? {}
			: { publicEndpoint: parsed.PUPA_S3_PUBLIC_ENDPOINT }),
		bucket: parsed.PUPA_S3_BUCKET ?? "",
		region: parsed.PUPA_S3_REGION ?? "us-east-1",
		accessKeyId: parsed.PUPA_S3_ACCESS_KEY_ID ?? "",
		secretAccessKey: parsed.PUPA_S3_SECRET_ACCESS_KEY ?? "",
	};
};

const parseEnvBoolean = (
	value: "1" | "true" | "0" | "false" | undefined,
): boolean => value === "1" || value === "true";

const parseTailscaleConfig = (
	parsed: z.output<z.ZodObject<typeof common>>,
): TailscaleOverlayConfig | undefined => {
	const mode = parsed.PUPA_TAILSCALE_MODE;
	if (mode === undefined || mode === "off") return undefined;
	if (mode === "serve") {
		return {
			mode: "serve",
			httpsPort: parsed.PUPA_TAILSCALE_HTTPS_PORT ?? 443,
		};
	}
	return {
		mode: "direct",
		allowTailnetHttp: parseEnvBoolean(parsed.PUPA_TAILSCALE_ALLOW_HTTP),
		preferIpv6: parseEnvBoolean(parsed.PUPA_TAILSCALE_PREFER_IPV6),
	};
};

const validateTailnetUrl = (
	varName: "PUPA_PUBLIC_URL" | "PUPA_S3_PUBLIC_ENDPOINT",
	url: URL,
	allowTailnetHttp: boolean,
): void => {
	const verdict = evaluateTailnetUrlPolicy(url, { allowTailnetHttp });
	if (verdict.allowed) return;
	if (verdict.reason === "quad100_forbidden") {
		throw new ConfigError(
			`${varName} must not use Tailscale's Quad100 address (100.100.100.100).`,
		);
	}
	throw new ConfigError(
		`${varName} must use https:// for Tailnet hosts, or set PUPA_TAILSCALE_ALLOW_HTTP=1 to allow WireGuard-only http://.`,
	);
};

export function loadConfig(
	env: NodeJS.ProcessEnv,
	defaults: Defaults,
): ServerConfig {
	const parsed = parse(Environment, expected, env);
	const allowTailnetHttp = parseEnvBoolean(parsed.PUPA_TAILSCALE_ALLOW_HTTP);
	if (parsed.PUPA_PUBLIC_URL !== undefined) {
		validateTailnetUrl(
			"PUPA_PUBLIC_URL",
			parsed.PUPA_PUBLIC_URL,
			allowTailnetHttp,
		);
	}
	if (parsed.PUPA_S3_PUBLIC_ENDPOINT !== undefined) {
		validateTailnetUrl(
			"PUPA_S3_PUBLIC_ENDPOINT",
			new URL(parsed.PUPA_S3_PUBLIC_ENDPOINT),
			allowTailnetHttp,
		);
	}
	const s3 = parseS3Options(parsed);
	const tailscale = parseTailscaleConfig(parsed);
	return {
		...commonOf(parsed, defaults),
		mode: {
			databaseUrl: parsed.DATABASE_URL,
			host: parsed.PUPA_HOST,
			publicUrl: parsed.PUPA_PUBLIC_URL,
			...(parsed.PUPA_ROLE === undefined ? {} : { role: parsed.PUPA_ROLE }),
			...(s3 === undefined ? {} : { s3 }),
			orgSignup: parsed.PUPA_ORG_SIGNUP !== "closed",
			serverAgents:
				parsed.PUPA_SERVER_AGENTS === "all"
					? true
					: parsed.PUPA_SERVER_AGENTS === "none"
						? false
						: parsed.PUPA_ROLE !== "control",
			...(parsed.PUPA_PG_POOL_MAX === undefined
				? {}
				: { pgPoolMax: parsed.PUPA_PG_POOL_MAX }),
			...(parsed.PUPA_PG_STREAM_POOL_MAX === undefined
				? {}
				: { pgStreamPoolMax: parsed.PUPA_PG_STREAM_POOL_MAX }),
			...(parsed.PUPA_RECONCILE_INTERVAL_MS === undefined
				? {}
				: { reconcileIntervalMs: parsed.PUPA_RECONCILE_INTERVAL_MS }),
			...(parsed.PUPA_SHUTDOWN_DRAIN_MS === undefined
				? {}
				: { shutdownDrainMs: parsed.PUPA_SHUTDOWN_DRAIN_MS }),
			...(parsed.PUPA_SIGNUP_RATE_LIMIT === undefined
				? {}
				: { signupRateLimitPerHour: parsed.PUPA_SIGNUP_RATE_LIMIT }),
			...(parsed.PUPA_TRUST_PROXY === undefined
				? {}
				: { trustProxy: parseEnvBoolean(parsed.PUPA_TRUST_PROXY) }),
			...(tailscale === undefined ? {} : { tailscale }),
		},
	};
}
