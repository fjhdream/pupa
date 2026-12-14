import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
	chatAssetStagePath,
	chatAssetsSubdir,
	isChatAssetInboxPath,
} from "../../packages/contract/src/delivery-plan.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { cleanInboxArtifacts, stageChatAssets } from "./chat-assets.ts";
import {
	ensureExecutionWorkspace,
	executionWorkspace,
	resolveArtifactStagingPaths,
} from "./workspace.ts";

const shaOf = (bytes: Uint8Array) =>
	Sha256.parse(createHash("sha256").update(bytes).digest("hex"));

test("stageChatAssets stages under inbox/chat-assets, skips unchanged hashes, prunes only stale chat-assets, and respects Room Artifacts", async () => {
	const root = mkdtempSync(join(tmpdir(), "pupa-chat-assets-"));
	try {
		const ws = ensureExecutionWorkspace(executionWorkspace({ rootPath: root }));
		const roomArtifactPath = join(ws.inboxPath, "deliverable.md");
		writeFileSync(roomArtifactPath, "# Room Artifact\n");

		const aBytes = Buffer.from("%PDF-1.7\nreport");
		const bBytes = Buffer.from("log line\n".repeat(4_000));
		const a = {
			id: newId.image(),
			name: "report.pdf",
			mediaType: "application/pdf" as const,
			bytes: aBytes.byteLength,
			sha256: shaOf(aBytes),
		};
		const b = {
			id: newId.image(),
			name: "trace.txt",
			mediaType: "text/plain" as const,
			bytes: bBytes.byteLength,
			sha256: shaOf(bBytes),
		};
		const data = new Map<string, Uint8Array>([
			[a.id, aBytes],
			[b.id, bBytes],
		]);
		let fetches = 0;

		const first = await stageChatAssets({
			executionWs: ws,
			assets: [a, b],
			fetchBytes: async (asset) => {
				fetches += 1;
				return data.get(asset.id);
			},
		});
		assert.equal(first.staged, 2);
		assert.equal(first.downloaded, 2);
		assert.equal(first.removed, 0);
		assert.equal(fetches, 2);
		assert.deepEqual(
			readFileSync(join(ws.inboxPath, chatAssetStagePath(a))),
			aBytes,
		);
		assert.equal(existsSync(roomArtifactPath), true);

		// Second call skips both via SHA-256 match
		const second = await stageChatAssets({
			executionWs: ws,
			assets: [a, b],
			fetchBytes: async () => {
				fetches += 1;
				return undefined;
			},
		});
		assert.equal(second.staged, 2);
		assert.equal(second.downloaded, 0);
		assert.equal(second.removed, 0);
		assert.equal(fetches, 2);

		// Removing `b` prunes only b inside inbox/chat-assets and keeps Room Artifact intact
		const third = await stageChatAssets({
			executionWs: ws,
			assets: [a],
			fetchBytes: async () => undefined,
		});
		assert.equal(third.staged, 1);
		assert.equal(third.removed, 1);
		assert.equal(existsSync(join(ws.inboxPath, chatAssetStagePath(b))), false);
		assert.equal(existsSync(join(ws.inboxPath, chatAssetStagePath(a))), true);
		assert.equal(existsSync(roomArtifactPath), true);

		// cleanInboxArtifacts clears Room Artifacts while preserving inbox/chat-assets/
		cleanInboxArtifacts(ws.inboxPath);
		assert.equal(existsSync(roomArtifactPath), false);
		assert.equal(existsSync(join(ws.inboxPath, chatAssetStagePath(a))), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("stageChatAssets rejects hash mismatches and symlinked chat-assets directory", async () => {
	const root = mkdtempSync(join(tmpdir(), "pupa-chat-assets-sec-"));
	const outside = mkdtempSync(join(tmpdir(), "pupa-chat-assets-out-"));
	try {
		const ws = ensureExecutionWorkspace(executionWorkspace({ rootPath: root }));
		const payload = Buffer.from("expected");
		const asset = {
			id: newId.image(),
			name: "notes.txt",
			mediaType: "text/plain" as const,
			bytes: payload.byteLength,
			sha256: shaOf(payload),
		};
		await assert.rejects(
			stageChatAssets({
				executionWs: ws,
				assets: [asset],
				fetchBytes: async () => Buffer.from("tampered"),
			}),
			/SHA-256 mismatch/,
		);

		rmSync(join(ws.inboxPath, chatAssetsSubdir), {
			recursive: true,
			force: true,
		});
		symlinkSync(outside, join(ws.inboxPath, chatAssetsSubdir));
		await assert.rejects(
			stageChatAssets({
				executionWs: ws,
				assets: [asset],
				fetchBytes: async () => payload,
			}),
			/unsafe chat-assets/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("resolveArtifactStagingPaths keeps Room Artifacts named chat-assets/* disjoint from inbox/chat-assets", async () => {
	const artifacts = [
		{
			id: newId.artifact(),
			name: ArtifactName.parse("chat-assets/report.txt"),
			version: 1,
		},
		{
			id: newId.artifact(),
			name: ArtifactName.parse("artifacts/chat-assets/report.txt"),
			version: 1,
		},
		{
			id: newId.artifact(),
			name: ArtifactName.parse("chat-assets"),
			version: 1,
		},
		{
			id: newId.artifact(),
			name: ArtifactName.parse(`chat-assets/${"a".repeat(144)}.txt`),
			version: 1,
		},
	];
	const staged = resolveArtifactStagingPaths(artifacts);
	const unique = new Set(staged.map((entry) => entry.stagePath));
	assert.equal(unique.size, artifacts.length);
	for (const entry of staged) {
		assert.equal(
			isChatAssetInboxPath(entry.stagePath),
			false,
			`artifact ${entry.artifact.name} must not stage under chat-assets: ${entry.stagePath}`,
		);
	}

	// Verify stageChatAssets never prunes those remapped Room Artifacts
	const root = mkdtempSync(join(tmpdir(), "pupa-chat-assets-disjoint-"));
	try {
		const ws = ensureExecutionWorkspace(executionWorkspace({ rootPath: root }));
		for (const entry of staged) {
			const abs = join(ws.inboxPath, entry.stagePath);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, `body:${entry.artifact.name}`);
		}
		const chatBytes = Buffer.from("chat attachment");
		await stageChatAssets({
			executionWs: ws,
			assets: [
				{
					id: newId.image(),
					name: "note.txt",
					mediaType: "text/plain",
					bytes: chatBytes.byteLength,
					sha256: shaOf(chatBytes),
				},
			],
			fetchBytes: async () => chatBytes,
		});
		for (const entry of staged) {
			assert.equal(
				readFileSync(join(ws.inboxPath, entry.stagePath), "utf8"),
				`body:${entry.artifact.name}`,
			);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
