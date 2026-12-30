import { createHash, randomBytes } from "node:crypto";
import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { isChatAssetInboxPath } from "../../packages/contract/src/delivery-plan.ts";
import type {
	ArtifactId,
	RunId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import {
	CreatedWorkspaceArtifactUpload,
	type JobArtifactInput,
	JobArtifactList,
	machineIdempotencyKeyHeader,
	machinePaths,
	PublishedWorkspaceArtifact,
} from "../../packages/contract/src/machine-api.ts";
import {
	artifactLimits,
	artifactNameHeader,
	type RoomArtifact,
} from "../../packages/contract/src/workspaces.ts";
import {
	deleteWorkspaceFileIfUnchanged,
	type ExecutionWorkspace,
	hashWorkspaceFile,
	type LocalWorkspaceFile,
	readWorkspaceFileSnapshot,
	resolveArtifactStagingPaths,
	scanOutboxFilesChecked,
	WorkspaceScanLimitError,
} from "../runtime/workspace.ts";
import {
	createSyncClient,
	runHeaders,
	type SyncClient,
	type SyncLink,
} from "./sync-requests.ts";
import {
	assertSafeDirectory,
	downloadFile,
	removeFile,
	safeTargetPath,
} from "./synced-files.ts";

function listRelativeFiles(rootDir: string): string[] {
	const found: string[] = [];
	function walk(dir: string, prefix: string) {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			// Removed or unreadable.
			return;
		}
		for (const entry of entries) {
			const relPath = `${prefix}${entry.name}`;
			if (entry.isDirectory()) {
				walk(join(dir, entry.name), `${relPath}/`);
			} else if (entry.isFile() && entry.name !== ".DS_Store") {
				found.push(relPath);
			}
		}
	}
	walk(rootDir, "");
	return found;
}

export async function stageRoomArtifacts({
	workspaceId,
	artifacts,
	executionWs: { rootPath, inboxPath },
	...link
}: SyncLink & {
	workspaceId: WorkspaceId;
	artifacts: readonly JobArtifactInput[];
	executionWs: ExecutionWorkspace;
}): Promise<{ staged: number; downloaded: number; removed: number }> {
	const client = createSyncClient(link);
	assertSafeDirectory(rootPath);
	assertSafeDirectory(inboxPath);
	const stagedPlan = resolveArtifactStagingPaths(artifacts);
	const desiredPaths = new Set<string>(
		stagedPlan.map((entry) => entry.stagePath),
	);

	// Remove stale regular inbox files before writing replacements so path
	// shape changes (e.g. "foo" -> "foo/bar" or "foo/bar" -> "foo") do not
	// collide, while leaving any planted symlinks intact for safeTargetPath to
	// reject loudly.
	let removed = 0;
	for (const existing of listRelativeFiles(inboxPath)) {
		if (desiredPaths.has(existing) || isChatAssetInboxPath(existing)) continue;
		try {
			if (removeFile(join(inboxPath, existing), inboxPath)) removed += 1;
		} catch {
			// Inaccessible.
		}
	}

	let downloaded = 0;
	for (const { artifact, stagePath } of stagedPlan) {
		safeTargetPath(inboxPath, stagePath);
		const existingHash = hashWorkspaceFile({
			boundaryRoot: rootPath,
			targetRoot: inboxPath,
			relPath: stagePath,
			maxBytes: artifactLimits.maxBytes,
		});
		if (existingHash === artifact.sha256) continue;
		await downloadFile(client, {
			url:
				artifact.downloadUrl ??
				machinePaths.downloadWorkspaceArtifact(workspaceId, artifact.id),
			sha256: artifact.sha256,
			failure: `Failed to download artifact "${artifact.name}"`,
			mismatch: `SHA-256 mismatch while downloading artifact "${artifact.name}".`,
			boundaryRoot: rootPath,
			targetRoot: inboxPath,
			relPath: stagePath,
		});
		downloaded += 1;
	}

	return { staged: desiredPaths.size, downloaded, removed };
}

