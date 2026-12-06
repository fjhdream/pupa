import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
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
import { z } from "zod";
import type {
	ArtifactId,
	DeliveryId,
	ImageId,
	WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import {
	ImageMediaType,
	type MessageImage,
} from "../../../../packages/contract/src/images.ts";
import type { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
import { contentDispositionInline, imageFile } from "./images.ts";

export type PresignedUpload = {
	method: "PUT";
	url: string;
	headers: Record<string, string>;
};

export type DownloadResolution =
	| { kind: "redirect"; url: string }
	| { kind: "bytes"; bytes: Uint8Array };

export type StoredObjectHead = {
	bytes: number;
	headerBytes: Uint8Array;
};

export type TransferTicket =
	| {
			action: "put";
			objectKey: string;
			mediaType: ImageMediaType;
			bytes: number;
			expiresAtMs: number;
	  }
	| {
			action: "get";
			objectKey: string;
			mediaType: ImageMediaType;
			name: string;
			expiresAtMs: number;
	  };

export type ObjectStore = {
	readonly kind: "s3" | "directory";
	stagingKey(deliveryId: DeliveryId, imageId: ImageId): string;
	committedKey(deliveryId: DeliveryId, imageId: ImageId): string;
	artifactKey(deliveryId: DeliveryId, artifactId: ArtifactId): string;
	workspaceBlobKey(workspaceId: WorkspaceId, sha256: Sha256): string;
	presignUpload(input: {
		objectKey: string;
		mediaType: ImageMediaType;
		bytes: number;
		expiresInSeconds?: number;
	}): Promise<PresignedUpload>;
	presignDownload(input: {
		objectKey: string;
		image: MessageImage;
		deliveryId?: DeliveryId;
		directUrl?: boolean;
		expiresInSeconds?: number;
	}): Promise<DownloadResolution | undefined>;
	putObject(
		objectKey: string,
		bytes: Uint8Array,
		mediaType: string,
	): Promise<void>;
	inspectObject(
		objectKey: string,
		headBytes?: number,
	): Promise<StoredObjectHead | undefined>;
	readObject(
		objectKey: string,
		fallback?: { deliveryId: DeliveryId; imageId: ImageId },
	): Promise<Uint8Array | undefined>;
	copyObject(sourceKey: string, targetKey: string): Promise<boolean>;
	promoteToCommitted(
		stagingKey: string,
		committedKey: string,
	): Promise<boolean>;
	deleteObject(objectKey: string): Promise<void>;
	verifyTransferToken?(
		token: string,
		nowMs?: number,
	): TransferTicket | undefined;
	sweepExpiredStaging?(nowMs?: number): Promise<number>;
	close(): Promise<void>;
};

const TransferTicketSchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("put"),
		objectKey: z.string().min(1),
		mediaType: ImageMediaType,
		bytes: z.number().int().positive(),
		expiresAtMs: z.number().int().positive(),
	}),
	z.object({
		action: z.literal("get"),
		objectKey: z.string().min(1),
		mediaType: ImageMediaType,
		name: z.string().min(1),
		expiresAtMs: z.number().int().positive(),
	}),
]);

export const objectTransferPrefix = "/object-transfer";

const safeObjectKey = (key: string): boolean =>
	/^(staging|committed|artifacts)\/[a-z0-9_]+\/[a-z0-9_]+$/i.test(key) ||
	/^workspaces\/[a-z0-9_]+\/blobs\/[0-9a-f]{64}$/.test(key);

const loadOrCreateTransferSecret = (objectsRoot: string): Uint8Array => {
	const secretPath = join(objectsRoot, ".transfer-secret");
	try {
		const existing = readFileSync(secretPath);
		if (existing.byteLength >= 32) return existing;
	} catch {}
	const created = randomBytes(32);
	try {
		writeFileSync(secretPath, created, { flag: "wx", mode: 0o600 });
		return created;
	} catch {
		try {
			const raced = readFileSync(secretPath);
			if (raced.byteLength >= 32) return raced;
		} catch {}
		return created;
	}
};

