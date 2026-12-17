import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Handle } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { imageNameHeader } from "../../packages/contract/src/images.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { type Delivery, paths } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import type { PeerIdentityResolver } from "../runtime/tailscale/index.ts";
import {
	deterministicMachineId,
	deterministicUserId,
	meshProtocolVersion,
	type NodeAdvertisement,
	normalizeMeshEmail,
} from "./identity.ts";
import { startMeshNode } from "./node.ts";
import { meshApiPrefix } from "./protocol.ts";
import { openMeshStore } from "./store.ts";
import { createMeshSyncEngine, meshRequestPeerInfo } from "./sync.ts";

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

function fakeRunners(): Runners {
	async function runner(): Promise<{ reply: string }> {
		return { reply: "ok" };
	}
	return {
		"claude-code": runner,
		codex: runner,
		cursor: runner,
		antigravity: runner,
	};
}

function makeAdvertisement(
	overrides?: Partial<NodeAdvertisement>,
): NodeAdvertisement {
	const now = new Date().toISOString();
	return {
		meshVersion: meshProtocolVersion,
		nodeId: "ts_peer_real",
		machineId: deterministicMachineId("ts:peer-real"),
		machineName: "Remote Peer",
		userId: deterministicUserId("peer@example.com"),
		userEmail: normalizeMeshEmail("peer@example.com", "remote-peer"),
		userDisplayName: "Remote Peer",
		tailnetName: "example.ts.net",
		tailscaleStableId: "stable-peer-real",
		tailscaleNodeKey: "nodekey:peer-real",
		tailscaleUserLogin: "peer@example.com",
		meshUrl: "http://100.64.0.99:8797",
		programs: {
			"claude-code": { state: "ready", installed: true, loggedIn: true },
			codex: { state: "ready", installed: true, loggedIn: true },
			cursor: { state: "ready", installed: true, loggedIn: true },
			antigravity: { state: "ready", installed: true, loggedIn: true },
		},
		mounts: [],
		createdAt: now,
		observedAt: now,
		...overrides,
	};
}

test("mesh peer auth enforces Tailscale WhoIs identity, blocks spoofing, blocks non-Tailnet IPs, and blocks revoked machines", async () => {
	const dir = makeTempDir("pupa-mesh-auth-");
	const store = openMeshStore({ dataDir: dir, nodeId: "ts_local" });
	const localAd = makeAdvertisement({
		nodeId: "ts_local",
		machineId: deterministicMachineId("ts:local"),
		machineName: "Local Node",
		tailscaleStableId: "stable-local",
	});

	const resolver: PeerIdentityResolver = {
		channel: "kernel-tailnet",
		trustable: true,
		async resolve(remoteAddress) {
			if (remoteAddress === "100.64.0.99") {
				return {
					stableId: "stable-peer-real",
					nodeKey: "nodekey:peer-real",
					tags: [],
					isTagged: false,
					userLogin: "peer@example.com",
					tailscaleIps: ["100.64.0.99"],
				};
			}
			return undefined;
		},
	};

	const engine = createMeshSyncEngine({
		store,
		getLocalAdvertisement: () => localAd,
		peerIdentityResolver: resolver,
		requireTailnetPeer: true,
		log: silentLog,
		antiEntropyIntervalMs: 0,
		callbacks: {
			onOpsChanged: () => {},
			onPeersChanged: () => {},
		},
	});

	try {
		// 1. Public/LAN non-Tailnet IP is rejected with 403.
		const lanReq = new Request(`http://mesh.local${meshApiPrefix}/info`);
		meshRequestPeerInfo.set(lanReq, {
			remoteAddress: "192.168.1.50",
			remotePort: 54321,
		});
		const lanRes = await engine.peerApp.fetch(lanReq);
		assert.equal(lanRes.status, 403);

		// 2. Spoofed Tailscale stableId from a real Tailnet IP is rejected with 403.
		const spoofAd = makeAdvertisement({
			tailscaleStableId: "stable-spoofed-attacker",
		});
		const spoofReq = new Request(`http://mesh.local${meshApiPrefix}/sync`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				from: spoofAd,
				vectorClock: {},
				pushOps: [],
			}),
		});
		meshRequestPeerInfo.set(spoofReq, {
			remoteAddress: "100.64.0.99",
			remotePort: 54322,
		});
		const spoofRes = await engine.peerApp.fetch(spoofReq);
		assert.equal(spoofRes.status, 403);

		// 3. Matching WireGuard Tailnet peer succeeds and is recorded.
		const validAd = makeAdvertisement();
		const validReq = new Request(`http://mesh.local${meshApiPrefix}/sync`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				from: validAd,
				vectorClock: {},
				pushOps: [],
			}),
		});
		meshRequestPeerInfo.set(validReq, {
			remoteAddress: "100.64.0.99",
			remotePort: 54323,
		});
		const validRes = await engine.peerApp.fetch(validReq);
		assert.equal(validRes.status, 200);

		// 4. Revoking that peer machine locally blocks subsequent sync with 403.
		assert.equal(store.revokePeerByMachineId(validAd.machineId), true);
		const revokedReq = new Request(`http://mesh.local${meshApiPrefix}/sync`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				from: validAd,
				vectorClock: {},
				pushOps: [],
			}),
		});
		meshRequestPeerInfo.set(revokedReq, {
			remoteAddress: "100.64.0.99",
			remotePort: 54324,
		});
		const revokedRes = await engine.peerApp.fetch(revokedReq);
		assert.equal(revokedRes.status, 403);
	} finally {
		await engine.stop();
		store.close();
	}
});

