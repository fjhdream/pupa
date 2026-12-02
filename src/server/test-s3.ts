import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";

const sha256Hex = (data: string | Uint8Array): string =>
	createHash("sha256").update(data).digest("hex");

const hmacSha256 = (key: string | Uint8Array, data: string): Buffer =>
	createHmac("sha256", key).update(data).digest();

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

const uriEncode = (input: string): string =>
	encodeURIComponent(input).replace(
		/[!'()*]/g,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);

const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const readBody = (req: IncomingMessage): Promise<Buffer> =>
	new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});

const verifyPresignedSigV4 = (
	req: IncomingMessage,
	url: URL,
	accessKeyId: string,
	secretAccessKey: string,
	region: string,
): boolean => {
	const algorithm = url.searchParams.get("X-Amz-Algorithm");
	const credential = url.searchParams.get("X-Amz-Credential");
	const amzDate = url.searchParams.get("X-Amz-Date");
	const signedHeadersRaw = url.searchParams.get("X-Amz-SignedHeaders");
	const givenSignature = url.searchParams.get("X-Amz-Signature");
	if (
		algorithm !== "AWS4-HMAC-SHA256" ||
		credential === null ||
		amzDate === null ||
		signedHeadersRaw === null ||
		givenSignature === null
	) {
		return false;
	}
	const dateStamp = amzDate.slice(0, 8);
	const expectedScope = `${dateStamp}/${region}/s3/aws4_request`;
	if (credential !== `${accessKeyId}/${expectedScope}`) return false;

	const headerNames = signedHeadersRaw.split(";").filter(Boolean);
	const canonicalHeaders = headerNames
		.map((name) => {
			const val = req.headers[name];
			const text = Array.isArray(val) ? val.join(",") : (val ?? "");
			return `${name}:${text.trim()}\n`;
		})
		.join("");

	const pairs: Array<readonly [string, string]> = [];
	for (const [k, v] of url.searchParams.entries()) {
		if (k === "X-Amz-Signature") continue;
		pairs.push([uriEncode(k), uriEncode(v)]);
	}
	pairs.sort((a, b) =>
		a[0] === b[0] ? compareAscii(a[1], b[1]) : compareAscii(a[0], b[0]),
	);
	const canonicalQuery = pairs.map(([k, v]) => `${k}=${v}`).join("&");

	const canonicalRequest = [
		req.method ?? "GET",
		url.pathname,
		canonicalQuery,
		canonicalHeaders,
		signedHeadersRaw,
		"UNSIGNED-PAYLOAD",
	].join("\n");
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		expectedScope,
		sha256Hex(canonicalRequest),
	].join("\n");
	const expectedSig = createHmac(
		"sha256",
		signingKey(secretAccessKey, dateStamp, region),
	)
		.update(stringToSign)
		.digest("hex");
	return expectedSig === givenSignature;
};

const verifyHeaderSigV4 = (
	req: IncomingMessage,
	url: URL,
	body: Buffer,
	accessKeyId: string,
	secretAccessKey: string,
	region: string,
): boolean => {
	const auth = req.headers.authorization;
	const amzDate =
		typeof req.headers["x-amz-date"] === "string"
			? req.headers["x-amz-date"]
			: undefined;
	if (typeof auth !== "string" || amzDate === undefined) return false;
	const match =
		/^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(
			auth,
		);
	if (match === null) return false;
	const [, credential, signedHeadersRaw = "", givenSignature] = match;
	const dateStamp = amzDate.slice(0, 8);
	const expectedScope = `${dateStamp}/${region}/s3/aws4_request`;
	if (credential !== `${accessKeyId}/${expectedScope}`) return false;

	const headerNames = signedHeadersRaw.split(";").filter(Boolean);
	const canonicalHeaders = headerNames
		.map((name) => {
			const val = req.headers[name];
			const text = Array.isArray(val) ? val.join(",") : (val ?? "");
			return `${name}:${text.trim()}\n`;
		})
		.join("");

	const pairs: Array<readonly [string, string]> = [];
	for (const [k, v] of url.searchParams.entries()) {
		pairs.push([uriEncode(k), uriEncode(v)]);
	}
	pairs.sort((a, b) =>
		a[0] === b[0] ? compareAscii(a[1], b[1]) : compareAscii(a[0], b[0]),
	);
	const canonicalQuery = pairs.map(([k, v]) => `${k}=${v}`).join("&");
	const payloadHash = sha256Hex(body);
	const canonicalRequest = [
		req.method ?? "GET",
		url.pathname,
		canonicalQuery,
		canonicalHeaders,
		signedHeadersRaw,
		payloadHash,
	].join("\n");
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		expectedScope,
		sha256Hex(canonicalRequest),
	].join("\n");
	const expectedSig = createHmac(
		"sha256",
		signingKey(secretAccessKey, dateStamp, region),
	)
		.update(stringToSign)
		.digest("hex");
	return expectedSig === givenSignature;
};

export type FakeS3Server = {
	endpoint: string;
	bucket: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	lifecycleXml(): string | undefined;
	objectKeys(): string[];
	failNextCopy(): void;
	runLifecycleExpiration(): number;
	close(): Promise<void>;
};

