import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.ts";

const defaults = { port: 8787, dataDir: "./data", webDir: "./dist/web" };
const databaseUrl = "postgres://pupa:pupa@127.0.0.1:5432/pupa";

test("uses the host's defaults when the environment sets nothing but the database", () => {
	assert.deepEqual(loadConfig({ DATABASE_URL: databaseUrl }, defaults), {
		port: 8787,
		dataDir: resolve("./data"),
		webDir: resolve("./dist/web"),
		mode: {
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
			orgSignup: true,
			serverAgents: true,
		},
		isolation: {
			denyRead: [resolve("./data")],
			allowRead: [],
			allowDomains: [],
			allowEnv: [],
		},
	});
	assert.equal(
		loadConfig(
			{ DATABASE_URL: databaseUrl },
			{ port: 0, dataDir: "/tmp/pupa-user-data/data", webDir: "/tmp/pupa-web" },
		).port,
		0,
	);
});

test("lets the environment override every default", () => {
	assert.deepEqual(
		loadConfig(
			{
				PORT: "4100",
				DATABASE_URL: "postgresql://pupa:secret@db.example.com:5432/pupa",
				PUPA_DATA_DIR: "/tmp/pupa-elsewhere",
				PUPA_WEB_DIR: "/srv/pupa-web",
				PUPA_HOST: "0.0.0.0",
				PUPA_PUBLIC_URL: "https://pupa.example.com",
				PUPA_ORG_SIGNUP: "closed",
				PUPA_SERVER_AGENTS: "none",
				PUPA_AGENT_ALLOW_READ: "/opt/shared, ~/notes",
				PUPA_AGENT_ALLOW_DOMAINS: "registry.example.com,*.Example.org",
				PUPA_AGENT_ALLOW_ENV: "NPM_TOKEN",
			},
			{ port: 0, dataDir: "/tmp/pupa-user-data/data", webDir: "/tmp/pupa-web" },
		),
		{
			port: 4100,
			dataDir: "/tmp/pupa-elsewhere",
			webDir: "/srv/pupa-web",
			mode: {
				databaseUrl: "postgresql://pupa:secret@db.example.com:5432/pupa",
				host: "0.0.0.0",
				publicUrl: new URL("https://pupa.example.com"),
				orgSignup: false,
				serverAgents: false,
			},
			isolation: {
				denyRead: ["/tmp/pupa-elsewhere"],
				allowRead: ["/opt/shared", join(homedir(), "notes")],
				allowDomains: ["registry.example.com", "*.example.org"],
				allowEnv: ["NPM_TOKEN"],
			},
		},
	);
});

test("rejects an environment variable that runs code before the sandbox", () => {
	assert.throws(
		() =>
			loadConfig(
				{ DATABASE_URL: databaseUrl, PUPA_AGENT_ALLOW_ENV: "NODE_OPTIONS" },
				defaults,
			),
		{
			name: "ConfigError",
			message:
				"PUPA_AGENT_ALLOW_ENV must be names of environment variables, separated by commas, and not DATABASE_URL, NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable.",
		},
	);
	assert.throws(() =>
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_AGENT_ALLOW_ENV: "LD_PRELOAD" },
			defaults,
		),
	);
	assert.throws(() =>
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_AGENT_ALLOW_ENV: "DATABASE_URL" },
			defaults,
		),
	);
});

test("rejects a port the environment sets out of range", () => {
	assert.throws(() =>
		loadConfig({ DATABASE_URL: databaseUrl, PORT: "70000" }, defaults),
	);
	assert.throws(() =>
		loadConfig({ DATABASE_URL: databaseUrl, PORT: "http" }, defaults),
	);
});

test("rejects a missing or non-postgres DATABASE_URL", () => {
	const invalid = {
		name: "ConfigError",
		message: "DATABASE_URL must be a postgres:// or postgresql:// URL.",
	};
	assert.throws(() => loadConfig({}, defaults), invalid);
	assert.throws(() => loadConfig({ DATABASE_URL: "" }, defaults), invalid);
	assert.throws(
		() => loadConfig({ DATABASE_URL: "mysql://localhost/pupa" }, defaults),
		invalid,
	);
});

