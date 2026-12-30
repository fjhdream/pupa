import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openAsBlob,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type {
	DeliveryId,
	ImageId,
} from "../../../../packages/contract/src/ids.ts";
import { imageFile } from "./images.ts";
import { isSafeObjectKey, objectKeys } from "./object-keys.ts";
import type { ObjectStore } from "./object-store.ts";
import {
	objectTransferPrefix,
	readTransferTicket,
	signTransferTicket,
	type TransferTicket,
} from "./transfer-tickets.ts";

function readSecret(path: string): Uint8Array | undefined {
	try {
		const secret = readFileSync(path);
		return secret.byteLength >= 32 ? secret : undefined;
	} catch {
		return undefined;
	}
}

function loadOrCreateTransferSecret(objectsRoot: string): Uint8Array {
	const secretPath = join(objectsRoot, ".transfer-secret");
	const existing = readSecret(secretPath);
	if (existing !== undefined) return existing;
	const created = randomBytes(32);
	try {
		writeFileSync(secretPath, created, { flag: "wx", mode: 0o600 });
		return created;
	} catch {
		// Another process wrote the file first, so its secret counts.
		return readSecret(secretPath) ?? created;
	}
}

function writeWhole(file: string, bytes: Uint8Array): void {
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(temp, bytes, { mode: 0o600 });
	renameSync(temp, file);
}

export interface DirectoryObjectStoreOptions {
	readonly dataDir: string;
	readonly secret?: Uint8Array;
	readonly stagingTtlMs?: number;
	readonly sweepIntervalMs?: number;
	readonly publicBaseUrl?: string;
	readonly now?: () => number;
}

