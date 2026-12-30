import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttachmentMediaType } from "../../packages/contract/src/images.ts";
import type { RunImage } from "./runner.ts";

export const stageImageFiles = (
	files: readonly {
		id: string;
		name: string;
		mediaType: AttachmentMediaType;
		bytes: Uint8Array;
	}[],
): { dir: string; images: RunImage[] } | undefined => {
	if (files.length === 0) return undefined;
	const dir = mkdtempSync(join(tmpdir(), "pupa-images-"));
	try {
		// 0700, not 0600: a directory without the search bit cannot be opened.
		chmodSync(dir, 0o700);
		return {
			dir,
			images: files.map((file) => {
				const path = join(dir, file.id);
				writeFileSync(path, file.bytes, { mode: 0o600 });
				return {
					path,
					mediaType: file.mediaType,
					name: file.name,
					bytes: file.bytes.byteLength,
					delivery: "native-inline" as const,
				};
			}),
		};
	} catch (error) {
		// The caller learns the directory from the result, so nobody else can
		// remove it.
		removeStagedImages(dir);
		throw error;
	}
};

export const removeStagedImages = (dir: string | undefined) => {
	if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
};