test("rejects a public URL that is not http or https, and a relative path to read", () => {
	assert.throws(() =>
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_PUBLIC_URL: "ftp://pupa.example.com" },
			defaults,
		),
	);
	assert.throws(() =>
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_AGENT_ALLOW_READ: "relative/dir" },
			defaults,
		),
	);
});

test("says which variable it rejects and what that variable must be", () => {
	assert.throws(
		() => loadConfig({ DATABASE_URL: databaseUrl, PORT: "http" }, defaults),
		{
			name: "ConfigError",
			message: "PORT must be a whole number from 1 to 65535.",
		},
	);
	assert.throws(
		() =>
			loadConfig(
				{
					DATABASE_URL: databaseUrl,
					PORT: "0",
					PUPA_AGENT_ALLOW_ENV: "NOT-A-NAME",
				},
				defaults,
			),
		{
			name: "ConfigError",
			message:
				"PORT must be a whole number from 1 to 65535. PUPA_AGENT_ALLOW_ENV must be names of environment variables, separated by commas, and not DATABASE_URL, NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable.",
		},
	);
});

test("parses PUPA_ROLE and S3 object store settings and rejects partial S3 config", () => {
	assert.equal(
		loadConfig({ DATABASE_URL: databaseUrl, PUPA_ROLE: "control" }, defaults)
			.mode.role,
		"control",
	);
	assert.equal(
		loadConfig({ DATABASE_URL: databaseUrl, PUPA_ROLE: "worker" }, defaults)
			.mode.role,
		"worker",
	);
	assert.throws(
		() =>
			loadConfig({ DATABASE_URL: databaseUrl, PUPA_ROLE: "gateway" }, defaults),
		{
			name: "ConfigError",
			message: "PUPA_ROLE must be all, control, or worker.",
		},
	);
	assert.throws(
		() =>
			loadConfig(
				{ DATABASE_URL: databaseUrl, PUPA_ORG_SIGNUP: "yes" },
				defaults,
			),
		{
			name: "ConfigError",
			message:
				"PUPA_ORG_SIGNUP must be open, so that anyone may sign up and start a team, or closed to take no sign-ups.",
		},
	);
	assert.equal(
		loadConfig({ DATABASE_URL: databaseUrl }, defaults).mode.serverAgents,
		true,
	);
	assert.equal(
		loadConfig({ DATABASE_URL: databaseUrl, PUPA_ROLE: "control" }, defaults)
			.mode.serverAgents,
		false,
	);
	assert.equal(
		loadConfig({ DATABASE_URL: databaseUrl, PUPA_ROLE: "worker" }, defaults)
			.mode.serverAgents,
		true,
	);
	assert.equal(
		loadConfig(
			{
				DATABASE_URL: databaseUrl,
				PUPA_ROLE: "control",
				PUPA_SERVER_AGENTS: "all",
			},
			defaults,
		).mode.serverAgents,
		true,
	);
	assert.equal(
		loadConfig(
			{
				DATABASE_URL: databaseUrl,
				PUPA_ROLE: "all",
				PUPA_SERVER_AGENTS: "none",
			},
			defaults,
		).mode.serverAgents,
		false,
	);
	assert.throws(
		() =>
			loadConfig(
				{ DATABASE_URL: databaseUrl, PUPA_SERVER_AGENTS: "some" },
				defaults,
			),
		{
			name: "ConfigError",
			message:
				"PUPA_SERVER_AGENTS must be all, so that team owners and admins may run server agents, or none to disable server agents.",
		},
	);

	assert.deepEqual(
		loadConfig(
			{
				DATABASE_URL: databaseUrl,
				PUPA_S3_ENDPOINT: "http://s3.internal:9000",
				PUPA_S3_PUBLIC_ENDPOINT: "https://objects.example.com",
				PUPA_S3_BUCKET: "pupa-blobs",
				PUPA_S3_ACCESS_KEY_ID: "ak",
				PUPA_S3_SECRET_ACCESS_KEY: "sk",
			},
			defaults,
		).mode.s3,
		{
			endpoint: "http://s3.internal:9000",
			publicEndpoint: "https://objects.example.com",
			bucket: "pupa-blobs",
			region: "us-east-1",
			accessKeyId: "ak",
			secretAccessKey: "sk",
		},
	);

	assert.throws(
		() =>
			loadConfig(
				{ DATABASE_URL: databaseUrl, PUPA_S3_BUCKET: "pupa-blobs" },
				defaults,
			),
		{
			name: "ConfigError",
			message:
				"PUPA_S3_ENDPOINT must be an http or https S3 endpoint URL. PUPA_S3_ACCESS_KEY_ID must be a non-empty S3 access key ID. PUPA_S3_SECRET_ACCESS_KEY must be a non-empty S3 secret access key.",
		},
	);
});