test("SSE emits event: reset and canonical converged sequence when an earlier-HLC op merges from a partitioned peer", async () => {
	const dirA = makeTempDir("pupa-mesh-sse-a-");
	const dirB = makeTempDir("pupa-mesh-sse-b-");

	const nodeA = await startMeshNode({
		dataDir: join(dirA, "data"),
		workspacesRoot: join(dirA, "workspaces"),
		machineName: "Node A",
		userEmail: "alice@example.com",
		meshHost: "127.0.0.1",
		meshPort: 0,
		uiPort: 0,
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		runners: fakeRunners(),
		log: silentLog,
	});

	const nodeB = await startMeshNode({
		dataDir: join(dirB, "data"),
		workspacesRoot: join(dirB, "workspaces"),
		machineName: "Node B",
		userEmail: "bob@example.com",
		meshHost: "127.0.0.1",
		meshPort: 0,
		uiPort: 0,
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		runners: fakeRunners(),
		log: silentLog,
	});

	try {
		assert.ok(nodeA.uiUrl !== undefined && nodeB.uiUrl !== undefined);

		const createdResp = await fetch(new URL(paths.deliveries, nodeA.uiUrl), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "分区重排 SSE 测试", brief: "" }),
		});
		const delivery = (await createdResp.json()) as Delivery;

		// Post a message on Node A first.
		await fetch(new URL(paths.messages(delivery.id), nodeA.uiUrl), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ body: "Node A later message" }),
		});

		// Open SSE stream on Node A.
		const sseResp = await fetch(
			new URL(`${paths.events(delivery.id)}?after=0`, nodeA.uiUrl),
		);
		assert.ok(sseResp.body !== null);
		const reader = sseResp.body.getReader();
		const decoder = new TextDecoder();
		let accumulated = "";

		// Read initial events until Node A's message appears.
		while (!accumulated.includes("Node A later message")) {
			const chunk = await reader.read();
			if (chunk.done) break;
			accumulated += decoder.decode(chunk.value, { stream: true });
		}

		// Push an op directly into Node A's /mesh/v1/sync with an EARLIER HLC wallMs
		// (simulating a partitioned peer whose message predates Node A's message).
		const earlierMsgId = newId.message();
		const earlierMemberId = newId.member();
		const earlierWall = Date.now() - 30_000;
		const pushResp = await fetch(`${nodeA.meshUrl}${meshApiPrefix}/sync`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				from: makeAdvertisement({
					nodeId: nodeB.nodeId,
					machineId: nodeB.machineId,
					meshUrl: nodeB.meshUrl,
					tailscaleStableId: null,
					tailscaleNodeKey: null,
					tailscaleUserLogin: null,
				}),
				vectorClock: {},
				pushOps: [
					{
						opId: "mop_earlier_partition_msg",
						deliveryId: delivery.id,
						originNodeId: nodeB.nodeId,
						originSeq: 1,
						hlc: { wallMs: earlierWall, logical: 0, nodeId: nodeB.nodeId },
						at: new Date(earlierWall).toISOString(),
						payload: {
							kind: "message.posted",
							message: {
								id: earlierMsgId,
								authorId: earlierMemberId,
								body: "Partitioned earlier message",
								mentions: [],
							},
						},
					},
				],
			}),
		});
		assert.equal(pushResp.status, 200);

		while (!accumulated.includes("Partitioned earlier message")) {
			const chunk = await reader.read();
			if (chunk.done) break;
			accumulated += decoder.decode(chunk.value, { stream: true });
		}
		await reader.cancel();

		assert.match(accumulated, /event: reset/);
		assert.match(accumulated, /Partitioned earlier message/);
		assert.ok(
			accumulated.lastIndexOf("Partitioned earlier message") <
				accumulated.lastIndexOf("Node A later message"),
			"Reset replay should order the earlier partitioned message before Node A's later message",
		);
	} finally {
		await nodeA.close();
		await nodeB.close();
	}
});

