import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { z } from "zod";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { newId, type WorkspaceId } from "../../packages/contract/src/ids.ts";
import {
	type MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	CreatedMachine,
	Machine,
	MachineList,
	paths,
} from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	createUntrustedLoopbackPeerResolver,
	type PeerIdentityResolver,
	type ServerExposure,
	type TailscaleNodeIdentity,
} from "../runtime/tailscale/index.ts";
import { startServer } from "./start.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { password, sessionCookieOf, setupCodesIn } from "./testing.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix = "pupa-ts-whois-") => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const LogEntry = z.looseObject({ level: z.string(), event: z.string() });
type LogEntry = z.infer<typeof LogEntry>;

const nodeIdentity = (
	stableId: string,
	nodeKey: string,
	tailscaleIp = "100.64.0.10",
): TailscaleNodeIdentity => ({
	stableId,
	nodeKey,
	tags: ["tag:pupa-machine"],
	isTagged: true,
	dnsName: `${stableId}.tail1234.ts.net`,
	tailscaleIps: [tailscaleIp],
});

const machineHeartbeat = async (
	baseUrl: string,
	token: MachineToken,
	extraHeaders?: Record<string, string>,
	options?: { includePrograms?: boolean },
) =>
	fetch(`${baseUrl}${machinePaths.heartbeat}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			[contractHeader]: contractVersion.machine,
			...extraHeaders,
		},
		body: JSON.stringify({
			connectionId: newId.machineConnection(),
			register: true,
			contractVersion: contractVersion.machine,
			...(options?.includePrograms === true ? { programs: readyReport() } : {}),
			runs: [],
		}),
	});

const workspaceManifest = async (
	baseUrl: string,
	token: MachineToken,
	workspaceId: WorkspaceId,
	extraHeaders?: Record<string, string>,
) =>
	fetch(`${baseUrl}${machinePaths.workspaceManifest(workspaceId)}`, {
		method: "GET",
		headers: {
			authorization: `Bearer ${token}`,
			[contractHeader]: contractVersion.machine,
			...extraHeaders,
		},
	});

test("spoofed Tailscale headers on loopback fail closed when WhoIs binding is active and are ignored when off", async (t) => {
	const dir = makeTempDir();
	const logged: LogEntry[] = [];
	const exposure: ServerExposure = {
		kind: "tailscale-serve",
		bindHost: "127.0.0.1",
		publicUrl: new URL("https://pupa.tail1234.ts.net"),
		allowedHosts: ["pupa.tail1234.ts.net", "100.64.0.2"],
		peerIdentityResolver: createUntrustedLoopbackPeerResolver("loopback-proxy"),
		close: async () => {},
	};
	const databaseUrl = await createTestDatabase();
	const server = await startServer({
		dataDir: join(dir, "data"),
		port: 0,
		mode: {
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
		},
		exposure,
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => logged.push(LogEntry.parse(JSON.parse(line)))),
	});
	t.after(() => server.close());

	const [code] = setupCodesIn(logged);
	assert.ok(code, "setup code must be generated for Tailscale shared server");

	const setupRes = await fetch(`${server.url}${paths.setup}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			[contractHeader]: contractVersion.web,
		},
		body: JSON.stringify({
			email: "ana@example.com",
			displayName: "Ana",
			password,
			code,
		}),
	});
	assert.equal(setupRes.status, 201);
	const cookie = sessionCookieOf(setupRes);

	const created = CreatedMachine.parse(
		await (
			await fetch(`${server.url}${paths.machines}`, {
				method: "POST",
				headers: {
					cookie,
					"content-type": "application/json",
					[contractHeader]: contractVersion.web,
				},
				body: JSON.stringify({ name: "laptop" }),
			})
		).json(),
	);

	// Binding off: spoofed headers are ignored and valid pmt_ succeeds.
	const spoofedHeaders = {
		"tailscale-user-login": "victim@example.com",
		"x-forwarded-for": "100.64.0.99",
	};
	const okOff = await machineHeartbeat(
		server.url,
		created.token,
		spoofedHeaders,
	);
	assert.equal(okOff.status, 200);

	// Enable TOFU binding -> loopback-proxy resolver is untrusted -> FAIL-CLOSED 403!
	const bindRes = await fetch(
		`${server.url}${paths.machineTailscaleBinding(created.machine.id)}`,
		{
			method: "POST",
			headers: {
				cookie,
				"content-type": "application/json",
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({ mode: "tofu" }),
		},
	);
	assert.equal(bindRes.status, 200);
	assert.deepEqual(Machine.parse(await bindRes.json()).tailscaleBinding, {
		mode: "tofu",
		stableId: null,
		nodeKey: null,
		boundAt: null,
	});

	const blocked = await machineHeartbeat(
		server.url,
		created.token,
		spoofedHeaders,
	);
	assert.equal(blocked.status, 403);
	assert.equal(
		ApiError.parse(await blocked.json()).error.code,
		"forbidden_origin",
	);
	assert.ok(
		logged.some((entry) => entry.event === "machine.tailscale_peer_unverified"),
		"must log machine.tailscale_peer_unverified",
	);
});