export const createDirectoryObjectStore = ({
	dataDir,
	secret,
	stagingTtlMs = 24 * 60 * 60 * 1000,
	sweepIntervalMs = 60_000,
	publicBaseUrl,
	now = () => Date.now(),
}: {
	dataDir: string;
	secret?: Uint8Array;
	stagingTtlMs?: number;
	sweepIntervalMs?: number;
	publicBaseUrl?: string;
	now?: () => number;
}): ObjectStore => {
	const objectsRoot = resolve(dataDir, "objects");
	mkdirSync(join(objectsRoot, "staging"), { recursive: true });
	mkdirSync(join(objectsRoot, "committed"), { recursive: true });
	const resolvedSecret = secret ?? loadOrCreateTransferSecret(objectsRoot);

	const pathForKey = (objectKey: string): string | undefined => {
		if (!safeObjectKey(objectKey)) return undefined;
		const resolved = resolve(objectsRoot, objectKey);
		return resolved.startsWith(`${objectsRoot}${sep}`) ? resolved : undefined;
	};

	const signTicket = (ticket: TransferTicket): string => {
		const body = Buffer.from(JSON.stringify(ticket), "utf8").toString(
			"base64url",
		);
		const sig = createHmac("sha256", resolvedSecret)
			.update(body)
			.digest("base64url");
		return `${body}.${sig}`;
	};

	const verifyTransferToken = (
		token: string,
		nowMs = now(),
	): TransferTicket | undefined => {
		const dot = token.indexOf(".");
		if (dot <= 0 || dot !== token.lastIndexOf(".")) return undefined;
		const body = token.slice(0, dot);
		const givenSig = token.slice(dot + 1);
		const expectedSig = createHmac("sha256", resolvedSecret)
			.update(body)
			.digest("base64url");
		const givenBytes = Buffer.from(givenSig, "utf8");
		const expectedBytes = Buffer.from(expectedSig, "utf8");
		if (
			givenBytes.byteLength !== expectedBytes.byteLength ||
			!timingSafeEqual(givenBytes, expectedBytes)
		) {
			return undefined;
		}
		try {
			const jsonText = Buffer.from(body, "base64url").toString("utf8");
			const parsed = TransferTicketSchema.safeParse(JSON.parse(jsonText));
			if (!parsed.success) return undefined;
			if (parsed.data.expiresAtMs <= nowMs) return undefined;
			if (!safeObjectKey(parsed.data.objectKey)) return undefined;
			return parsed.data;
		} catch {
			return undefined;
		}
	};

	const urlForToken = (token: string) => {
		const relative = `${objectTransferPrefix}/${token}`;
		return publicBaseUrl === undefined
			? relative
			: new URL(relative, publicBaseUrl).href;
	};

	const sweepExpiredStaging = async (nowMs = now()): Promise<number> => {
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
				} catch {}
			}
		}
		return removed;
	};

	const timer =
		sweepIntervalMs > 0
			? setInterval(() => {
					void sweepExpiredStaging();
				}, sweepIntervalMs)
			: undefined;
	timer?.unref();

	const readBytes = (
		objectKey: string,
		fallback?: { deliveryId: DeliveryId; imageId: ImageId },
	): Uint8Array | undefined => {
		const candidates = objectKey.startsWith("staging/")
			? [objectKey, objectKey.replace(/^staging\//, "committed/")]
			: [objectKey];
		for (const candidate of candidates) {
			const file = pathForKey(candidate);
			if (file !== undefined && existsSync(file)) {
				try {
					return readFileSync(file);
				} catch {}
			}
		}
		if (fallback !== undefined) {
			const legacy = imageFile(dataDir, fallback.deliveryId, fallback.imageId);
			try {
				return readFileSync(legacy);
			} catch {}
		}
		return undefined;
	};

	return {
		kind: "directory",
		stagingKey: (deliveryId, imageId) => `staging/${deliveryId}/${imageId}`,
		committedKey: (deliveryId, imageId) => `committed/${deliveryId}/${imageId}`,
		artifactKey: (deliveryId, artifactId) =>
			`artifacts/${deliveryId}/${artifactId}`,
		workspaceBlobKey: (workspaceId, sha256) =>
			`workspaces/${workspaceId}/blobs/${sha256}`,
		presignUpload: async ({
			objectKey,
			mediaType,
			bytes,
			expiresInSeconds = 900,
		}) => ({
			method: "PUT",
			url: urlForToken(
				signTicket({
					action: "put",
					objectKey,
					mediaType,
					bytes,
					expiresAtMs: now() + expiresInSeconds * 1000,
				}),
			),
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
					url: urlForToken(
						signTicket({
							action: "get",
							objectKey,
							mediaType: image.mediaType,
							name: image.name,
							expiresAtMs: now() + expiresInSeconds * 1000,
						}),
					),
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
			if (file === undefined)
				throw new Error(`Invalid object key ${objectKey}`);
			mkdirSync(dirname(file), { recursive: true });
			const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
			writeFileSync(temp, bytes, { mode: 0o600 });
			renameSync(temp, file);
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
		copyObject: async (sourceKey, targetKey) => {
			const from = pathForKey(sourceKey);
			const to = pathForKey(targetKey);
			if (from === undefined || to === undefined) return false;
			if (existsSync(to)) return true;
			if (!existsSync(from)) return false;
			mkdirSync(dirname(to), { recursive: true });
			const temp = `${to}.${randomBytes(6).toString("hex")}.tmp`;
			writeFileSync(temp, readFileSync(from), { mode: 0o600 });
			renameSync(temp, to);
			return true;
		},
		promoteToCommitted: async (stagingKey, committedKey) => {
			const from = pathForKey(stagingKey);
			const to = pathForKey(committedKey);
			if (from === undefined || to === undefined) return false;
			if (existsSync(to)) {
				rmSync(from, { force: true });
				return true;
			}
			if (!existsSync(from)) return false;
			mkdirSync(dirname(to), { recursive: true });
			renameSync(from, to);
			return true;
		},
		deleteObject: async (objectKey) => {
			const file = pathForKey(objectKey);
			if (file !== undefined) rmSync(file, { force: true });
		},
		verifyTransferToken,
		sweepExpiredStaging,
		close: async () => {
			if (timer !== undefined) clearInterval(timer);
		},
	};
};

export type S3ObjectStoreOptions = {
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
};

const escapeXml = (value: string): string =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");

const xmlRuleId = (ruleXml: string): string | undefined =>
	/<ID>([\s\S]*?)<\/ID>/.exec(ruleXml)?.[1]?.trim();

const compactXml = (xml: string): string => xml.replace(/\s+/g, "");

const uriEncode = (input: string, encodeSlash = true): string => {
	const encoded = encodeURIComponent(input).replace(
		/[!'()*]/g,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return encodeSlash ? encoded : encoded.replaceAll("%2F", "/");
};

const sha256Hex = (data: string | Uint8Array): string =>
	createHash("sha256").update(data).digest("hex");

const hmacSha256 = (key: string | Uint8Array, data: string): Buffer =>
	createHmac("sha256", key).update(data).digest();

const amzDates = (date: Date) => {
	const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
	return { amzDate: iso, dateStamp: iso.slice(0, 8) };
};

const signingKey = (
	secretAccessKey: string,
	dateStamp: string,
	region: string,
) => {
	const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
	const kRegion = hmacSha256(kDate, region);
	const kService = hmacSha256(kRegion, "s3");
	return hmacSha256(kService, "aws4_request");
};

const buildS3Url = (
	baseEndpoint: string,
	bucket: string,
	objectKey?: string,
) => {
	const base = baseEndpoint.replace(/\/+$/, "");
	const encodedBucket = uriEncode(bucket);
	const path =
		objectKey === undefined
			? `/${encodedBucket}`
			: `/${encodedBucket}/${uriEncode(objectKey, false)}`;
	return new URL(`${base}${path}`);
};

const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const canonicalQuery = (params: ReadonlyArray<readonly [string, string]>) =>
	[...params]
		.map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
		.sort((a, b) =>
			a[0] === b[0] ? compareAscii(a[1], b[1]) : compareAscii(a[0], b[0]),
		)
		.map(([k, v]) => `${k}=${v}`)
		.join("&");

const presignS3Url = ({
	method,
	endpoint,
	bucket,
	objectKey,
	region,
	accessKeyId,
	secretAccessKey,
	date,
	expiresInSeconds,
	signedHeaders = {},
	extraQuery = [],
}: {
	method: "PUT" | "GET";
	endpoint: string;
	bucket: string;
	objectKey: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	date: Date;
	expiresInSeconds: number;
	signedHeaders?: Readonly<Record<string, string>>;
	extraQuery?: ReadonlyArray<readonly [string, string]>;
}): string => {
	const url = buildS3Url(endpoint, bucket, objectKey);
	const { amzDate, dateStamp } = amzDates(date);
	const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
	const allHeaders: Record<string, string> = { host: url.host };
	for (const [k, v] of Object.entries(signedHeaders)) {
		allHeaders[k.toLowerCase()] = v.trim();
	}
	const sortedHeaderNames = Object.keys(allHeaders).sort();
	const canonicalHeaders = sortedHeaderNames
		.map((name) => `${name}:${allHeaders[name]}\n`)
		.join("");
	const signedHeadersList = sortedHeaderNames.join(";");

	const queryEntries: Array<readonly [string, string]> = [
		...extraQuery,
		["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
		["X-Amz-Credential", `${accessKeyId}/${credentialScope}`],
		["X-Amz-Date", amzDate],
		["X-Amz-Expires", String(expiresInSeconds)],
		["X-Amz-SignedHeaders", signedHeadersList],
	];
	const queryString = canonicalQuery(queryEntries);
	const canonicalRequest = [
		method,
		url.pathname,
		queryString,
		canonicalHeaders,
		signedHeadersList,
		"UNSIGNED-PAYLOAD",
	].join("\n");
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		credentialScope,
		sha256Hex(canonicalRequest),
	].join("\n");
	const signature = createHmac(
		"sha256",
		signingKey(secretAccessKey, dateStamp, region),
	)
		.update(stringToSign)
		.digest("hex");
	return `${url.origin}${url.pathname}?${queryString}&X-Amz-Signature=${signature}`;
};

const signedS3Fetch = async ({
	method,
	endpoint,
	bucket,
	objectKey,
	query = [],
	headers = {},
	body,
	region,
	accessKeyId,
	secretAccessKey,
	date,
}: {
	method: "PUT" | "GET" | "DELETE" | "HEAD";
	endpoint: string;
	bucket: string;
	objectKey?: string;
	query?: ReadonlyArray<readonly [string, string]>;
	headers?: Readonly<Record<string, string>>;
	body?: Uint8Array | string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	date: Date;
}): Promise<Response> => {
	const url = buildS3Url(endpoint, bucket, objectKey);
	const { amzDate, dateStamp } = amzDates(date);
	const payloadBytes =
		body === undefined
			? new Uint8Array(0)
			: typeof body === "string"
				? Buffer.from(body, "utf8")
				: body;
	const payloadHash = sha256Hex(payloadBytes);
	const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

	const lowerHeaders: Record<string, string> = {
		host: url.host,
		"x-amz-content-sha256": payloadHash,
		"x-amz-date": amzDate,
	};
	for (const [k, v] of Object.entries(headers)) {
		lowerHeaders[k.toLowerCase()] = v.trim();
	}
	const sortedHeaderNames = Object.keys(lowerHeaders).sort();
	const canonicalHeaders = sortedHeaderNames
		.map((name) => `${name}:${lowerHeaders[name]}\n`)
		.join("");
	const signedHeadersList = sortedHeaderNames.join(";");
	const queryString = canonicalQuery(query);
	const canonicalRequest = [
		method,
		url.pathname,
		queryString,
		canonicalHeaders,
		signedHeadersList,
		payloadHash,
	].join("\n");
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		credentialScope,
		sha256Hex(canonicalRequest),
	].join("\n");
	const signature = createHmac(
		"sha256",
		signingKey(secretAccessKey, dateStamp, region),
	)
		.update(stringToSign)
		.digest("hex");
	const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeadersList}, Signature=${signature}`;

	const requestHeaders: Record<string, string> = {
		...headers,
		"x-amz-content-sha256": payloadHash,
		"x-amz-date": amzDate,
		authorization,
	};
	const targetUrl =
		queryString === ""
			? `${url.origin}${url.pathname}`
			: `${url.origin}${url.pathname}?${queryString}`;
	return fetch(targetUrl, {
		method,
		headers: requestHeaders,
		body: body === undefined ? undefined : Uint8Array.from(payloadBytes),
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
};

export const createS3ObjectStore = async ({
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
}: S3ObjectStoreOptions): Promise<ObjectStore> => {
	if (configureLifecycle) {
		const ruleId = "pupa-expire-uncommitted-staging";
		const pupaRule = [
			"<Rule>",
			`<ID>${ruleId}</ID>`,
			"<Filter><Prefix>staging/</Prefix></Filter>",
			"<Status>Enabled</Status>",
			`<Expiration><Days>${stagingExpirationDays}</Days></Expiration>`,
			"</Rule>",
		].join("");
		const existingRes = await signedS3Fetch({
			method: "GET",
			endpoint,
			bucket,
			query: [["lifecycle", ""]],
			region,
			accessKeyId,
			secretAccessKey,
			date: now(),
		});
		let rootAttrs = "";
		let keptRules: string[] = [];
		let needsPut = true;
		if (existingRes.status === 404) {
			await existingRes.body?.cancel();
		} else if (existingRes.ok) {
			const existingXml = await existingRes.text();
			rootAttrs =
				/<LifecycleConfiguration([^>]*)>/.exec(existingXml)?.[1] ?? "";
			const rules = existingXml.match(/<Rule\b[^>]*>[\s\S]*?<\/Rule>/g) ?? [];
			if (
				rules.some(
					(rule) =>
						xmlRuleId(rule) === ruleId &&
						compactXml(rule) === compactXml(pupaRule),
				)
			) {
				needsPut = false;
			}
			keptRules = rules.filter((rule) => xmlRuleId(rule) !== ruleId);
		} else {
			await existingRes.body?.cancel();
			throw new Error(
				`Failed to read S3 lifecycle rules on bucket ${bucket} (HTTP ${existingRes.status}).`,
			);
		}
		if (needsPut) {
			const xml = [
				'<?xml version="1.0" encoding="UTF-8"?>',
				`<LifecycleConfiguration${rootAttrs}>`,
				...keptRules,
				pupaRule,
				"</LifecycleConfiguration>",
			].join("");
			const md5 = createHash("md5").update(xml, "utf8").digest("base64");
			const response = await signedS3Fetch({
				method: "PUT",
				endpoint,
				bucket,
				query: [["lifecycle", ""]],
				headers: {
					"content-type": "application/xml",
					"content-md5": md5,
				},
				body: xml,
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			});
			await response.body?.cancel();
			if (!response.ok) {
				throw new Error(
					`Failed to configure S3 lifecycle rule on bucket ${bucket} (HTTP ${response.status}).`,
				);
			}
		}
	}

	if (configureCors) {
		const corsRuleId = "pupa-direct-object-transfer";
		const origins =
			allowedOrigins !== undefined && allowedOrigins.length > 0
				? allowedOrigins
				: ["*"];
		const pupaCorsRule = [
			"<CORSRule>",
			`<ID>${corsRuleId}</ID>`,
			...origins.map(
				(origin) => `<AllowedOrigin>${escapeXml(origin)}</AllowedOrigin>`,
			),
			"<AllowedMethod>PUT</AllowedMethod>",
			"<AllowedMethod>GET</AllowedMethod>",
			"<AllowedMethod>HEAD</AllowedMethod>",
			"<AllowedHeader>*</AllowedHeader>",
			"<ExposeHeader>ETag</ExposeHeader>",
			"<ExposeHeader>Content-Length</ExposeHeader>",
			"<ExposeHeader>Content-Range</ExposeHeader>",
			"<MaxAgeSeconds>3600</MaxAgeSeconds>",
			"</CORSRule>",
		].join("");
		const existingCorsRes = await signedS3Fetch({
			method: "GET",
			endpoint,
			bucket,
			query: [["cors", ""]],
			region,
			accessKeyId,
			secretAccessKey,
			date: now(),
		});
		let rootAttrs = "";
		let keptRules: string[] = [];
		let needsPut = true;
		if (existingCorsRes.status === 404) {
			await existingCorsRes.body?.cancel();
		} else if (existingCorsRes.ok) {
			const existingXml = await existingCorsRes.text();
			rootAttrs = /<CORSConfiguration([^>]*)>/.exec(existingXml)?.[1] ?? "";
			const rules =
				existingXml.match(/<CORSRule\b[^>]*>[\s\S]*?<\/CORSRule>/g) ?? [];
			if (
				rules.some(
					(rule) =>
						xmlRuleId(rule) === corsRuleId &&
						compactXml(rule) === compactXml(pupaCorsRule),
				)
			) {
				needsPut = false;
			}
			keptRules = rules.filter((rule) => xmlRuleId(rule) !== corsRuleId);
		} else {
			await existingCorsRes.body?.cancel();
			throw new Error(
				`Failed to read S3 CORS rules on bucket ${bucket} (HTTP ${existingCorsRes.status}).`,
			);
		}
		if (needsPut) {
			const xml = [
				'<?xml version="1.0" encoding="UTF-8"?>',
				`<CORSConfiguration${rootAttrs}>`,
				...keptRules,
				pupaCorsRule,
				"</CORSConfiguration>",
			].join("");
			const md5 = createHash("md5").update(xml, "utf8").digest("base64");
			const response = await signedS3Fetch({
				method: "PUT",
				endpoint,
				bucket,
				query: [["cors", ""]],
				headers: {
					"content-type": "application/xml",
					"content-md5": md5,
				},
				body: xml,
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			});
			await response.body?.cancel();
			if (!response.ok) {
				throw new Error(
					`Failed to configure S3 CORS rule on bucket ${bucket} (HTTP ${response.status}).`,
				);
			}
		}
	}

	const parseTotalBytes = (response: Response, chunkLength: number): number => {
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
	};

	return {
		kind: "s3",
		stagingKey: (deliveryId, imageId) => `staging/${deliveryId}/${imageId}`,
		committedKey: (deliveryId, imageId) => `committed/${deliveryId}/${imageId}`,
		artifactKey: (deliveryId, artifactId) =>
			`artifacts/${deliveryId}/${artifactId}`,
		workspaceBlobKey: (workspaceId, sha256) =>
			`workspaces/${workspaceId}/blobs/${sha256}`,
		presignUpload: async ({
			objectKey,
			mediaType,
			expiresInSeconds = 900,
		}) => ({
			method: "PUT",
			url: presignS3Url({
				method: "PUT",
				endpoint: publicEndpoint,
				bucket,
				objectKey,
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
				expiresInSeconds,
				signedHeaders: { "content-type": mediaType },
			}),
			headers: { "content-type": mediaType },
		}),
		presignDownload: async ({ objectKey, image, expiresInSeconds = 900 }) => ({
			kind: "redirect",
			url: presignS3Url({
				method: "GET",
				endpoint: publicEndpoint,
				bucket,
				objectKey,
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
				expiresInSeconds,
				extraQuery: [
					["response-cache-control", "private"],
					[
						"response-content-disposition",
						contentDispositionInline(image.name),
					],
					["response-content-type", image.mediaType],
				],
			}),
		}),
		putObject: async (objectKey, bytes, mediaType) => {
			const response = await signedS3Fetch({
				method: "PUT",
				endpoint,
				bucket,
				objectKey,
				headers: { "content-type": mediaType },
				body: bytes,
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			});
			await response.body?.cancel();
			if (!response.ok) {
				throw new Error(
					`S3 PUT ${objectKey} failed with HTTP ${response.status}.`,
				);
			}
		},
		inspectObject: async (objectKey, headBytes = 16) => {
			const response = await signedS3Fetch({
				method: "GET",
				endpoint,
				bucket,
				objectKey,
				headers: { range: `bytes=0-${Math.max(0, headBytes - 1)}` },
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			});
			if (response.status === 404) {
				await response.body?.cancel();
				return undefined;
			}
			if (response.status === 416) {
				const totalBytes = parseTotalBytes(response, 0);
				await response.body?.cancel();
				return { bytes: totalBytes, headerBytes: new Uint8Array(0) };
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(
					`S3 GET ${objectKey} failed with HTTP ${response.status}.`,
				);
			}
			const headerBytes = new Uint8Array(await response.arrayBuffer());
			return {
				bytes: parseTotalBytes(response, headerBytes.byteLength),
				headerBytes,
			};
		},
		readObject: async (objectKey, fallback) => {
			const fetchObject = (key: string) =>
				signedS3Fetch({
					method: "GET",
					endpoint,
					bucket,
					objectKey: key,
					region,
					accessKeyId,
					secretAccessKey,
					date: now(),
				});
			let response = await fetchObject(objectKey);
			if (response.status === 404 && objectKey.startsWith("staging/")) {
				await response.body?.cancel();
				response = await fetchObject(
					objectKey.replace(/^staging\//, "committed/"),
				);
			}
			if (!response.ok) {
				const missing = response.status === 404;
				await response.body?.cancel();
				if (missing && fallback !== undefined && dataDir !== undefined) {
					try {
						return new Uint8Array(
							readFileSync(
								imageFile(dataDir, fallback.deliveryId, fallback.imageId),
							),
						);
					} catch {
						return undefined;
					}
				}
				return undefined;
			}
			return new Uint8Array(await response.arrayBuffer());
		},
		copyObject: async (sourceKey, targetKey) => {
			const copied = await signedS3Fetch({
				method: "PUT",
				endpoint,
				bucket,
				objectKey: targetKey,
				headers: {
					"x-amz-copy-source": `/${uriEncode(bucket)}/${uriEncode(sourceKey, false)}`,
				},
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			});
			await copied.body?.cancel();
			return copied.ok;
		},
		promoteToCommitted: async (stagingKey, committedKey) => {
			const copied = await signedS3Fetch({
				method: "PUT",
				endpoint,
				bucket,
				objectKey: committedKey,
				headers: {
					"x-amz-copy-source": `/${uriEncode(bucket)}/${uriEncode(stagingKey, false)}`,
				},
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			});
			await copied.body?.cancel();
			if (!copied.ok) return false;
			const deleted = await signedS3Fetch({
				method: "DELETE",
				endpoint,
				bucket,
				objectKey: stagingKey,
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			}).catch(() => undefined);
			await deleted?.body?.cancel();
			return true;
		},
		deleteObject: async (objectKey) => {
			const response = await signedS3Fetch({
				method: "DELETE",
				endpoint,
				bucket,
				objectKey,
				region,
				accessKeyId,
				secretAccessKey,
				date: now(),
			});
			await response.body?.cancel();
		},
		close: async () => {},
	};
};