test("supports orthogonal Tailscale overlay config", () => {
	assert.equal(
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_TAILSCALE_MODE: "off" },
			defaults,
		).mode.tailscale,
		undefined,
	);
	assert.deepEqual(
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_TAILSCALE_MODE: "serve" },
			defaults,
		).mode.tailscale,
		{ mode: "serve", httpsPort: 443 },
	);
	assert.deepEqual(
		loadConfig(
			{
				DATABASE_URL: databaseUrl,
				PUPA_TAILSCALE_MODE: "serve",
				PUPA_TAILSCALE_HTTPS_PORT: "8443",
			},
			defaults,
		).mode.tailscale,
		{ mode: "serve", httpsPort: 8443 },
	);
	assert.deepEqual(
		loadConfig(
			{
				DATABASE_URL: databaseUrl,
				PUPA_TAILSCALE_MODE: "direct",
				PUPA_TAILSCALE_ALLOW_HTTP: "1",
				PUPA_TAILSCALE_PREFER_IPV6: "true",
			},
			defaults,
		).mode.tailscale,
		{ mode: "direct", allowTailnetHttp: true, preferIpv6: true },
	);
	assert.throws(
		() =>
			loadConfig(
				{ DATABASE_URL: databaseUrl, PUPA_TAILSCALE_MODE: "funnel" },
				defaults,
			),
		{
			name: "ConfigError",
			message: "PUPA_TAILSCALE_MODE must be off, serve, or direct.",
		},
	);
});