export const startFakeS3Server = async ({
	bucket = "pupa-test",
	region = "us-east-1",
	accessKeyId = "AKIAIOSFODNN7EXAMPLE",
	secretAccessKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
}: {
	bucket?: string;
	region?: string;
	accessKeyId?: string;
	secretAccessKey?: string;
} = {}): Promise<FakeS3Server> => {
	const objects = new Map<string, { bytes: Buffer; contentType: string }>();
	let lifecycle: string | undefined;
	let expirePrefix: string | undefined;
	let dropNextCopy = false;

	const server = createServer(async (req, res) => {
		const url = new URL(
			req.url ?? "/",
			`http://${req.headers.host ?? "127.0.0.1"}`,
		);
		const body = await readBody(req);
		const isPresigned = url.searchParams.has("X-Amz-Signature");
		const authenticated = isPresigned
			? verifyPresignedSigV4(req, url, accessKeyId, secretAccessKey, region)
			: verifyHeaderSigV4(req, url, body, accessKeyId, secretAccessKey, region);

		if (!authenticated) {
			res.writeHead(403, { "content-type": "application/xml" });
			res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
			return;
		}

		const prefix = `/${bucket}`;
		if (
			url.pathname === prefix &&
			url.searchParams.has("lifecycle") &&
			req.method === "PUT"
		) {
			const xml = body.toString("utf8");
			const expectedMd5 = createHash("md5").update(body).digest("base64");
			if (req.headers["content-md5"] !== expectedMd5) {
				res.writeHead(400);
				res.end("<Error><Code>BadDigest</Code></Error>");
				return;
			}
			lifecycle = xml;
			const match = /<Prefix>([^<]+)<\/Prefix>/.exec(xml);
			expirePrefix = match?.[1];
			res.writeHead(200);
			res.end();
			return;
		}

		if (!url.pathname.startsWith(`${prefix}/`)) {
			res.writeHead(404);
			res.end();
			return;
		}
		const key = decodeURIComponent(url.pathname.slice(prefix.length + 1));

		if (req.method === "PUT") {
			const copySource = req.headers["x-amz-copy-source"];
			if (typeof copySource === "string") {
				if (dropNextCopy) {
					dropNextCopy = false;
					req.socket.destroy();
					return;
				}
				const normalized = copySource.startsWith("/")
					? copySource
					: `/${copySource}`;
				if (!normalized.startsWith(`${prefix}/`)) {
					res.writeHead(404);
					res.end();
					return;
				}
				const sourceKey = decodeURIComponent(
					normalized.slice(prefix.length + 1),
				);
				const source = objects.get(sourceKey);
				if (source === undefined) {
					res.writeHead(404);
					res.end();
					return;
				}
				objects.set(key, {
					bytes: Buffer.from(source.bytes),
					contentType: source.contentType,
				});
				res.writeHead(200, { "content-type": "application/xml" });
				res.end("<CopyObjectResult></CopyObjectResult>");
				return;
			}
			objects.set(key, {
				bytes: body,
				contentType:
					typeof req.headers["content-type"] === "string"
						? req.headers["content-type"]
						: "application/octet-stream",
			});
			res.writeHead(200);
			res.end();
			return;
		}

		if (req.method === "DELETE") {
			objects.delete(key);
			res.writeHead(204);
			res.end();
			return;
		}

		if (req.method === "GET") {
			const entry = objects.get(key);
			if (entry === undefined) {
				res.writeHead(404);
				res.end();
				return;
			}
			const headers: Record<string, string> = {
				"content-type":
					url.searchParams.get("response-content-type") ?? entry.contentType,
			};
			const disp = url.searchParams.get("response-content-disposition");
			if (disp !== null) headers["content-disposition"] = disp;
			const cc = url.searchParams.get("response-cache-control");
			if (cc !== null) headers["cache-control"] = cc;

			const range = req.headers.range;
			if (typeof range === "string") {
				const match = /^bytes=(\d+)-(\d+)$/.exec(range);
				if (match !== null) {
					const start = Number(match[1]);
					const end = Math.min(entry.bytes.byteLength - 1, Number(match[2]));
					const slice =
						entry.bytes.byteLength === 0
							? Buffer.alloc(0)
							: entry.bytes.subarray(start, end + 1);
					res.writeHead(206, {
						...headers,
						"content-length": String(slice.byteLength),
						"content-range": `bytes ${start}-${Math.max(start, end)}/${entry.bytes.byteLength}`,
					});
					res.end(slice);
					return;
				}
			}
			res.writeHead(200, {
				...headers,
				"content-length": String(entry.bytes.byteLength),
			});
			res.end(entry.bytes);
			return;
		}

		res.writeHead(405);
		res.end();
	});

	const port = await new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr === null || typeof addr === "string") {
				reject(new Error("Expected TCP address"));
				return;
			}
			resolve(addr.port);
		});
	});

	return {
		endpoint: `http://127.0.0.1:${port}`,
		bucket,
		region,
		accessKeyId,
		secretAccessKey,
		lifecycleXml: () => lifecycle,
		objectKeys: () => [...objects.keys()].sort(),
		failNextCopy: () => {
			dropNextCopy = true;
		},
		runLifecycleExpiration: () => {
			if (expirePrefix === undefined) return 0;
			let deleted = 0;
			for (const key of [...objects.keys()]) {
				if (key.startsWith(expirePrefix)) {
					objects.delete(key);
					deleted += 1;
				}
			}
			return deleted;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
};
