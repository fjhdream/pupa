import { createHash, createHmac } from "node:crypto";

export const uriEncode = (input: string, encodeSlash = true): string => {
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

export const presignS3Url = ({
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

export const signedS3Fetch = async ({
	method,
	endpoint,
	bucket,
	objectKey,
	query = [],
	headers = {},
	body,
	signal = AbortSignal.timeout(30_000),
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
	signal?: AbortSignal;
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
		signal,
	});
};
