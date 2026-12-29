import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
	type AttachmentDescriptor,
	chatAssetStagePath,
	chatAssetsSubdir,
} from "../../packages/contract/src/delivery-plan.ts";
import { attachmentLimits } from "../../packages/contract/src/images.ts";
import type { ExecutionWorkspace } from "./workspace.ts";
import {
	hashWorkspaceFile,
	materializeWorkspaceFile,
	readWorkspaceFileSnapshot,
} from "./workspace-files.ts";

const sha256Hex = (bytes: Uint8Array): string =>
	createHash("sha256").update(bytes).digest("hex");

const withinStrict = (base: string, target: string): boolean => {
	const root = resolve(base);
	const resolved = resolve(target);
	return resolved.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
};

const assertSafeDir = (dir: string, label: string) => {
	const resolved = resolve(dir);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(resolved);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") {
			mkdirSync(resolved, { recursive: true });
			stat = lstatSync(resolved);
		} else {
			throw error;
		}
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error(`Refusing to use unsafe ${label} directory: ${resolved}`);
	}
};

// Removes stale Room Artifact entries from inbox/ while keeping inbox/chat-assets/
// untouched so Room Artifacts and Chat Assets own disjoint subtrees.
export const cleanInboxArtifacts = (inboxPath: string): void => {
	assertSafeDir(inboxPath, "inbox");
	for (const entry of readdirSync(inboxPath)) {
		if (entry === chatAssetsSubdir) continue;
		const full = join(inboxPath, entry);
		if (!withinStrict(inboxPath, full)) continue;
		rmSync(full, { recursive: true, force: true });
	}
};

export type StageChatAssetsResult = {
	staged: number;
	downloaded: number;
	removed: number;
	paths: Map<string, string>;
};

export const stageChatAssets = async <T extends AttachmentDescriptor>({
	executionWs,
	assets,
	fetchBytes,
	modePolicy = "user",
	skipMissing = false,
	signal,
}: {
	executionWs: ExecutionWorkspace;
	assets: readonly T[];
	fetchBytes: (
		asset: T,
		signal?: AbortSignal,
	) => Promise<Uint8Array | undefined>;
	modePolicy?: "private" | "user";
	skipMissing?: boolean;
	signal?: AbortSignal;
}): Promise<StageChatAssetsResult> => {
	assertSafeDir(executionWs.rootPath, "workspace root");
	assertSafeDir(executionWs.inboxPath, "inbox");
	const assetsDir = join(executionWs.inboxPath, chatAssetsSubdir);
	assertSafeDir(assetsDir, "chat-assets");

	const plan: Array<{ asset: T; stagePath: string; fileName: string }> = [];
	const seenStagePaths = new Set<string>();
	for (const asset of assets) {
		const stagePath = chatAssetStagePath(asset);
		if (seenStagePaths.has(stagePath)) continue;
		seenStagePaths.add(stagePath);
		const fileName = stagePath.slice(`${chatAssetsSubdir}/`.length);
		plan.push({ asset, stagePath, fileName });
	}

	const desiredNames = new Set(plan.map((entry) => entry.fileName));
	let removed = 0;
	for (const entry of readdirSync(assetsDir)) {
		if (desiredNames.has(entry)) continue;
		const abs = resolve(assetsDir, entry);
		if (!withinStrict(assetsDir, abs)) continue;
		try {
			const stat = lstatSync(abs);
			if (!stat.isFile()) continue;
			unlinkSync(abs);
			removed += 1;
		} catch {
			// Ignore if already removed.
		}
	}

	let downloaded = 0;
	const paths = new Map<string, string>();
	for (const { asset, stagePath } of plan) {
		if (signal?.aborted) {
			throw signal.reason ?? new Error("aborted");
		}
		const targetPath = join(executionWs.inboxPath, stagePath);
		let upToDate = false;
		if (asset.sha256 !== undefined) {
			const existingHash = hashWorkspaceFile({
				boundaryRoot: executionWs.rootPath,
				targetRoot: executionWs.inboxPath,
				relPath: stagePath,
				maxBytes: attachmentLimits.maxBytes,
			});
			upToDate = existingHash === asset.sha256;
		} else {
			const snapshot = readWorkspaceFileSnapshot({
				boundaryRoot: executionWs.rootPath,
				targetRoot: executionWs.inboxPath,
				relPath: stagePath,
				maxBytes: attachmentLimits.maxBytes,
			});
			upToDate = snapshot !== undefined && snapshot.size === asset.bytes;
		}
		if (upToDate) {
			paths.set(asset.id, targetPath);
			continue;
		}
		const bytes = await fetchBytes(asset, signal);
		if (bytes === undefined) {
			if (skipMissing) continue;
			throw new Error(`Chat asset "${asset.name}" could not be loaded.`);
		}
		if (bytes.byteLength !== asset.bytes) {
			throw new Error(
				`Byte length mismatch while staging chat asset "${asset.name}".`,
			);
		}
		if (asset.sha256 !== undefined && sha256Hex(bytes) !== asset.sha256) {
			throw new Error(
				`SHA-256 mismatch while staging chat asset "${asset.name}".`,
			);
		}
		materializeWorkspaceFile({
			boundaryRoot: executionWs.rootPath,
			targetRoot: executionWs.inboxPath,
			relPath: stagePath,
			bytes,
			modePolicy,
		});
		downloaded += 1;
		paths.set(asset.id, targetPath);
	}

	return {
		staged: paths.size,
		downloaded,
		removed,
		paths,
	};
};
