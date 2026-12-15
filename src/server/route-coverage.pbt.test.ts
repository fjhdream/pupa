import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import fc from "fast-check";
import { z } from "zod";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { defaultModel, Handle } from "../../packages/contract/src/events.ts";
import {
	ArtifactId,
	DeliveryId,
	ImageId,
	MachineId,
	MemberId,
	OrgId,
	RunId,
	UserId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import { machineApi } from "../../packages/contract/src/machine-api.ts";
import {
	type Action,
	type Caller,
	type Capability,
	inviteAction,
	may,
	mayInviteSomeone,
	type OrgRole,
	policy,
} from "../../packages/contract/src/orgs.ts";
import { pbtOptions } from "../../packages/contract/src/pbt.ts";
import {
	ClaudePermissionMode,
	unsandboxedStartupVariables,
	VariableName,
} from "../../packages/contract/src/permissions.ts";
import {
	type AnyRoute,
	fillPattern,
	type Method,
} from "../../packages/contract/src/route.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { InviteToken, webApi } from "../../packages/contract/src/web-api.ts";
import { Sha256 } from "../../packages/contract/src/workspaces.ts";
import {
	agentEnvironment,
	hiddenFromCommands,
} from "../runtime/runners/confine.ts";
import { createGuard, isMachinePath } from "./guard.ts";
import type { ServerMode } from "./mode.ts";
import { newToken } from "./modules/accounts/index.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import { readStoredEvent } from "./stored-event.ts";
import { startPupa } from "./testing.ts";

const startupForbiddenList = [...unsandboxedStartupVariables];
const allForbiddenLower = new Set<string>([
	"database_url",
	...startupForbiddenList,
]);

const randomizeCase = (word: string) =>
	fc
		.array(fc.boolean(), { minLength: word.length, maxLength: word.length })
		.map((flags) =>
			[...word]
				.map((ch, idx) => (flags[idx] ? ch.toUpperCase() : ch.toLowerCase()))
				.join(""),
		);

const firstChar = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
const restChar = `${firstChar}0123456789`;

const allowedEnvVarArb = fc
	.tuple(
		fc.constantFrom(...firstChar),
		fc.array(fc.constantFrom(...restChar), { minLength: 0, maxLength: 14 }),
	)
	.map(([head, tail]) => `${head}${tail.join("")}`)
	.filter((name) => !allForbiddenLower.has(name.toLowerCase()));

const dbUrlCaseArb = randomizeCase("DATABASE_URL");
const startupForbiddenCaseArb = fc
	.constantFrom(...startupForbiddenList)
	.chain(randomizeCase);
const wsArb = fc
	.array(fc.constantFrom(" ", "\t"), { minLength: 0, maxLength: 2 })
	.map((c) => c.join(""));
const nonEmptyWsArb = fc
	.array(fc.constantFrom(" ", "\t"), { minLength: 1, maxLength: 2 })
	.map((c) => c.join(""));

const interleave = <T>(
	base: readonly T[],
	inject: readonly T[],
	positions: readonly number[],
): T[] => {
	const out = [...base];
	for (let i = 0; i < inject.length; i += 1) {
		const item = inject[i];
		if (item === undefined) continue;
		const idx = out.length === 0 ? 0 : (positions[i] ?? 0) % (out.length + 1);
		out.splice(idx, 0, item);
	}
	return out;
};

const makeClaudeMemberJoined = (opts: {
	allowEnv: readonly string[];
	permissionMode: ClaudePermissionMode;
	allowRead: readonly string[];
	allowDomains: readonly string[];
	serverHost: boolean;
}) => ({
	kind: "member.joined",
	member: {
		id: MemberId.parse("mem_0000000000000001"),
		kind: "agent",
		handle: Handle.parse("bot"),
		displayName: "Bot",
		agent: {
			runner: "claude-code",
			model: defaultModel["claude-code"],
			host: opts.serverHost
				? { kind: "server" }
				: {
						kind: "machine",
						machineId: MachineId.parse("mch_0000000000000001"),
						machineName: "Box",
					},
			permissions: {
				permissionMode: opts.permissionMode,
				permissionPrompts: "none",
				allowRead: [...opts.allowRead],
				allowDomains: [...opts.allowDomains],
				allowEnv: [...opts.allowEnv],
			},
		},
	},
});

const validReadPathsArb = fc.uniqueArray(
	fc.constantFrom("/tmp/docs", "~/repo/src", "/var/data/spec.md", "~/notes"),
	{ minLength: 0, maxLength: 3 },
);
const validDomainsArb = fc.uniqueArray(
	fc.constantFrom("api.example.com", "*.pkg.dev", "registry.npmjs.org"),
	{ minLength: 0, maxLength: 3 },
);
const permModeArb = fc.constantFrom(...ClaudePermissionMode.options);

test("PBT: readStoredEvent strips every DATABASE_URL variant while preserving allowed env vars (6d023b8)", () => {
	fc.assert(
		fc.property(
			fc.array(allowedEnvVarArb, { minLength: 0, maxLength: 28 }),
			fc.array(dbUrlCaseArb, { minLength: 1, maxLength: 8 }),
			fc.array(fc.integer({ min: 0, max: 64 }), { minLength: 8, maxLength: 8 }),
			permModeArb,
			validReadPathsArb,
			validDomainsArb,
			fc.boolean(),
			(
				allowedVars,
				dbVariants,
				positions,
				permissionMode,
				allowRead,
				allowDomains,
				serverHost,
			) => {
				const payload = makeClaudeMemberJoined({
					allowEnv: interleave(allowedVars, dbVariants, positions),
					permissionMode,
					allowRead,
					allowDomains,
					serverHost,
				});
				const snapshotBefore = structuredClone(payload);

				const parsed = readStoredEvent(payload);
				assert.deepEqual(payload, snapshotBefore);
				assert.equal(parsed.kind, "member.joined");
				assert.equal(parsed.member.kind, "agent");
				assert.equal(parsed.member.agent.runner, "claude-code");

				const outEnv = parsed.member.agent.permissions.allowEnv;
				assert.equal(
					outEnv.some((n) => n.toUpperCase() === "DATABASE_URL"),
					false,
				);
				assert.deepEqual(outEnv, allowedVars);
				assert.deepEqual(readStoredEvent(parsed), parsed);
			},
		),
		pbtOptions("stored-event.strip-database-url", { runs: 150 }),
	);
});

test("PBT: readStoredEvent & VariableName reject every forbidden startup/loader env var (6d023b8)", () => {
	const paddedForbiddenEventEntryArb = fc.oneof(
		fc
			.tuple(wsArb, startupForbiddenCaseArb, wsArb)
			.map(([l, v, r]) => `${l}${v}${r}`),
		fc
			.tuple(nonEmptyWsArb, dbUrlCaseArb, wsArb)
			.map(([l, v, r]) => `${l}${v}${r}`),
		fc
			.tuple(wsArb, dbUrlCaseArb, nonEmptyWsArb)
			.map(([l, v, r]) => `${l}${v}${r}`),
	);

	fc.assert(
		fc.property(
			fc.array(allowedEnvVarArb, { minLength: 0, maxLength: 6 }),
			fc.array(dbUrlCaseArb, { minLength: 0, maxLength: 3 }),
			fc.array(paddedForbiddenEventEntryArb, { minLength: 1, maxLength: 3 }),
			fc.array(fc.integer({ min: 0, max: 32 }), { minLength: 6, maxLength: 6 }),
			permModeArb,
			(
				allowedVars,
				dbVariants,
				forbiddenEntries,
				positions,
				permissionMode,
			) => {
				const withDb = interleave(allowedVars, dbVariants, positions);
				const base = makeClaudeMemberJoined({
					allowEnv: withDb,
					permissionMode,
					allowRead: [],
					allowDomains: [],
					serverHost: true,
				});
				// Baseline without startup-forbidden entries must parse cleanly.
				assert.doesNotThrow(() => readStoredEvent(base));

				const poisoned = makeClaudeMemberJoined({
					allowEnv: interleave(withDb, forbiddenEntries, positions.slice(3)),
					permissionMode,
					allowRead: [],
					allowDomains: [],
					serverHost: true,
				});
				assert.throws(() => readStoredEvent(poisoned));
			},
		),
		pbtOptions("stored-event.reject-forbidden-startup-vars", { runs: 150 }),
	);

	const anyForbiddenArb = fc
		.tuple(wsArb, fc.oneof(dbUrlCaseArb, startupForbiddenCaseArb), wsArb)
		.map(([l, v, r]) => `${l}${v}${r}`);

	fc.assert(
		fc.property(
			anyForbiddenArb,
			fc.tuple(wsArb, allowedEnvVarArb, wsArb),
			(forbidden, [l, valid, r]) => {
				assert.equal(VariableName.safeParse(forbidden).success, false);
				const parsed = VariableName.safeParse(`${l}${valid}${r}`);
				assert.equal(parsed.success, true);
				if (parsed.success) assert.equal(parsed.data, valid);
			},
		),
		pbtOptions("permissions.variable-name-policy", { runs: 150 }),
	);
});

test("PBT: runtime confinement never exposes DATABASE_URL or PUPA_* env vars (6d023b8)", () => {
	const excluded = new Set([
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"http_proxy",
		"https_proxy",
		"PATH",
		"HOME",
		"USER",
		"SHELL",
		"TMPDIR",
		"GIT_CONFIG_GLOBAL",
		"npm_config_userconfig",
	]);
	const safeUserVarArb = allowedEnvVarArb.filter(
		(n) => !n.startsWith("PUPA_") && !n.startsWith("LC_") && !excluded.has(n),
	);
	const pupaVarArb = allowedEnvVarArb.map((s) => `PUPA_${s.toUpperCase()}`);

	fc.assert(
		fc.property(
			fc.uniqueArray(dbUrlCaseArb, { minLength: 1, maxLength: 3 }),
			fc.uniqueArray(pupaVarArb, { minLength: 1, maxLength: 3 }),
			fc.uniqueArray(safeUserVarArb, { minLength: 1, maxLength: 5 }),
			fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
			(dbKeys, pupaKeys, benignKeys, allowFlags) => {
				const env: NodeJS.ProcessEnv = {
					HTTP_PROXY: "http://proxy.local:8080",
					https_proxy: "http://proxy.local:8443",
				};
				for (const k of dbKeys) env[k] = "postgres://secret";
				for (const k of pupaKeys) env[k] = "internal-secret";
				for (const k of benignKeys) env[k] = "benign-val";

				const confined = agentEnvironment(env, "/tmp/pupa-pbt-scratch");
				for (const key of Object.keys(confined)) {
					assert.notEqual(key.toUpperCase(), "DATABASE_URL");
					assert.equal(key.startsWith("PUPA_"), false);
					assert.equal(key === "HTTP_PROXY" || key === "https_proxy", false);
				}

				const allowedBenign = benignKeys.filter((_, i) => allowFlags[i]);
				const hidden = new Set(
					hiddenFromCommands(env, [...dbKeys, ...allowedBenign]),
				);
				for (const k of dbKeys) assert.equal(hidden.has(k), true);
				for (const k of allowedBenign) assert.equal(hidden.has(k), false);
			},
		),
		pbtOptions("confine.never-expose-database-url", { runs: 150 }),
	);
});

const localServedWebRoutes = new Set<keyof typeof webApi>([
	"session",
	"deliveries",
	"createDelivery",
	"events",
	"addAgent",
	"agentReadiness",
	"messagePage",
	"stepPage",
	"postMessage",
	"uploadImage",
	"createImageUpload",
	"completeImageUpload",
	"image",
	"deleteImage",
	"promoteImage",
	"uploadArtifact",
	"downloadArtifact",
	"acceptArtifact",
	"updateWorkspacePolicy",
	"syncWorkspace",
	"patchContext",
	"cancelRun",
	"retryRun",
	"reconnectMachine",
	"machines",
	"revokeMachine",
	"updateMachineTailscaleBinding",
	"desktopReconnect",
	"reconnectDesktop",
	"orgs",
	"createOrg",
	"orgDeliveries",
	"createOrgDelivery",
	"orgMembers",
	"setOrgCapability",
]);

const sharedOnlyWebRoutes = new Set<keyof typeof webApi>([
	"setup",
	"login",
	"logout",
	"changePassword",
	"users",
	"resetPassword",
	"revokeMachinesOf",
	"createInvite",
	"invite",
	"signupWithInvite",
	"acceptInvite",
	"createMachine",
	"createOrgInvite",
	"orgInvite",
	"signupWithOrgInvite",
	"acceptOrgInvite",
	"signup",
]);

const validMethods = new Set<Method>(["GET", "POST", "PUT", "DELETE"]);
const normalizePattern = (pattern: string) => pattern.replace(/:(\w+)/g, ":*");
const b36 = fc.constantFrom(..."0123456789abcdefghijklmnopqrstuvwxyz");
const hex = fc.constantFrom(..."0123456789abcdef");
const b64 = fc.constantFrom(
	..."0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_",
);
const idArb = (prefix: string) =>
	fc
		.array(b36, { minLength: 16, maxLength: 16 })
		.map((c) => `${prefix}_${c.join("")}`);

const sampleBySchema = (schema: z.ZodType): fc.Arbitrary<string> => {
	if (schema === DeliveryId) return idArb("dlv");
	if (schema === UserId) return idArb("usr");
	if (schema === OrgId) return idArb("org");
	if (schema === MachineId) return idArb("mch");
	if (schema === RunId) return idArb("run");
	if (schema === ImageId) return idArb("img");
	if (schema === ArtifactId) return idArb("art");
	if (schema === WorkspaceId) return idArb("wsp");
	if (schema === WorkspaceSyncId) return idArb("wsy");
	if (schema === InviteToken) {
		return fc
			.array(b64, { minLength: 43, maxLength: 43 })
			.map((c) => `inv_${c.join("")}`);
	}
	if (schema === Sha256) {
		return fc
			.array(hex, { minLength: 64, maxLength: 64 })
			.map((c) => c.join(""));
	}
	throw new Error("Unrecognized route parameter schema");
};

const paramsArbFor = (
	route: AnyRoute,
): fc.Arbitrary<Record<string, string>> => {
	assert.ok(route.params instanceof z.ZodObject);
	const entries = Object.entries(route.params.shape) as [string, z.ZodType][];
	if (entries.length === 0) return fc.constant({});
	const shape: Record<string, fc.Arbitrary<string>> = {};
	for (const [name, schema] of entries) shape[name] = sampleBySchema(schema);
	return fc.record(shape);
};

test("PBT: webApi & machineApi route tables are collision-free, param-consistent, and guard-aligned (PR #72)", () => {
	const webEntries = Object.entries(webApi) as [
		keyof typeof webApi,
		AnyRoute,
	][];
	const machineEntries = Object.entries(machineApi) as [string, AnyRoute][];

	// Exhaustive disjoint partition of every webApi key for local vs shared mode.
	const webKeySet = new Set(webEntries.map(([name]) => name));
	for (const k of localServedWebRoutes) {
		assert.equal(sharedOnlyWebRoutes.has(k), false);
		assert.equal(webKeySet.has(k), true);
	}
	for (const k of sharedOnlyWebRoutes) assert.equal(webKeySet.has(k), true);
	const unclassified = [...webKeySet].filter(
		(k) => !localServedWebRoutes.has(k) && !sharedOnlyWebRoutes.has(k),
	);
	assert.deepEqual(unclassified, []);

	// Method, pattern syntax, param-schema bijection, access domain & zero collisions.
	const seenNormalized = new Map<string, string>();
	const allRoutes = [
		...webEntries.map(([name, route]) => ({
			table: "web" as const,
			name: String(name),
			route,
		})),
		...machineEntries.map(([name, route]) => ({
			table: "machine" as const,
			name,
			route,
		})),
	];

	for (const { table, name, route } of allRoutes) {
		assert.ok(validMethods.has(route.method));
		assert.ok(route.pattern.startsWith("/api/"));
		assert.equal(
			route.pattern.endsWith("/") || route.pattern.includes("//"),
			false,
		);
		assert.equal(isMachinePath(route.pattern), table === "machine");
		assert.ok(
			table === "web"
				? route.access === "public" || route.access === "session"
				: route.access === "machine",
		);

		const patternParams = [...route.pattern.matchAll(/:(\w+)/g)].map(
			(m) => m[1] ?? "",
		);
		assert.equal(new Set(patternParams).size, patternParams.length);
		assert.ok(route.params instanceof z.ZodObject);
		assert.deepEqual(
			[...patternParams].sort(),
			Object.keys(route.params.shape).sort(),
		);

		const normKey = `${route.method} ${normalizePattern(route.pattern)}`;
		const prior = seenNormalized.get(normKey);
		assert.equal(
			prior,
			undefined,
			`collision on ${normKey} between ${prior} and ${table}.${name}`,
		);
		seenNormalized.set(normKey, `${table}.${name}`);
	}

	// Randomized fillPattern + guard invariants across all routes.
	const guard = createGuard(undefined);
	const routeEntryArb = fc
		.constantFrom(...allRoutes)
		.chain((entry) =>
			paramsArbFor(entry.route).map((params) => ({ entry, params })),
		);
	fc.assert(
		fc.property(
			routeEntryArb,
			fc.constantFrom("127.0.0.1:8787", "localhost:3000"),
			fc.constantFrom("evil.example.com", "192.168.1.50:8787"),
			({ entry, params }, localHost, foreignHost) => {
				assert.equal(entry.route.params.safeParse(params).success, true);
				const concrete = fillPattern(entry.route.pattern, params);
				assert.equal(concrete.includes(":"), false);
				assert.equal(isMachinePath(concrete), entry.table === "machine");
				assert.match(
					concrete,
					new RegExp(`^${entry.route.pattern.replace(/:(\w+)/g, "[^/]+")}$`),
				);

				const ct =
					entry.route.method === "GET" ? undefined : "application/json";
				assert.equal(
					guard({
						method: entry.route.method,
						path: concrete,
						host: localHost,
						origin: undefined,
						contentType: ct,
					}),
					null,
				);
				assert.equal(
					guard({
						method: entry.route.method,
						path: concrete,
						host: foreignHost,
						origin: undefined,
						contentType: ct,
					})?.status,
					403,
				);
				assert.equal(
					guard({
						method: "HEAD",
						path: concrete,
						host: localHost,
						origin: undefined,
						contentType: undefined,
					})?.status,
					405,
				);
				if (entry.table === "web") {
					assert.equal(
						guard({
							method: entry.route.method,
							path: concrete,
							host: localHost,
							origin: `https://${foreignHost}`,
							contentType: ct,
						})?.status,
						403,
					);
				}
			},
		),
		pbtOptions("routes.structural-and-guard", { runs: 150 }),
	);
});

test("PBT: shared & local servers mount exact contract partitions and reject anonymous session calls (PR #72)", async (t: TestContext) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const dir = mkdtempSync(join(tmpdir(), "pupa-pbt-routes-"));
	const localMode: ServerMode = {
		kind: "local",
		person: { displayName: "Ana Lima" },
		entryKey: newToken.entry(),
		computer: {
			bindingDir: join(dir, "machine"),
			workspacesRoot: join(dir, "Pupa"),
			machineName: "Box",
			connect: async () => "stopped",
		},
	};
	const sqlite = await openSqliteStore(join(dir, "shared.sqlite"));
	const shared = await startPupa({
		dataDir: join(dir, "shared"),
		sharedStore: sqlite,
	});
	const local = await startPupa({
		dataDir: join(dir, "local"),
		mode: localMode,
	});
	try {
		const routeKey = (r: { method: string; path: string }) =>
			`${r.method} ${r.path}`;
		const mountedOf = (routes: readonly { method: string; path: string }[]) =>
			routes
				.filter((r) => r.method !== "ALL" && r.path.startsWith("/api/"))
				.map(routeKey)
				.sort();

		assert.deepEqual(
			mountedOf(shared.app.routes),
			[...Object.values(webApi), ...Object.values(machineApi)]
				.map((r) => routeKey({ method: r.method, path: r.pattern }))
				.sort(),
		);
		assert.deepEqual(
			mountedOf(local.app.routes),
			[
				...[...localServedWebRoutes].map((k) => webApi[k]),
				...Object.values(machineApi),
			]
				.map((r) => routeKey({ method: r.method, path: r.pattern }))
				.sort(),
		);

		const sessionRoutes = (
			Object.entries(webApi) as [keyof typeof webApi, AnyRoute][]
		).filter(([, r]) => r.access === "session");
		const sessionCallArb = fc
			.constantFrom(...sessionRoutes)
			.chain(([name, route]) =>
				fc.tuple(
					fc.constant(name),
					fc.constant(route),
					paramsArbFor(route),
					fc.constantFrom(
						undefined,
						"pupa_session=pss_forged_invalid_token",
						"other=1",
					),
				),
			);

		await fc.assert(
			fc.asyncProperty(
				sessionCallArb,
				async ([name, route, params, cookie]) => {
					const path = fillPattern(route.pattern, params);
					const headers: Record<string, string> = {
						[contractHeader]: contractVersion.web,
					};
					if (cookie !== undefined) headers.cookie = cookie;
					if (route.method !== "GET") {
						headers["content-type"] = "application/json";
					}
					const res = await shared.app.request(path, {
						method: route.method,
						headers,
						...(route.method === "GET" ? {} : { body: "{}" }),
					});
					assert.equal(
						res.status,
						401,
						`session route webApi.${name} (${route.method} ${path}) returned ${res.status}`,
					);
					assert.equal(
						ApiError.parse(await res.json()).error.code,
						"unauthenticated",
					);
				},
			),
			pbtOptions("routes.session-auth-gate", { runs: 150 }),
		);
	} finally {
		await local.close();
		await shared.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PBT: org policy table satisfies monotonicity, isolation, capability gating & invite coherence (PR #72)", () => {
	const roleLadder: readonly (OrgRole | null)[] = [
		null,
		"member",
		"admin",
		"owner",
	];
	const allActions = Object.keys(policy) as Action[];
	const orgMemberOnlyActions: readonly Action[] = [
		"listOrgDeliveries",
		"createOrgDelivery",
		"listOrgMembers",
		"inviteMemberOrAdmin",
		"inviteOrgOwner",
	];
	const platformOnlyActions: readonly Action[] = [
		"listAccounts",
		"resetPassword",
		"revokeMachinesOf",
		"setOrgCapability",
	];

	const callerArb: fc.Arbitrary<Caller> = fc.record({
		platform: fc.boolean(),
		role: fc.constantFrom<OrgRole | null>(null, "member", "admin", "owner"),
		capabilities: fc.constantFrom<readonly Capability[]>([], ["server_agents"]),
		selfServe: fc.boolean(),
	});

	fc.assert(
		fc.property(callerArb, fc.constantFrom(...allActions), (caller, action) => {
			const baseAllowed = may(action, caller);
			const idx = roleLadder.indexOf(caller.role);
			for (const higher of roleLadder.slice(idx + 1)) {
				if (baseAllowed) {
					assert.equal(may(action, { ...caller, role: higher }), true);
				}
			}
			if (baseAllowed) {
				assert.equal(may(action, { ...caller, platform: true }), true);
				assert.equal(
					may(action, { ...caller, capabilities: ["server_agents"] }),
					true,
				);
				assert.equal(may(action, { ...caller, selfServe: true }), true);
			}
			assert.equal(may("readEveryOrgDelivery", caller), false);
			if (caller.role === null) {
				for (const a of orgMemberOnlyActions) {
					assert.equal(may(a, caller), false);
				}
			}
			for (const a of platformOnlyActions) {
				assert.equal(may(a, caller), caller.platform);
			}
			if (!caller.platform && !caller.capabilities.includes("server_agents")) {
				assert.equal(may("runServerAgents", caller), false);
			}
			assert.equal(
				mayInviteSomeone(caller),
				may(inviteAction("owner"), caller) ||
					may(inviteAction("admin"), caller) ||
					may(inviteAction("member"), caller),
			);
			if (may(inviteAction("owner"), caller)) {
				assert.equal(may(inviteAction("admin"), caller), true);
			}
		}),
		pbtOptions("orgs.policy-invariants", { runs: 150 }),
	);
});