export function createDirectoryObjectStore({
	dataDir,
	secret,
	stagingTtlMs = 24 * 60 * 60 * 1000,
	sweepIntervalMs = 60_000,
	publicBaseUrl,
	now = () => Date.now(),
}: DirectoryObjectStoreOptions): ObjectStore {
	const objectsRoot = resolve(dataDir, "objects");
	mkdirSync(join(objectsRoot, "staging"), { recursive: true });
	mkdirSync(join(objectsRoot, "committed"), { recursive: true });
	const resolvedSecret = secret ?? loadOrCreateTransferSecret(objectsRoot);

	function pathForKey(objectKey: string): string | undefined {
		if (!isSafeObjectKey(objectKey)) return undefined;
		const resolved = resolve(objectsRoot, objectKey);
		return resolved.startsWith(`${objectsRoot}${sep}`) ? resolved : undefined;
	}

	function urlFor(ticket: TransferTicket): string {
		const token = signTransferTicket(resolvedSecret, ticket);
		const relative = `${objectTransferPrefix}/${token}`;
		return publicBaseUrl === undefined
			? relative
			: new URL(relative, publicBaseUrl).href;
	}

	async function sweepExpiredStaging(nowMs = now()): Promise<number> {
		const stagingRoot = join(objectsRoot, "staging");
		if (!existsSync(stagingRoot)) return 0;
		let removed = 0;
		for (const deliveryEntry of readdirSync(stagingRoot, {
			withFileTypes: true,
		})) {
			if (!deliveryEntry.isDirectory()) continue;
			const dirPath = join(stagingRoot, deliveryEntry.name);
			let entries: string[];
			try {
				entries = readdirSync(dirPath);
			} catch {
				continue;
			}
			for (const name of entries) {
				const filePath = join(dirPath, name);
				try {
					const stat = statSync(filePath);
					if (stat.isFile() && stat.mtimeMs + stagingTtlMs <= nowMs) {
						rmSync(filePath, { force: true });
						removed += 1;
					}
				} catch {
					// It was promoted or deleted meanwhile.
				}
			}
		}
		return removed;
	}

	const timer =
		sweepIntervalMs > 0
			? setInterval(() => {
					void sweepExpiredStaging();
				}, sweepIntervalMs)
			: undefined;
	timer?.unref();

	function readBytes(
		objectKey: string,
		fallback?: { deliveryId: DeliveryId; imageId: ImageId },
	): Uint8Array | undefined {
		const files = [pathForKey(objectKey)];
		if (objectKey.startsWith("staging/")) {
			files.push(pathForKey(objectKey.replace(/^staging\//, "committed/")));
		}
		if (fallback !== undefined) {
			files.push(imageFile(dataDir, fallback.deliveryId, fallback.imageId));
		}
		for (const file of files) {
			if (file === undefined) continue;
			try {
				return readFileSync(file);
			} catch {
				// It is not here, so the next place counts.
			}
		}
		return undefined;
	}

	return {
		kind: "directory",
		...objectKeys,
		presignObjectUpload: async () => undefined,
		presignObjectDownload: async () => undefined,
		presignUpload: async ({
			objectKey,
			mediaType,
			bytes,
			expiresInSeconds = 900,
		}) => ({
			method: "PUT",
			url: urlFor({
				action: "put",
				objectKey,
				mediaType,
				bytes,
				expiresAtMs: now() + expiresInSeconds * 1000,
			}),
			headers: { "content-type": mediaType },
		}),
		presignDownload: async ({
			objectKey,
			image,
			deliveryId,
			directUrl = false,
			expiresInSeconds = 900,
		}) => {
			if (directUrl) {
				const file = pathForKey(objectKey);
				if (file === undefined || !existsSync(file)) return undefined;
				return {
					kind: "redirect",
					url: urlFor({
						action: "get",
						objectKey,
						mediaType: image.mediaType,
						name: image.name,
						expiresAtMs: now() + expiresInSeconds * 1000,
					}),
				};
			}
			const bytes = readBytes(
				objectKey,
				deliveryId === undefined
					? undefined
					: { deliveryId, imageId: image.id },
			);
			return bytes === undefined ? undefined : { kind: "bytes", bytes };
		},
		putObject: async (objectKey, bytes) => {
			const file = pathForKey(objectKey);
			if (file === undefined) {
				throw new Error(`Invalid object key ${objectKey}`);
			}
			writeWhole(file, bytes);
		},
		inspectObject: async (objectKey, headBytes = 16) => {
			const file = pathForKey(objectKey);
			if (file === undefined) return undefined;
			try {
				const stat = statSync(file);
				if (!stat.isFile()) return undefined;
				const length = Math.min(stat.size, headBytes);
				const buffer = Buffer.alloc(length);
				const fd = openSync(file, "r");
				try {
					readSync(fd, buffer, 0, length, 0);
				} finally {
					closeSync(fd);
				}
				return { bytes: stat.size, headerBytes: buffer };
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "ENOENT"
				) {
					return undefined;
				}
				throw error;
			}
		},
		readObject: async (objectKey, fallback) => readBytes(objectKey, fallback),
		streamObject: async (objectKey) => {
			const file = pathForKey(objectKey);
			if (file === undefined) return undefined;
			try {
				if (!statSync(file).isFile()) return undefined;
				const blob = await openAsBlob(file);
				return { body: blob.stream(), bytes: blob.size };
			} catch {
				return undefined;
			}
		},
		copyObject: async (sourceKey, targetKey) => {
			const from = pathForKey(sourceKey);
			const to = pathForKey(targetKey);
			if (from === undefined || to === undefined) return false;
			if (existsSync(to)) return true;
			if (!existsSync(from)) return false;
			writeWhole(to, readFileSync(from));
			return true;
		},
		deleteObject: async (objectKey) => {
			const file = pathForKey(objectKey);
			if (file !== undefined) rmSync(file, { force: true });
		},
		verifyTransferToken: (token, nowMs = now()) =>
			readTransferTicket(resolvedSecret, token, nowMs),
		sweepExpiredStaging,
		close: async () => {
			if (timer !== undefined) clearInterval(timer);
		},
	};
}
