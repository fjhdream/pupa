import { readFileSync } from "node:fs";
import { contentDispositionInline, imageFile } from "./images.ts";
import { objectKeys } from "./object-keys.ts";
import type { ObjectStore, PresignedUpload } from "./object-store.ts";
import {
	directTransferRule,
	installBucketRule,
	stagingExpiryRule,
} from "./s3-bucket-rules.ts";
import { presignS3Url, signedS3Fetch, uriEncode } from "./s3-signing.ts";

export interface S3ObjectStoreOptions {
	endpoint: string;
	publicEndpoint?: string;
	bucket: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	dataDir?: string;
	stagingExpirationDays?: number;
	configureLifecycle?: boolean;
	configureCors?: boolean;
	allowedOrigins?: readonly string[];
	now?: () => Date;
}

type Account = "bucket" | "region" | "accessKeyId" | "secretAccessKey";
type S3Request = Omit<
	Parameters<typeof signedS3Fetch>[0],
	Account | "endpoint" | "date"
>;
type S3Presign = Omit<
	Parameters<typeof presignS3Url>[0],
	Account | "endpoint" | "date" | "expiresInSeconds"
> & { expiresInSeconds?: number };

function totalBytesOf(response: Response, chunkLength: number): number {
	const contentRange = response.headers.get("content-range");
	if (contentRange !== null) {
		const match = /\/(\d+)$/.exec(contentRange.trim());
		if (match !== null) return Number(match[1]);
	}
	const contentLength = response.headers.get("content-length");
	if (contentLength !== null && Number.isFinite(Number(contentLength))) {
		return Number(contentLength);
	}
	return chunkLength;
}

export async function createS3ObjectStore({
	endpoint,
	publicEndpoint = endpoint,
	bucket,
	region,
	accessKeyId,
	secretAccessKey,
	dataDir,
	stagingExpirationDays = 1,
	configureLifecycle = true,
	configureCors = configureLifecycle,
	allowedOrigins,
	now = () => new Date(),
}: S3ObjectStoreOptions): Promise<ObjectStore> {
	const account = { bucket, region, accessKeyId, secretAccessKey };

	function send(request: S3Request): Promise<Response> {
		return signedS3Fetch({ ...account, endpoint, date: now(), ...request });
	}

	// For an answer whose status is all that counts.
	async function sendOnly(request: S3Request): Promise<Response> {
		const response = await send(request);
		await response.body?.cancel();
		return response;
	}

	function presign({ expiresInSeconds = 900, ...request }: S3Presign): string {
		return presignS3Url({
			...account,
			endpoint: publicEndpoint,
			date: now(),
			expiresInSeconds,
			...request,
		});
	}

	async function presignPut({
		objectKey,
		mediaType,
		expiresInSeconds,
	}: {
		objectKey: string;
		mediaType: string;
		expiresInSeconds?: number;
	}): Promise<PresignedUpload> {
		const headers = { "content-type": mediaType };
		return {
			method: "PUT",
			url: presign({
				method: "PUT",
				objectKey,
				expiresInSeconds,
				signedHeaders: headers,
			}),
			headers,
		};
	}

	function presignGet({
		objectKey,
		contentType,
		contentDisposition,
		expiresInSeconds,
	}: Parameters<ObjectStore["presignObjectDownload"]>[0]): string {
		const extraQuery: Array<readonly [string, string]> = [
			["response-cache-control", "private"],
		];
		if (contentDisposition !== undefined) {
			extraQuery.push(["response-content-disposition", contentDisposition]);
		}
		if (contentType !== undefined) {
			extraQuery.push(["response-content-type", contentType]);
		}
		return presign({ method: "GET", objectKey, expiresInSeconds, extraQuery });
	}

	if (configureLifecycle) {
		await installBucketRule(
			send,
			bucket,
			stagingExpiryRule(stagingExpirationDays),
		);
	}
	if (configureCors) {
		await installBucketRule(send, bucket, directTransferRule(allowedOrigins));
	}

	return {
		kind: "s3",
		...objectKeys,
		presignObjectUpload: presignPut,
		presignObjectDownload: async (input) => presignGet(input),
		presignUpload: presignPut,
		presignDownload: async ({ objectKey, image, expiresInSeconds }) => ({
			kind: "redirect",
			url: presignGet({
				objectKey,
				contentType: image.mediaType,
				contentDisposition: contentDispositionInline(image.name),
				expiresInSeconds,
			}),
		}),
		putObject: async (objectKey, bytes, mediaType) => {
			const response = await sendOnly({
				method: "PUT",
				objectKey,
				headers: { "content-type": mediaType },
				body: bytes,
			});
			if (!response.ok) {
				throw new Error(
					`S3 PUT ${objectKey} failed with HTTP ${response.status}.`,
				);
			}
		},
		inspectObject: async (objectKey, headBytes = 16) => {
			const response = await send({
				method: "GET",
				objectKey,
				headers: { range: `bytes=0-${Math.max(0, headBytes - 1)}` },
			});
			if (response.status === 404) {
				await response.body?.cancel();
				return undefined;
			}
			if (response.status === 416) {
				await response.body?.cancel();
				return {
					bytes: totalBytesOf(response, 0),
					headerBytes: new Uint8Array(0),
				};
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(
					`S3 GET ${objectKey} failed with HTTP ${response.status}.`,
				);
			}
			const headerBytes = new Uint8Array(await response.arrayBuffer());
			return {
				bytes: totalBytesOf(response, headerBytes.byteLength),
				headerBytes,
			};
		},
		streamObject: async (objectKey) => {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 30_000);
			const response = await send({
				method: "GET",
				objectKey,
				signal: controller.signal,
			}).finally(() => clearTimeout(timeout));
			if (!response.ok || response.body === null) {
				await response.body?.cancel();
				return undefined;
			}
			const length = response.headers.get("content-length");
			const bytes = Number(length);
			return {
				body: response.body,
				...(length !== null &&
				!response.headers.has("content-encoding") &&
				Number.isSafeInteger(bytes) &&
				bytes >= 0
					? { bytes }
					: {}),
			};
		},
		readObject: async (objectKey, fallback) => {
			let response = await send({ method: "GET", objectKey });
			if (response.status === 404 && objectKey.startsWith("staging/")) {
				await response.body?.cancel();
				response = await send({
					method: "GET",
					objectKey: objectKey.replace(/^staging\//, "committed/"),
				});
			}
			if (response.ok) return new Uint8Array(await response.arrayBuffer());
			await response.body?.cancel();
			if (
				response.status !== 404 ||
				fallback === undefined ||
				dataDir === undefined
			) {
				return undefined;
			}
			try {
				return new Uint8Array(
					readFileSync(
						imageFile(dataDir, fallback.deliveryId, fallback.imageId),
					),
				);
			} catch {
				return undefined;
			}
		},
		copyObject: async (sourceKey, targetKey) => {
			const copied = await sendOnly({
				method: "PUT",
				objectKey: targetKey,
				headers: {
					"x-amz-copy-source": `/${uriEncode(bucket)}/${uriEncode(sourceKey, false)}`,
				},
			});
			return copied.ok;
		},
		deleteObject: async (objectKey) => {
			await sendOnly({ method: "DELETE", objectKey });
		},
		close: async () => {},
	};
}