test("WhoIs node binding enforces TOFU, manual binding, cross-node rejection across machine & workspace routes, unbind/reinstall, and pmt_ revocation precedence", async (t) => {
	const dir = makeTempDir();
	const logged: LogEntry[] = [];

	const nodeA = nodeIdentity("stable-node-a", "nodekey:aaaa", "100.64.0.10");
	const nodeARotatedKey = nodeIdentity(
		"stable-node-a",
		"nodekey:rotated",
		"100.64.0.10",
	);
	const nodeB = nodeIdentity("stable-node-b", "nodekey:bbbb", "100.64.0.11");
	let activePeer: TailscaleNodeIdentity | undefined = nodeA;
	let lastResolvedAddress: string | undefined;

	const peerIdentityResolver: PeerIdentityResolver = {
		channel: "kernel-tailnet",
		trustable: true,
		resolve: async (remoteAddress) => {
			lastResolvedAddress = remoteAddress;
			return activePeer;
		},
	};

	const exposure: ServerExposure = {
		kind: "tailscale-direct",
		bindHost: "127.0.0.1",
		publicUrl: new URL("https://direct.tail1234.ts.net:8443"),
		allowedHosts: ["direct.tail1234.ts.net", "100.64.0.2"],
		peerIdentityResolver,
		close: async () => {},
	};

	const databaseUrl = await createTestDatabase();
	const store = await openPostgresStore(databaseUrl);
	t.after(() => store.close());
	const server = await startServer({
		dataDir: join(dir, "data"),
		port: 0,
		mode: {
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
		},
		exposure,
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => logged.push(LogEntry.parse(JSON.parse(line)))),
	});
	t.after(() => server.close());

	const [code] = setupCodesIn(logged);
	assert.ok(code);
	const setupRes = await fetch(`${server.url}${paths.setup}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			[contractHeader]: contractVersion.web,
		},
		body: JSON.stringify({
			email: "ana@example.com",
			displayName: "Ana",
			password,
			code,
		}),
	});
	const cookie = sessionCookieOf(setupRes);
	const authedHeaders = {
		cookie,
		"content-type": "application/json",
		[contractHeader]: contractVersion.web,
	};

	const created = CreatedMachine.parse(
		await (
			await fetch(`${server.url}${paths.machines}`, {
				method: "POST",
				headers: authedHeaders,
				body: JSON.stringify({ name: "studio-mac" }),
			})
		).json(),
	);

	// Create a delivery and add an agent on this machine so a real machine workspace exists.
	const delivery = (await (
		await fetch(`${server.url}${paths.deliveries}`, {
			method: "POST",
			headers: authedHeaders,
			body: JSON.stringify({ title: "Tailnet workspace test", brief: "" }),
		})
	).json()) as { id: string };
	// First connect machine briefly (binding off) with ready programs so agent placement succeeds cleanly.
	assert.equal(
		(
			await machineHeartbeat(server.url, created.token, undefined, {
				includePrograms: true,
			})
		).status,
		200,
	);
	const addAgentRes = await fetch(
		`${server.url}${paths.agents(delivery.id as never)}`,
		{
			method: "POST",
			headers: authedHeaders,
			body: JSON.stringify({
				handle: "macbot",
				displayName: "Mac Bot",
				runner: "codex",
				model: "gpt-6.2-sol",
				host: {
					kind: "machine",
					machineId: created.machine.id,
					acceptsRoomCommands: true,
				},
			}),
		},
	);
	assert.equal(addAgentRes.status, 201);
	const workspaces = await store.workspacesOfDelivery(delivery.id as never);
	const workspace = workspaces[0];
	assert.ok(workspace, "machine agent must have a workspace");

	// Validation: manual binding without stableId returns 400.
	const badManual = await fetch(
		`${server.url}${paths.machineTailscaleBinding(created.machine.id)}`,
		{
			method: "POST",
			headers: authedHeaders,
			body: JSON.stringify({ mode: "manual" }),
		},
	);
	assert.equal(badManual.status, 400);

	// Enable TOFU mode.
	assert.equal(
		(
			await fetch(
				`${server.url}${paths.machineTailscaleBinding(created.machine.id)}`,
				{
					method: "POST",
					headers: authedHeaders,
					body: JSON.stringify({ mode: "tofu" }),
				},
			)
		).status,
		200,
	);

	// First connection from Node A binds TOFU atomically.
	activePeer = nodeA;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 200);
	assert.equal(lastResolvedAddress, "127.0.0.1");
	assert.equal(
		(await workspaceManifest(server.url, created.token, workspace.id)).status,
		200,
	);
	const listedAfterTofu = MachineList.parse(
		await (
			await fetch(`${server.url}${paths.machines}`, {
				headers: { cookie, [contractHeader]: contractVersion.web },
			})
		).json(),
	);
	assert.equal(
		listedAfterTofu.machines[0]?.tailscaleBinding?.stableId,
		nodeA.stableId,
	);
	assert.equal(
		listedAfterTofu.machines[0]?.tailscaleBinding?.nodeKey,
		nodeA.nodeKey,
	);
	assert.ok(listedAfterTofu.machines[0]?.tailscaleBinding?.boundAt);

	// Cross-node reuse (Node B with same pmt_) is REJECTED on BOTH machine and workspace routes!
	activePeer = nodeB;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 403);
	assert.equal(
		(await workspaceManifest(server.url, created.token, workspace.id)).status,
		403,
	);

	// Rotated nodeKey on same stableId is also rejected.
	activePeer = nodeARotatedKey;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 403);

	// Unknown peer (resolve returns undefined) fails closed with 403.
	activePeer = undefined;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 403);

	// Unbind for machine replacement: { mode: "tofu", stableId: null } lets Node B claim it!
	const unbindRes = await fetch(
		`${server.url}${paths.machineTailscaleBinding(created.machine.id)}`,
		{
			method: "POST",
			headers: authedHeaders,
			body: JSON.stringify({ mode: "tofu", stableId: null }),
		},
	);
	assert.equal(unbindRes.status, 200);
	assert.equal(
		Machine.parse(await unbindRes.json()).tailscaleBinding?.stableId,
		null,
	);

	activePeer = nodeB;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 200);
	assert.equal(
		(await workspaceManifest(server.url, created.token, workspace.id)).status,
		200,
	);
	// Old Node A is now rejected!
	activePeer = nodeA;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 403);

	// Manual binding enforces exact stableId + nodeKey across both route groups.
	assert.equal(
		(
			await fetch(
				`${server.url}${paths.machineTailscaleBinding(created.machine.id)}`,
				{
					method: "POST",
					headers: authedHeaders,
					body: JSON.stringify({
						mode: "manual",
						stableId: nodeA.stableId,
						nodeKey: nodeA.nodeKey,
					}),
				},
			)
		).status,
		200,
	);
	activePeer = nodeA;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 200);
	assert.equal(
		(await workspaceManifest(server.url, created.token, workspace.id)).status,
		200,
	);
	activePeer = nodeB;
	assert.equal((await machineHeartbeat(server.url, created.token)).status, 403);
	assert.equal(
		(await workspaceManifest(server.url, created.token, workspace.id)).status,
		403,
	);

	// Turning binding off clears stored columns.
	const offRes = await fetch(
		`${server.url}${paths.machineTailscaleBinding(created.machine.id)}`,
		{
			method: "POST",
			headers: authedHeaders,
			body: JSON.stringify({ mode: "off" }),
		},
	);
	assert.equal(offRes.status, 200);
	assert.equal(Machine.parse(await offRes.json()).tailscaleBinding, undefined);

	// Re-bind manually to Node A, then REVOKE pmt_ -> MUST immediately return 401 even for Node A!
	await fetch(
		`${server.url}${paths.machineTailscaleBinding(created.machine.id)}`,
		{
			method: "POST",
			headers: authedHeaders,
			body: JSON.stringify({
				mode: "manual",
				stableId: nodeA.stableId,
				nodeKey: nodeA.nodeKey,
			}),
		},
	);
	const revokeRes = await fetch(
		`${server.url}${paths.machine(created.machine.id)}`,
		{
			method: "DELETE",
			headers: authedHeaders,
		},
	);
	assert.equal(revokeRes.status, 204);

	activePeer = nodeA;
	const afterRevokeHeartbeat = await machineHeartbeat(
		server.url,
		created.token,
	);
	assert.equal(afterRevokeHeartbeat.status, 401);
	const afterRevokeWorkspace = await workspaceManifest(
		server.url,
		created.token,
		workspace.id,
	);
	assert.equal(afterRevokeWorkspace.status, 401);
});
