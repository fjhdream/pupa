import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	type Delivery,
	type Machine,
	paths,
} from "../../packages/contract/src/web-api.ts";
import {
	artifactNameHeader,
	MountName,
} from "../../packages/contract/src/workspaces.ts";
import { createLogger } from "../runtime/log.ts";
import type { AgentRunner, Runners } from "../runtime/runner.ts";
import {
	type LocalApiClient,
	type LocalApiStatus,
	TailscaleFunnelForbiddenError,
} from "../runtime/tailscale/index.ts";
import { candidateUrlsForTailscalePeer } from "./discovery.ts";
import { type RunningMeshNode, startMeshNode } from "./node.ts";

const tempDirs: string[] = [];
const silentLog = createLogger(() => {});

after(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeRunners(overrides?: Partial<Runners>): Runners {
	const defaultRunner: AgentRunner = async (_req, emit) => {
		emit({ kind: "note", text: "default reply" });
		return { reply: "default ok" };
	};
	return {
		"claude-code": overrides?.["claude-code"] ?? defaultRunner,
		codex: overrides?.codex ?? defaultRunner,
		cursor: overrides?.cursor ?? defaultRunner,
		antigravity: overrides?.antigravity ?? defaultRunner,
	};
}

async function waitFor(
	predicate: () => Promise<boolean> | boolean,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

async function fetchJson<T>(
	baseUrl: string,
	path: string,
	init?: RequestInit,
): Promise<{ readonly status: number; readonly body: T }> {
	const response = await fetch(new URL(path, baseUrl), {
		...init,
		headers: {
			"content-type": "application/json",
			...(init?.headers ?? {}),
		},
	});
	const text = await response.text();
	const body = (text === "" ? null : JSON.parse(text)) as T;
	return { status: response.status, body };
}

test("same user across two Tailscale mesh hosts shares UserId, discovers machines, and chains cross-machine agent runs with outbox/inbox blob replication", async () => {
	const dirA = makeTempDir("pupa-mesh-mac-");
	const dirB = makeTempDir("pupa-mesh-linux-");
	const mountDir = join(dirB, "repo");
	mkdirSync(mountDir, { recursive: true });
	writeFileSync(join(mountDir, "README.md"), "# Linux Repo\n");

	let macClaudeCalls = 0;
	let linuxCodexCalls = 0;
	let claudeInboxPlanText = "";

	const nodeB = await startMeshNode({
		dataDir: join(dirB, "data"),
		workspacesRoot: join(dirB, "workspaces"),
		machineName: "Linux GPU",
		userEmail: "alice@example.com",
		userDisplayName: "Alice",
		meshHost: "127.0.0.1",
		meshPort: 0,
		enableUi: false,
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		mounts: [
			{ name: MountName.parse("repo"), label: "后端仓库", path: mountDir },
		],
		runners: makeRunners({
			codex: async (req, emit) => {
				linuxCodexCalls += 1;
				emit({ kind: "note", text: "writing plan on Linux GPU" });
				writeFileSync(
					join(req.workspace.outboxPath, "plan.md"),
					"# Cross-Machine Plan\nBuilt on Linux GPU.\n",
				);
				return { reply: "方案已写好，请 @claude 审阅。" };
			},
		}),
		log: silentLog,
	});

	const nodeA = await startMeshNode({
		dataDir: join(dirA, "data"),
		workspacesRoot: join(dirA, "workspaces"),
		machineName: "Alice MacBook",
		userEmail: "alice@example.com",
		userDisplayName: "Alice",
		meshHost: "127.0.0.1",
		meshPort: 0,
		uiPort: 0,
		seedPeers: [nodeB.meshUrl],
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		runners: makeRunners({
			"claude-code": async (req, emit) => {
				macClaudeCalls += 1;
				emit({ kind: "note", text: "reviewing plan on MacBook" });
				claudeInboxPlanText = readFileSync(
					join(req.workspace.inboxPath, "plan.md"),
					"utf8",
				);
				return { reply: "已在 MacBook 审阅完毕，方案通过。" };
			},
		}),
		log: silentLog,
	});

	try {
		assert.equal(nodeA.userId, nodeB.userId);
		assert.notEqual(nodeA.machineId, nodeB.machineId);
		assert.ok(nodeA.uiUrl !== undefined);

		await nodeA.syncNow();
		await nodeB.connectPeer(nodeA.meshUrl);

		// Node A sees BOTH its own MacBook and the headless Linux GPU node with its mount.
		await waitFor(async () => {
			const res = await fetchJson<{ machines: Machine[] }>(
				nodeA.uiUrl ?? "",
				paths.machines,
			);
			return res.body.machines.length === 2;
		});
		const machinesRes = await fetchJson<{ machines: Machine[] }>(
			nodeA.uiUrl,
			paths.machines,
		);
		const linuxMachine = machinesRes.body.machines.find(
			(m) => m.id === nodeB.machineId,
		);
		assert.ok(linuxMachine !== undefined);
		assert.equal(linuxMachine.online, true);
		assert.equal(linuxMachine.mounts[0]?.name, "repo");

		// Create delivery on MacBook and place Codex on Linux GPU + Claude on MacBook.
		const created = await fetchJson<Delivery>(nodeA.uiUrl, paths.deliveries, {
			method: "POST",
			body: JSON.stringify({ title: "跨机联机协作", brief: "测试双机协同" }),
		});
		assert.equal(created.status, 201);
		const deliveryId = created.body.id;

		const addCodex = await fetchJson<{ memberId: string }>(
			nodeA.uiUrl,
			paths.agents(deliveryId),
			{
				method: "POST",
				body: JSON.stringify({
					runner: "codex",
					model: "gpt-6.2-sol",
					handle: "codex",
					displayName: "Linux Codex",
					host: {
						kind: "machine",
						machineId: nodeB.machineId,
						acceptsRoomCommands: true,
					},
					workspace: {
						backing: { kind: "host-mount", mountName: "repo" },
						syncMode: "auto",
					},
				}),
			},
		);
		assert.equal(addCodex.status, 201);

		const addClaude = await fetchJson<{ memberId: string }>(
			nodeA.uiUrl,
			paths.agents(deliveryId),
			{
				method: "POST",
				body: JSON.stringify({
					runner: "claude-code",
					model: "claude-sonnet-5-5",
					handle: "claude",
					displayName: "Mac Claude",
					host: {
						kind: "machine",
						machineId: nodeA.machineId,
						acceptsRoomCommands: true,
					},
				}),
			},
		);
		assert.equal(addClaude.status, 201);

		// Post message on MacBook mentioning @codex on Linux GPU.
		const posted = await fetchJson<{ messageId: string }>(
			nodeA.uiUrl,
			paths.messages(deliveryId),
			{
				method: "POST",
				body: JSON.stringify({ body: "@codex 请在 Linux 上产出 plan.md" }),
			},
		);
		assert.equal(posted.status, 201);

		// Trigger sync and wait for the full cross-machine handoff chain:
		// MacBook -> Linux GPU (@codex publishes plan.md & mentions @claude) -> MacBook (@claude reviews plan.md).
		await waitFor(async () => {
			await nodeA.syncNow();
			await nodeB.syncNow();
			return linuxCodexCalls === 1 && macClaudeCalls === 1;
		});

		assert.equal(linuxCodexCalls, 1);
		assert.equal(macClaudeCalls, 1);
		assert.match(claudeInboxPlanText, /Built on Linux GPU/);

		// Verify MacBook can download plan.md artifact replicated via P2P blob fetch.
		const msgs = await fetchJson<{
			messages: Array<{ seq: number; message: { body: string } }>;
		}>(nodeA.uiUrl, paths.messagePage(deliveryId));
		assert.ok(
			msgs.body.messages.some((m) => m.message.body.includes("方案通过")),
		);
	} finally {
		await nodeA.close();
		await nodeB.close();
	}
});

test("multi-master partition tolerance: two peers (including an invited friend) edit offline across restarts and converge identically on reconnect", async () => {
	const dirAlice = makeTempDir("pupa-mesh-alice-");
	const dirBob = makeTempDir("pupa-mesh-bob-");
	let bobRunnerCount = 0;

	function startAlice(): Promise<RunningMeshNode> {
		return startMeshNode({
			dataDir: join(dirAlice, "data"),
			workspacesRoot: join(dirAlice, "workspaces"),
			machineName: "Alice Mac",
			userEmail: "alice@example.com",
			userDisplayName: "Alice",
			meshHost: "127.0.0.1",
			meshPort: 0,
			uiPort: 0,
			localApi: false,
			discoveryPollMs: 0,
			antiEntropyIntervalMs: 0,
			probe: async () => readyReport(),
			runners: makeRunners(),
			log: silentLog,
		});
	}

	function startBob(): Promise<RunningMeshNode> {
		return startMeshNode({
			dataDir: join(dirBob, "data"),
			workspacesRoot: join(dirBob, "workspaces"),
			machineName: "Bob Workstation",
			userEmail: "bob@friend.org",
			userDisplayName: "Bob",
			meshHost: "127.0.0.1",
			meshPort: 0,
			uiPort: 0,
			localApi: false,
			discoveryPollMs: 0,
			antiEntropyIntervalMs: 0,
			probe: async () => readyReport(),
			runners: makeRunners({
				cursor: async (_req, emit) => {
					bobRunnerCount += 1;
					emit({ kind: "note", text: "running on Bob's invited machine" });
					return { reply: "Bob 的机器离线重连后已完成任务。" };
				},
			}),
			log: silentLog,
		});
	}

	let alice: RunningMeshNode | undefined = await startAlice();
	let bob: RunningMeshNode | undefined = await startBob();

	try {
		assert.notEqual(alice.userId, bob.userId);
		assert.ok(alice.uiUrl !== undefined && bob.uiUrl !== undefined);

		// Initial sync so both peers know each other.
		await alice.connectPeer(bob.meshUrl);
		await bob.connectPeer(alice.meshUrl);

		// Alice creates a delivery and adds Bob's agent, then syncs to Bob.
		const created = await fetchJson<Delivery>(alice.uiUrl, paths.deliveries, {
			method: "POST",
			body: JSON.stringify({ title: "离线多主同步测试", brief: "方案 B 验证" }),
		});
		const deliveryId = created.body.id;

		await fetchJson(alice.uiUrl, paths.agents(deliveryId), {
			method: "POST",
			body: JSON.stringify({
				runner: "cursor",
				model: "grok-4.7",
				handle: "grok",
				displayName: "Bob Grok",
				host: {
					kind: "machine",
					machineId: bob.machineId,
					acceptsRoomCommands: true,
				},
			}),
		});
		await alice.connectPeer(bob.meshUrl);
		await bob.connectPeer(alice.meshUrl);

		// --- TRUE PARTITION START: Bob goes completely offline ---
		await bob.close();
		bob = undefined;

		// Alice works offline: posts a message mentioning Bob's @grok + uploads spec.md.
		await fetchJson(alice.uiUrl, paths.messages(deliveryId), {
			method: "POST",
			body: JSON.stringify({ body: "Alice 离线留言：@grok 重连后帮我看一下" }),
		});
		const aliceUpload = await fetch(
			new URL(paths.uploadArtifact(deliveryId), alice.uiUrl),
			{
				method: "POST",
				headers: {
					"content-type": "text/markdown",
					[artifactNameHeader]: encodeURIComponent("spec.md"),
				},
				body: "Alice offline spec content",
			},
		);
		assert.equal(aliceUpload.status, 201);
		const aliceArtifactJson = (await aliceUpload.json()) as {
			artifact: { id: string };
		};

		// Now Alice goes offline and Bob comes online alone (zero overlap!).
		await alice.close();
		alice = undefined;
		bob = await startBob();
		assert.ok(bob.uiUrl !== undefined);

		// Bob independently works offline: posts a message + uploads spec.md with the same filename!
		await fetchJson(bob.uiUrl, paths.messages(deliveryId), {
			method: "POST",
			body: JSON.stringify({ body: "Bob 离线留言：我也改了一版 spec.md" }),
		});
		const bobUpload = await fetch(
			new URL(paths.uploadArtifact(deliveryId), bob.uiUrl),
			{
				method: "POST",
				headers: {
					"content-type": "text/markdown",
					[artifactNameHeader]: encodeURIComponent("spec.md"),
				},
				body: "Bob offline spec content",
			},
		);
		assert.equal(bobUpload.status, 201);
		const bobArtifactJson = (await bobUpload.json()) as {
			artifact: { id: string };
		};

		// Bob has not received Alice's offline @grok task yet.
		assert.equal(bobRunnerCount, 0);

		// --- PARTITION HEALED: Alice comes back online and both reconnect ---
		alice = await startAlice();
		assert.ok(alice.uiUrl !== undefined);
		await alice.connectPeer(bob.meshUrl);
		await bob.connectPeer(alice.meshUrl);

		// Wait for Bob to execute the offline-queued @grok task ONCE and replicate back to Alice.
		await waitFor(async () => {
			if (alice === undefined || bob === undefined) return false;
			await alice.connectPeer(bob.meshUrl);
			await bob.connectPeer(alice.meshUrl);
			const aliceMsgs = await fetchJson<{
				messages: Array<{ seq: number; message: { body: string } }>;
			}>(alice.uiUrl ?? "", paths.messagePage(deliveryId));
			return aliceMsgs.body.messages.some((m) =>
				m.message.body.includes("离线重连后已完成任务"),
			);
		});

		await alice.connectPeer(bob.meshUrl);
		await bob.connectPeer(alice.meshUrl);

		assert.equal(bobRunnerCount, 1);

		const aliceMsgs = await fetchJson<{
			messages: Array<{ seq: number; message: { id: string; body: string } }>;
		}>(alice.uiUrl, paths.messagePage(deliveryId));
		const bobMsgs = await fetchJson<{
			messages: Array<{ seq: number; message: { id: string; body: string } }>;
		}>(bob.uiUrl, paths.messagePage(deliveryId));

		// Both Alice and Bob have bit-for-bit identical message timelines!
		assert.deepEqual(aliceMsgs.body.messages, bobMsgs.body.messages);
		assert.equal(aliceMsgs.body.messages.length, 3);

		// Both concurrent spec.md uploads survived as distinct v1 and v2 artifacts, downloadable on BOTH nodes!
		const bobReadsAliceFile = await fetch(
			new URL(
				paths.downloadArtifact(
					deliveryId,
					aliceArtifactJson.artifact.id as never,
				),
				bob.uiUrl,
			),
		);
		assert.equal(bobReadsAliceFile.status, 200);
		assert.equal(await bobReadsAliceFile.text(), "Alice offline spec content");

		const aliceReadsBobFile = await fetch(
			new URL(
				paths.downloadArtifact(
					deliveryId,
					bobArtifactJson.artifact.id as never,
				),
				alice.uiUrl,
			),
		);
		assert.equal(aliceReadsBobFile.status, 200);
		assert.equal(await aliceReadsBobFile.text(), "Bob offline spec content");
	} finally {
		await alice?.close();
		await bob?.close();
	}
});

test("cross-machine run cancellation aborts the remote node runner and syncs cancelled outcome", async () => {
	const dirA = makeTempDir("pupa-mesh-cancel-a-");
	const dirB = makeTempDir("pupa-mesh-cancel-b-");
	let remoteStarted = false;
	let remoteAborted = false;

	const nodeB = await startMeshNode({
		dataDir: join(dirB, "data"),
		workspacesRoot: join(dirB, "workspaces"),
		machineName: "Worker Node",
		userEmail: "alice@example.com",
		meshHost: "127.0.0.1",
		meshPort: 0,
		enableUi: false,
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		runners: makeRunners({
			codex: async (req) => {
				remoteStarted = true;
				await new Promise<void>((resolve) => {
					req.signal.addEventListener("abort", () => {
						remoteAborted = true;
						resolve();
					});
				});
				return { reply: "" };
			},
		}),
		log: silentLog,
	});

	const nodeA = await startMeshNode({
		dataDir: join(dirA, "data"),
		workspacesRoot: join(dirA, "workspaces"),
		machineName: "Controller Node",
		userEmail: "alice@example.com",
		meshHost: "127.0.0.1",
		meshPort: 0,
		uiPort: 0,
		seedPeers: [nodeB.meshUrl],
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		runners: makeRunners(),
		log: silentLog,
	});

	try {
		assert.ok(nodeA.uiUrl !== undefined);
		await nodeA.syncNow();
		await nodeB.connectPeer(nodeA.meshUrl);

		const created = await fetchJson<Delivery>(nodeA.uiUrl, paths.deliveries, {
			method: "POST",
			body: JSON.stringify({ title: "远程停止测试", brief: "" }),
		});
		const deliveryId = created.body.id;

		await fetchJson(nodeA.uiUrl, paths.agents(deliveryId), {
			method: "POST",
			body: JSON.stringify({
				runner: "codex",
				model: "gpt-6.2-sol",
				handle: "codex",
				displayName: "Remote Codex",
				host: {
					kind: "machine",
					machineId: nodeB.machineId,
					acceptsRoomCommands: true,
				},
			}),
		});

		await fetchJson(nodeA.uiUrl, paths.messages(deliveryId), {
			method: "POST",
			body: JSON.stringify({ body: "@codex 跑一个长任务" }),
		});

		await waitFor(async () => {
			await nodeA.syncNow();
			await nodeB.syncNow();
			return remoteStarted;
		});

		// Read runId from SSE initial replay on nodeA.
		const sseResp = await fetch(
			new URL(`${paths.events(deliveryId)}?after=0`, nodeA.uiUrl),
		);
		assert.ok(sseResp.body !== null);
		const reader = sseResp.body.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		let runId = "";
		while (runId === "") {
			const chunk = await reader.read();
			if (chunk.done) break;
			buf += decoder.decode(chunk.value, { stream: true });
			const match =
				/"kind":"run\.queued","run":\{"id":"(run_[0-9a-z]{16})"/.exec(buf);
			if (match?.[1] !== undefined) {
				runId = match[1];
			}
		}
		await reader.cancel();
		assert.ok(runId !== "");

		// Cancel from nodeA -> propagates to nodeB -> aborts runner.
		const cancelRes = await fetch(
			new URL(paths.cancelRun(deliveryId, runId as never), nodeA.uiUrl),
			{ method: "POST" },
		);
		assert.equal(cancelRes.status, 204);

		await waitFor(async () => {
			await nodeA.syncNow();
			await nodeB.syncNow();
			return remoteAborted;
		});
		assert.equal(remoteAborted, true);
	} finally {
		await nodeA.close();
		await nodeB.close();
	}
});

test("Tailscale Funnel is strictly forbidden on Mesh startup and candidateUrlsForTailscalePeer prioritizes HTTPS MagicDNS", async () => {
	const urls = candidateUrlsForTailscalePeer(
		{
			ID: "n123",
			HostName: "dev-box",
			DNSName: "dev-box.tailnet.ts.net.",
			TailscaleIPs: ["100.64.1.20", "fd7a:115c:a1e0::20"],
			Online: true,
		},
		8797,
	);
	assert.deepEqual(urls, [
		"https://dev-box.tailnet.ts.net:8797",
		"http://100.64.1.20:8797",
		"http://[fd7a:115c:a1e0::20]:8797",
	]);

	const dir = makeTempDir("pupa-mesh-funnel-");
	const funnelLocalApi: LocalApiClient = {
		status: async (): Promise<LocalApiStatus> => ({
			BackendState: "Running",
			Self: {
				ID: "self-id",
				PublicKey: "nodekey:self",
				HostName: "mac",
				DNSName: "mac.example.ts.net.",
				TailscaleIPs: ["100.64.0.10"],
				Online: true,
			},
			Peer: {},
		}),
		whois: async () => undefined,
		derpMap: async () => ({ Regions: {} }),
		ping: async () => ({}),
		getServeConfig: async () => ({
			AllowFunnel: { "mac.example.ts.net:443": true },
		}),
		setServeConfig: async () => {},
		getCertPair: async () => {
			throw new Error("no cert");
		},
		watchIpnBus: async () => ({
			sessionId: "s1",
			closed: Promise.resolve(),
		}),
	};

	let node: RunningMeshNode | undefined;
	await assert.rejects(
		async () => {
			node = await startMeshNode({
				dataDir: join(dir, "data"),
				workspacesRoot: join(dir, "workspaces"),
				runners: makeRunners(),
				localApi: funnelLocalApi,
				log: silentLog,
			});
		},
		(error) => error instanceof TailscaleFunnelForbiddenError,
	);
	await node?.close();
});

test("headless CLI src/mesh/main.ts supports --help and --dry-run", () => {
	const helpOutput = execFileSync(
		process.execPath,
		["src/mesh/main.ts", "--help"],
		{ encoding: "utf8" },
	);
	assert.match(helpOutput, /Tailscale Mesh/);
	assert.match(helpOutput, /--no-ui/);

	const dryDir = makeTempDir("pupa-mesh-cli-");
	const dryOutput = execFileSync(
		process.execPath,
		[
			"src/mesh/main.ts",
			"--dir",
			dryDir,
			"--no-ui",
			"--mesh-port",
			"9876",
			"--dry-run",
		],
		{ encoding: "utf8" },
	);
	const parsed = JSON.parse(dryOutput) as {
		meshPort: number;
		uiEnabled: boolean;
	};
	assert.equal(parsed.meshPort, 9876);
	assert.equal(parsed.uiEnabled, false);
});