export async function fetchLatestArtifacts({
	workspaceId,
	artifactIds,
	...link
}: SyncLink & {
	workspaceId: WorkspaceId;
	artifactIds?: readonly ArtifactId[];
}): Promise<JobArtifactInput[]> {
	const path = machinePaths.workspaceArtifacts(workspaceId);
	const query =
		artifactIds === undefined
			? ""
			: `?${new URLSearchParams({ ids: artifactIds.join(",") })}`;
	const response = await createSyncClient(link).request(
		`${path}${query}`,
		"Failed to fetch workspace artifacts",
		{ method: "GET", requestClass: "sync-meta" },
	);
	return JobArtifactList.parse(await response.json()).artifacts;
}

// What a retry has in common with the attempt before it. The server publishes
// the same file from the same scope once.
function publishScope({
	runId,
	runEpoch = 0,
	syncId,
}: {
	runId?: RunId;
	runEpoch?: number;
	syncId?: WorkspaceSyncId;
}): string {
	if (runId !== undefined) return `run:${runId}:${runEpoch}`;
	if (syncId !== undefined) return `sync:${syncId}`;
	return `ad-hoc:${randomBytes(12).toString("hex")}`;
}

async function publishArtifact(
	client: SyncClient,
	workspaceId: WorkspaceId,
	{ path, mediaType }: LocalWorkspaceFile,
	bytes: Uint8Array,
	headers: Record<string, string>,
): Promise<RoomArtifact> {
	const payload = { name: path, mediaType, bytes: bytes.byteLength };
	const created = await client.openUpload(
		machinePaths.createWorkspaceArtifactUpload(workspaceId),
		`Failed to initiate outbox artifact upload "${path}"`,
		payload,
		CreatedWorkspaceArtifactUpload,
	);
	let response: Response;
	if (created !== undefined && created.upload !== null) {
		await client.sendUpload(
			created.upload,
			`Failed to upload outbox artifact "${path}"`,
			bytes,
		);
		response = await client.postJson(
			machinePaths.completeWorkspaceArtifactUpload(
				workspaceId,
				created.artifactId,
			),
			`Failed to complete outbox artifact "${path}"`,
			payload,
			headers,
		);
	} else {
		response = await client.request(
			machinePaths.publishWorkspaceArtifact(workspaceId),
			`Failed to publish outbox artifact "${path}"`,
			{
				method: "POST",
				headers: {
					"content-type": mediaType,
					[artifactNameHeader]: encodeURIComponent(path),
					...headers,
				},
				body: Uint8Array.from(bytes),
				requestClass: "blob-transfer",
			},
		);
	}
	return PublishedWorkspaceArtifact.parse(await response.json()).artifact;
}

export async function publishOutboxArtifacts({
	workspaceId,
	runId,
	runEpoch,
	syncId,
	executionWs: { rootPath, outboxPath },
	...link
}: SyncLink & {
	workspaceId: WorkspaceId;
	runId?: RunId;
	runEpoch?: number;
	syncId?: WorkspaceSyncId;
	executionWs: ExecutionWorkspace;
}): Promise<RoomArtifact[]> {
	const client = createSyncClient(link);
	const scanned = scanOutboxFilesChecked(outboxPath);
	if (scanned.truncated !== null) {
		throw new WorkspaceScanLimitError(scanned.truncated);
	}
	const keyScope = publishScope({ runId, runEpoch, syncId });

	const published: RoomArtifact[] = [];
	for (const file of scanned.files) {
		const source = {
			boundaryRoot: rootPath,
			targetRoot: outboxPath,
			relPath: file.path,
			maxBytes: artifactLimits.maxBytes,
		};
		const before = readWorkspaceFileSnapshot(source);
		if (before === undefined) continue;
		const idempotencyKey = createHash("sha256")
			.update(`${keyScope}\0${file.path}\0${before.sha256}`)
			.digest("hex");
		published.push(
			await publishArtifact(client, workspaceId, file, before.bytes, {
				[machineIdempotencyKeyHeader]: idempotencyKey,
				...runHeaders(runId, runEpoch),
			}),
		);
		deleteWorkspaceFileIfUnchanged({ ...source, expected: before });
	}
	return published;
}