test("enforces Tailnet HTTPS-by-default and Quad100 rejection on PUPA_PUBLIC_URL and PUPA_S3_PUBLIC_ENDPOINT", () => {
	assert.equal(
		loadConfig(
			{
				DATABASE_URL: databaseUrl,
				PUPA_PUBLIC_URL: "https://pupa.tail1234.ts.net",
			},
			defaults,
		).mode.publicUrl?.href,
		"https://pupa.tail1234.ts.net/",
	);
	assert.equal(
		loadConfig(
			{
				DATABASE_URL: databaseUrl,
				PUPA_PUBLIC_URL: "http://pupa.example.com",
			},
			defaults,
		).mode.publicUrl?.href,
		"http://pupa.example.com/",
	);
	for (const tailnetHttp of [
		"http://pupa.tail1234.ts.net",
		"http://100.64.0.10:8787",
		"http://[fd7a:115c:a1e0::1]:8787",
	]) {
		assert.throws(
			() =>
				loadConfig(
					{ DATABASE_URL: databaseUrl, PUPA_PUBLIC_URL: tailnetHttp },
					defaults,
				),
			{ name: "ConfigError" },
		);
		assert.equal(
			loadConfig(
				{
					DATABASE_URL: databaseUrl,
					PUPA_PUBLIC_URL: tailnetHttp,
					PUPA_TAILSCALE_ALLOW_HTTP: "1",
				},
				defaults,
			).mode.publicUrl?.href,
			new URL(tailnetHttp).href,
		);
	}
	for (const quad100 of [
		"http://100.100.100.100:8787",
		"https://100.100.100.100",
	]) {
		assert.throws(
			() =>
				loadConfig(
					{
						DATABASE_URL: databaseUrl,
						PUPA_PUBLIC_URL: quad100,
						PUPA_TAILSCALE_ALLOW_HTTP: "1",
					},
					defaults,
				),
			{ name: "ConfigError" },
		);
	}
	const baseS3 = {
		DATABASE_URL: databaseUrl,
		PUPA_S3_ENDPOINT: "http://127.0.0.1:9000",
		PUPA_S3_BUCKET: "pupa-blobs",
		PUPA_S3_ACCESS_KEY_ID: "ak",
		PUPA_S3_SECRET_ACCESS_KEY: "sk",
	};
	assert.throws(
		() =>
			loadConfig(
				{ ...baseS3, PUPA_S3_PUBLIC_ENDPOINT: "http://100.64.0.2:9000" },
				defaults,
			),
		{ name: "ConfigError" },
	);
	assert.equal(
		loadConfig(
			{
				...baseS3,
				PUPA_S3_PUBLIC_ENDPOINT: "http://100.64.0.2:9000",
				PUPA_TAILSCALE_ALLOW_HTTP: "1",
			},
			defaults,
		).mode.s3?.publicEndpoint,
		"http://100.64.0.2:9000",
	);
	assert.equal(
		loadConfig(
			{
				...baseS3,
				PUPA_S3_PUBLIC_ENDPOINT: "https://s3.tail1234.ts.net",
			},
			defaults,
		).mode.s3?.publicEndpoint,
		"https://s3.tail1234.ts.net",
	);
	assert.throws(
		() =>
			loadConfig(
				{
					...baseS3,
					PUPA_S3_PUBLIC_ENDPOINT: "http://100.100.100.100:9000",
					PUPA_TAILSCALE_ALLOW_HTTP: "1",
				},
				defaults,
			),
		{ name: "ConfigError" },
	);
});

test("parses scalability pool, reconcile, shutdown drain, and signup rate-limit settings", () => {
	const parsed = loadConfig(
		{
			DATABASE_URL: databaseUrl,
			PUPA_PG_POOL_MAX: "12",
			PUPA_PG_STREAM_POOL_MAX: "3",
			PUPA_RECONCILE_INTERVAL_MS: "2500",
			PUPA_SHUTDOWN_DRAIN_MS: "8000",
			PUPA_SIGNUP_RATE_LIMIT: "15",
			PUPA_TRUST_PROXY: "1",
		},
		defaults,
	);
	assert.equal(parsed.mode.pgPoolMax, 12);
	assert.equal(parsed.mode.pgStreamPoolMax, 3);
	assert.equal(parsed.mode.reconcileIntervalMs, 2500);
	assert.equal(parsed.mode.shutdownDrainMs, 8000);
	assert.equal(parsed.mode.signupRateLimitPerHour, 15);
	assert.equal(parsed.mode.trustProxy, true);

	const disabled = loadConfig(
		{ DATABASE_URL: databaseUrl, PUPA_SIGNUP_RATE_LIMIT: "0" },
		defaults,
	);
	assert.equal(disabled.mode.signupRateLimitPerHour, 0);

	for (const env of [
		{ PUPA_PG_POOL_MAX: "0" },
		{ PUPA_PG_POOL_MAX: "250" },
		{ PUPA_PG_STREAM_POOL_MAX: "0" },
		{ PUPA_PG_STREAM_POOL_MAX: "50" },
		{ PUPA_RECONCILE_INTERVAL_MS: "49" },
		{ PUPA_RECONCILE_INTERVAL_MS: "90000" },
		{ PUPA_SHUTDOWN_DRAIN_MS: "-1" },
		{ PUPA_SHUTDOWN_DRAIN_MS: "120000" },
		{ PUPA_SIGNUP_RATE_LIMIT: "-1" },
		{ PUPA_SIGNUP_RATE_LIMIT: "abc" },
		{ PUPA_TRUST_PROXY: "yes" },
	]) {
		assert.throws(
			() => loadConfig({ DATABASE_URL: databaseUrl, ...env }, defaults),
			{ name: "ConfigError" },
		);
	}
});