test("multimodal image uploads and delivery editions replicate seamlessly across Tailscale mesh peers", async () => {
	const dirA = makeTempDir("pupa-mesh-ed-a-");
	const dirB = makeTempDir("pupa-mesh-ed-b-");

	const nodeA = await startMeshNode({
		dataDir: join(dirA, "data"),
		workspacesRoot: join(dirA, "workspaces"),
		machineName: "Studio A",
		userEmail: "alice@example.com",
		meshHost: "127.0.0.1",
		meshPort: 0,
		uiPort: 0,
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		runners: fakeRunners(),
		log: silentLog,
	});

	const nodeB = await startMeshNode({
		dataDir: join(dirB, "data"),
		workspacesRoot: join(dirB, "workspaces"),
		machineName: "Laptop B",
		userEmail: "alice@example.com",
		meshHost: "127.0.0.1",
		meshPort: 0,
		uiPort: 0,
		seedPeers: [nodeA.meshUrl],
		localApi: false,
		discoveryPollMs: 0,
		antiEntropyIntervalMs: 0,
		probe: async () => readyReport(),
		runners: fakeRunners(),
		log: silentLog,
	});

	try {
		assert.ok(nodeA.uiUrl !== undefined && nodeB.uiUrl !== undefined);
		await nodeB.syncNow();
		await nodeA.connectPeer(nodeB.meshUrl);

		const createdResp = await fetch(new URL(paths.deliveries, nodeA.uiUrl), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "印本与附件同步", brief: "端到端" }),
		});
		const delivery = (await createdResp.json()) as Delivery;

		// Upload a tiny valid PNG header payload via legacy image endpoint and attach to a message.
		const pngBytes = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
		]);
		const uploadResp = await fetch(
			new URL(paths.uploadImage(delivery.id), nodeA.uiUrl),
			{
				method: "POST",
				headers: {
					"content-type": "image/png",
					[imageNameHeader]: encodeURIComponent("diagram.png"),
				},
				body: pngBytes,
			},
		);
		assert.equal(uploadResp.status, 201);
		const uploaded = (await uploadResp.json()) as {
			image: { id: string; name: string };
		};

		const msgResp = await fetch(
			new URL(paths.messages(delivery.id), nodeA.uiUrl),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					body: "附上架构草图",
					images: [uploaded.image.id],
				}),
			},
		);
		assert.equal(msgResp.status, 201);

		// Finalize Edition 1 on Node A.
		const editionResp = await fetch(
			new URL(paths.finalizeEdition(delivery.id), nodeA.uiUrl),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					summary: "首版定稿",
					artifactIds: [],
					expectedEditionNumber: 0,
				}),
			},
		);
		assert.equal(editionResp.status, 201);

		// Sync to Node B and verify BOTH the PNG blob and the finalized edition status!
		await nodeB.syncNow();
		await nodeA.syncNow();

		const imgOnB = await fetch(
			new URL(
				paths.image(delivery.id, uploaded.image.id as never),
				nodeB.uiUrl,
			),
		);
		assert.equal(imgOnB.status, 200);
		assert.deepEqual(new Uint8Array(await imgOnB.arrayBuffer()), pngBytes);

		const listResponseOnB = await fetch(new URL(paths.deliveries, nodeB.uiUrl));
		const listOnB = (await listResponseOnB.json()) as {
			deliveries: Delivery[];
		};
		const syncedDelivery = listOnB.deliveries.find((d) => d.id === delivery.id);
		assert.ok(syncedDelivery !== undefined);
		assert.equal(syncedDelivery.reviewStatus, "final");
		assert.equal(syncedDelivery.latestEditionNumber, 1);

		// Also verify Handle schema stays intact for peer display names.
		assert.ok(Handle.safeParse("alice").success);
	} finally {
		await nodeA.close();
		await nodeB.close();
	}
});
