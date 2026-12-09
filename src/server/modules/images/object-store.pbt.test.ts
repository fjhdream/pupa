import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import {
	ArtifactId,
	DeliveryId,
	ImageId,
	WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import {
	type ImageMediaType,
	MessageImage,
} from "../../../../packages/contract/src/images.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
import { startFakeS3Server } from "../../test-s3.ts";
import { contentDispositionInline, writeImage } from "./images.ts";
import {
	createDirectoryObjectStore,
	createS3ObjectStore,
} from "./object-store.ts";

const pad16 = (n: number) =>
	Math.abs(Math.trunc(n)).toString(36).padStart(16, "0").slice(-16);
const dlvId = (n: number) => DeliveryId.parse(`dlv_${pad16(n)}`);
const imgId = (n: number) => ImageId.parse(`img_${pad16(n)}`);
const artId = (n: number) => ArtifactId.parse(`art_${pad16(n)}`);
const wspId = (n: number) => WorkspaceId.parse(`wsp_${pad16(n)}`);

const sha256Arb = fc
	.uint8Array({ minLength: 32, maxLength: 32 })
	.map((bytes) => Sha256.parse(Buffer.from(bytes).toString("hex")));

const mediaTypeArb: fc.Arbitrary<ImageMediaType> = fc.constantFrom(
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
);

const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const sigV4Encode = (input: string): string =>
	encodeURIComponent(input).replace(
		/[!'()*]/g,
		(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);

const sigV4QueryCmp = (
	a: readonly [string, string],
	b: readonly [string, string],
) => (a[0] === b[0] ? compareAscii(a[1], b[1]) : compareAscii(a[0], b[0]));

const sigV4Signature = (input: {
	method: "GET" | "PUT";
	pathname: string;
	canonicalQuery: string;
	canonicalHeaders: string;
	signedHeaders: string;
	amzDate: string;
	region: string;
	secretAccessKey: string;
}): string => {
	const dateStamp = input.amzDate.slice(0, 8);
	const scope = `${dateStamp}/${input.region}/s3/aws4_request`;
	const hash = createHash("sha256")
		.update(
			[
				input.method,
				input.pathname,
				input.canonicalQuery,
				input.canonicalHeaders,
				input.signedHeaders,
				"UNSIGNED-PAYLOAD",
			].join("\n"),
		)
		.digest("hex");
	const hmac = (k: string | Uint8Array, d: string) =>
		createHmac("sha256", k).update(d).digest();
	const kSign = hmac(
		hmac(
			hmac(hmac(`AWS4${input.secretAccessKey}`, dateStamp), input.region),
			"s3",
		),
		"aws4_request",
	);
	return hmac(
		kSign,
		["AWS4-HMAC-SHA256", input.amzDate, scope, hash].join("\n"),
	).toString("hex");
};

const verifyPresignedUrl = (
	rawUrl: string,
	method: "GET" | "PUT",
	region: string,
	secretAccessKey: string,
	extraHeaders: Readonly<Record<string, string>> = {},
) => {
	const url = new URL(rawUrl);
	const pairs = url.search
		.slice(1)
		.split("&")
		.filter(Boolean)
		.map((part) => {
			const eq = part.indexOf("=");
			assert.ok(eq > 0);
			return [part.slice(0, eq), part.slice(eq + 1)] as const;
		});
	const sig = pairs.find(([k]) => k === "X-Amz-Signature")?.[1];
	const nonSig = pairs.filter(([k]) => k !== "X-Amz-Signature");
	const lowerHex = /%(?:[a-f][0-9a-fA-F]|[0-9a-fA-F][a-f])/;
	for (const [k, v] of nonSig) {
		assert.ok(
			!/[!'()* ]/.test(k) &&
				!/[!'()* ]/.test(v) &&
				!lowerHex.test(k) &&
				!lowerHex.test(v),
		);
	}
	assert.deepEqual(nonSig, [...nonSig].sort(sigV4QueryCmp));
	const signedHeaders = url.searchParams.get("X-Amz-SignedHeaders") ?? "";
	const hdrs: Record<string, string> = { host: url.host };
	for (const [k, v] of Object.entries(extraHeaders)) {
		hdrs[k.toLowerCase()] = v.trim();
	}
	const canonicalHeaders = signedHeaders
		.split(";")
		.filter(Boolean)
		.map((h) => `${h}:${hdrs[h] ?? ""}\n`)
		.join("");
	assert.equal(
		sig,
		sigV4Signature({
			method,
			pathname: url.pathname,
			canonicalQuery: nonSig.map(([k, v]) => `${k}=${v}`).join("&"),
			canonicalHeaders,
			signedHeaders,
			amzDate: url.searchParams.get("X-Amz-Date") ?? "",
			region,
			secretAccessKey,
		}),
	);
};

const s3Opts = (
	server: Awaited<ReturnType<typeof startFakeS3Server>>,
	extra: Partial<Parameters<typeof createS3ObjectStore>[0]> = {},
) => ({
	endpoint: server.endpoint,
	bucket: server.bucket,
	region: server.region,
	accessKeyId: server.accessKeyId,
	secretAccessKey: server.secretAccessKey,
	...extra,
});

const filenameCharArb = fc.constantFrom(
	..."aZ09_-~.!'()* +&=%;\"@#$架éΩ",
	"构",
	"图",
	"🚀",
);
const imageNameArb = fc
	.array(filenameCharArb, { minLength: 1, maxLength: 32 })
	.map((chars) => chars.join(""))
	.filter((s) => s.trim().length > 0 && s.trim().length <= 100);

test("Property (3fae9ba): presignDownload, presignUpload, and arbitrary symbol/unicode SigV4 queries sort in ASCII byte order and verify against fake S3", async (t) => {
	const s3 = await startFakeS3Server();
	let nowMs = Date.parse("2026-12-02T12:00:00.000Z");
	const store = await createS3ObjectStore(
		s3Opts(s3, {
			configureLifecycle: false,
			configureCors: false,
			now: () => new Date(nowMs),
		}),
	);
	t.after(async () => {
		await store.close();
		await s3.close();
	});

	let seq = 1;
	await fc.assert(
		fc.asyncProperty(
			imageNameArb,
			mediaTypeArb,
			fc.integer({ min: 1, max: 86_400 }),
			fc.integer({ min: 0, max: 365 * 86_400 }),
			fc.uint8Array({ minLength: 1, maxLength: 48 }),
			async (rawName, mediaType, expiresInSeconds, offsetSec, payload) => {
				nowMs = Date.parse("2026-12-01T00:00:00.000Z") + offsetSec * 1000;
				const iId = imgId(seq++);
				const key = store.committedKey(dlvId(1), iId);
				const image = MessageImage.parse({
					id: iId,
					name: rawName,
					mediaType,
					bytes: payload.byteLength,
				});

				const upload = await store.presignUpload({
					objectKey: key,
					mediaType,
					bytes: payload.byteLength,
					expiresInSeconds,
				});
				verifyPresignedUrl(
					upload.url,
					"PUT",
					s3.region,
					s3.secretAccessKey,
					upload.headers,
				);
				assert.equal(
					(
						await fetch(upload.url, {
							method: upload.method,
							headers: upload.headers,
							body: Uint8Array.from(payload),
						})
					).status,
					200,
				);

				const download = await store.presignDownload({
					objectKey: key,
					image,
					expiresInSeconds,
				});
				assert.equal(download?.kind, "redirect");
				if (download?.kind !== "redirect") return;
				verifyPresignedUrl(download.url, "GET", s3.region, s3.secretAccessKey);
				const keys = new URL(download.url).search
					.slice(1)
					.split("&")
					.map((pair) => pair.split("=")[0] ?? "")
					.filter((k) => k !== "X-Amz-Signature");
				assert.ok(
					keys.findLastIndex((k) => k.startsWith("X-Amz-")) <
						keys.findIndex((k) => k.startsWith("response-")),
				);

				const getRes = await fetch(download.url);
				assert.equal(getRes.status, 200);
				assert.equal(getRes.headers.get("content-type"), mediaType);
				assert.equal(getRes.headers.get("cache-control"), "private");
				assert.equal(
					getRes.headers.get("content-disposition"),
					contentDispositionInline(image.name),
				);
				assert.deepEqual(
					new Uint8Array(await getRes.arrayBuffer()),
					Uint8Array.from(payload),
				);
				await store.deleteObject(key);
			},
		),
		pbtOptions("object-store.sigv4-3fae9ba", {
			runs: 80,
			examples: [
				["diagram.png", "image/png", 900, 0, new Uint8Array([1, 2, 3])],
				["架构图.png", "image/png", 900, 12, new Uint8Array([4, 5, 6])],
				[
					"a'b(c)d*e!f~g-h_i 100% +&=;\"Z.png",
					"image/webp",
					60,
					300,
					new Uint8Array([7, 8]),
				],
			],
		}),
	);

	// Arbitrary query key/value sets verified against test-s3.ts SigV4 verifier.
	const key = store.committedKey(dlvId(1), imgId(seq++));
	await store.putObject(key, new Uint8Array([9, 8, 7]), "image/png");
	const paramStrArb = fc
		.array(filenameCharArb, { minLength: 1, maxLength: 14 })
		.map((chars) => chars.join(""))
		.filter((k) => !k.startsWith("X-Amz-") && !k.startsWith("response-"));
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.tuple(paramStrArb, paramStrArb), {
				minLength: 1,
				maxLength: 8,
			}),
			async (extraPairs) => {
				const url = new URL(`${s3.endpoint}/${s3.bucket}/${key}`);
				const amzDate = "20261202T120000Z";
				const scope = `20261202/${s3.region}/s3/aws4_request`;
				const queryEntries: Array<readonly [string, string]> = [
					...extraPairs,
					["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
					["X-Amz-Credential", `${s3.accessKeyId}/${scope}`],
					["X-Amz-Date", amzDate],
					["X-Amz-Expires", "300"],
					["X-Amz-SignedHeaders", "host"],
				];
				const canonicalQuery = queryEntries
					.map(([k, v]) => [sigV4Encode(k), sigV4Encode(v)] as const)
					.sort(sigV4QueryCmp)
					.map(([k, v]) => `${k}=${v}`)
					.join("&");
				const sig = sigV4Signature({
					method: "GET",
					pathname: url.pathname,
					canonicalQuery,
					canonicalHeaders: `host:${url.host}\n`,
					signedHeaders: "host",
					amzDate,
					region: s3.region,
					secretAccessKey: s3.secretAccessKey,
				});
				const signedUrl = `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${sig}`;
				verifyPresignedUrl(signedUrl, "GET", s3.region, s3.secretAccessKey);
				const res = await fetch(signedUrl);
				assert.equal(res.status, 200);
				await res.body?.cancel();
			},
		),
		pbtOptions("object-store.sigv4-arbitrary-params-3fae9ba", {
			runs: 50,
			examples: [
				[
					[
						["z_key", "架构图.png"],
						["A-key", "tilde~dash-"],
						["_", "!'()*"],
					],
				],
			],
		}),
	);
});

const xmlSafeIdArb = fc
	.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,18}$/)
	.filter(
		(id) =>
			id !== "pupa-expire-uncommitted-staging" &&
			id !== "pupa-direct-object-transfer",
	);

const nonPupaLifecycleRuleArb = fc
	.tuple(
		fc.option(xmlSafeIdArb, { nil: undefined }),
		fc.constantFrom("logs/", "archive/", "backups/2026/", "exports/"),
		fc.constantFrom("Enabled", "Disabled"),
		fc.integer({ min: 7, max: 3650 }),
		fc.boolean(),
	)
	.map(([id, prefix, status, days, pretty]) =>
		[
			"<Rule>",
			...(id === undefined ? [] : [`<ID>${id}</ID>`]),
			`<Filter><Prefix>${prefix}</Prefix></Filter>`,
			`<Status>${status}</Status>`,
			`<Expiration><Days>${days}</Days></Expiration>`,
			"</Rule>",
		].join(pretty ? "\n  " : ""),
	);

const originArb = fc
	.tuple(
		fc.constantFrom("https", "http"),
		fc.stringMatching(/^[a-z0-9]{1,10}$/),
		fc.option(fc.integer({ min: 3000, max: 9443 }), { nil: undefined }),
	)
	.map(
		([scheme, host, port]) =>
			`${scheme}://${host}.example.com${port === undefined ? "" : `:${port}`}`,
	);

const nonPupaCorsRuleArb = fc
	.tuple(
		fc.option(xmlSafeIdArb, { nil: undefined }),
		originArb,
		fc.constantFrom("GET", "POST", "HEAD"),
		fc.boolean(),
	)
	.map(([id, origin, method, pretty]) =>
		[
			"<CORSRule>",
			...(id === undefined ? [] : [`<ID>${id}</ID>`]),
			`<AllowedOrigin>${origin}</AllowedOrigin>`,
			`<AllowedMethod>${method}</AllowedMethod>`,
			"</CORSRule>",
		].join(pretty ? "\n  " : ""),
	);

const escapeXmlRef = (value: string): string =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");

test("Property (0899dbc): S3 lifecycle & CORS XML policy merging preserves all existing non-Pupa rules verbatim and is idempotent", async (t) => {
	const s3 = await startFakeS3Server();
	t.after(() => s3.close());

	// Also verify fresh bucket (404 on GET lifecycle/cors) works and is idempotent.
	const freshS3 = await startFakeS3Server();
	t.after(() => freshS3.close());
	const freshOpts = s3Opts(freshS3, {
		stagingExpirationDays: 2,
		allowedOrigins: ["https://pupa.example.com"],
	});
	const fresh1 = await createS3ObjectStore(freshOpts);
	const lcOnce = freshS3.lifecycleXml();
	const corsOnce = freshS3.corsXml();
	const fresh2 = await createS3ObjectStore(freshOpts);
	assert.equal(freshS3.lifecycleXml(), lcOnce);
	assert.equal(freshS3.corsXml(), corsOnce);
	await fresh1.close();
	await fresh2.close();

	const historicalLifecycleRule =
		"<Rule><ID>keep-audit-logs</ID><Filter><Prefix>logs/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>365</Days></Expiration></Rule>";
	const historicalCorsRule =
		"<CORSRule><ID>keep-cdn-origin</ID><AllowedOrigin>https://cdn.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule>";

	const policyInputArb = fc.record({
		existingLifecycle: fc.array(nonPupaLifecycleRuleArb, { maxLength: 4 }),
		existingCors: fc.array(nonPupaCorsRuleArb, { maxLength: 4 }),
		staleLifecycle: fc.boolean(),
		staleCors: fc.boolean(),
		rootAttrs: fc.constantFrom(
			"",
			' xmlns="http://s3.amazonaws.com/doc/2006-03-01/"',
		),
		stagingDays: fc.integer({ min: 1, max: 30 }),
		allowedOrigins: fc.option(fc.array(originArb, { maxLength: 3 }), {
			nil: undefined,
		}),
	});

	await fc.assert(
		fc.asyncProperty(policyInputArb, async (p) => {
			const staleLc = p.staleLifecycle
				? "<Rule><ID>pupa-expire-uncommitted-staging</ID><Filter><Prefix>staging/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>999</Days></Expiration></Rule>"
				: "";
			const staleCors = p.staleCors
				? "<CORSRule><ID>pupa-direct-object-transfer</ID><AllowedOrigin>https://stale.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule>"
				: "";
			s3.seedLifecycleXml(
				`<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration${p.rootAttrs}>${p.existingLifecycle.join("")}${staleLc}</LifecycleConfiguration>`,
			);
			s3.seedCorsXml(
				`<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration${p.rootAttrs}>${p.existingCors.join("")}${staleCors}</CORSConfiguration>`,
			);
			const opts = s3Opts(s3, {
				stagingExpirationDays: p.stagingDays,
				...(p.allowedOrigins === undefined
					? {}
					: { allowedOrigins: p.allowedOrigins }),
			});
			const first = await createS3ObjectStore(opts);
			const mergedLc = s3.lifecycleXml() ?? "";
			const mergedCors = s3.corsXml() ?? "";
			await first.close();

			if (p.rootAttrs !== "") {
				assert.ok(
					mergedLc.includes(p.rootAttrs) && mergedCors.includes(p.rootAttrs),
				);
			}
			for (const rule of p.existingLifecycle)
				assert.ok(mergedLc.includes(rule));
			for (const rule of p.existingCors) assert.ok(mergedCors.includes(rule));
			assert.equal(
				mergedLc.match(/<ID>pupa-expire-uncommitted-staging<\/ID>/g)?.length,
				1,
			);
			assert.ok(
				mergedLc.includes(
					`<Filter><Prefix>staging/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>${p.stagingDays}</Days></Expiration>`,
				),
			);
			assert.equal(
				mergedCors.match(/<ID>pupa-direct-object-transfer<\/ID>/g)?.length,
				1,
			);
			const origins =
				p.allowedOrigins !== undefined && p.allowedOrigins.length > 0
					? p.allowedOrigins
					: ["*"];
			for (const o of origins) {
				assert.ok(
					mergedCors.includes(
						`<AllowedOrigin>${escapeXmlRef(o)}</AllowedOrigin>`,
					),
				);
			}
			assert.ok(mergedCors.includes("<AllowedMethod>PUT</AllowedMethod>"));

			// Idempotency: second run leaves both XML policies byte-for-byte identical.
			const second = await createS3ObjectStore(opts);
			assert.equal(s3.lifecycleXml(), mergedLc);
			assert.equal(s3.corsXml(), mergedCors);
			await second.close();
		}),
		pbtOptions("object-store.xml-policy-merge-0899dbc", {
			runs: 60,
			examples: [
				[
					{
						existingLifecycle: [historicalLifecycleRule],
						existingCors: [historicalCorsRule],
						staleLifecycle: false,
						staleCors: false,
						rootAttrs:
							' xmlns="http://s3.amazonaws.com/doc/2006-03-01/"' as const,
						stagingDays: 1,
						allowedOrigins: ["https://pupa.example.com"],
					},
				],
			] satisfies Array<
				[
					{
						existingLifecycle: string[];
						existingCors: string[];
						staleLifecycle: boolean;
						staleCors: boolean;
						rootAttrs: "" | ' xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
						stagingDays: number;
						allowedOrigins: string[] | undefined;
					},
				]
			>,
		}),
	);
});

type TamperKind =
	| "flip-body"
	| "flip-sig"
	| "append"
	| "truncate"
	| "extra-dot"
	| "drop-dot";

const mutateToken = (token: string, kind: TamperKind): string => {
	const dot = token.indexOf(".");
	const [body, sig] = [token.slice(0, dot), token.slice(dot + 1)];
	const flip = (ch: string) => (ch === "A" ? "B" : "A");
	if (kind === "flip-body")
		return `${flip(body[0] ?? "A")}${body.slice(1)}.${sig}`;
	if (kind === "flip-sig")
		return `${body}.${flip(sig[0] ?? "A")}${sig.slice(1)}`;
	if (kind === "append") return `${token}x`;
	if (kind === "truncate") return token.slice(0, -1);
	if (kind === "extra-dot") return `${token}.extra`;
	return `${body}${sig}`;
};

test("Property (60122da): directory transfer tickets round-trip, reject tampering/expiry/wrong-secret, and keys never collide or traverse", async (t) => {
	const dirA = mkdtempSync(join(tmpdir(), "pupa-pbt-dir-a-"));
	const dirB = mkdtempSync(join(tmpdir(), "pupa-pbt-dir-b-"));
	let clockMs = 1_700_000_000_000;
	const storeA = createDirectoryObjectStore({
		dataDir: dirA,
		secret: Buffer.alloc(32, 0x11),
		sweepIntervalMs: 0,
		now: () => clockMs,
	});
	const storeB = createDirectoryObjectStore({
		dataDir: dirB,
		secret: Buffer.alloc(32, 0x22),
		sweepIntervalMs: 0,
		now: () => clockMs,
	});
	t.after(async () => {
		await storeA.close();
		await storeB.close();
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	});

	const tamperArb = fc.constantFrom<TamperKind>(
		"flip-body",
		"flip-sig",
		"append",
		"truncate",
		"extra-dot",
		"drop-dot",
	);

	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom("put" as const, "get" as const),
			fc.integer({ min: 1, max: 100 }),
			fc.integer({ min: 1, max: 100 }),
			mediaTypeArb,
			fc.integer({ min: 1, max: 5_000_000 }),
			imageNameArb,
			fc.integer({ min: 1, max: 3600 }),
			fc.integer({ min: 0, max: 60_000 }),
			tamperArb,
			async (
				action,
				dNum,
				iNum,
				mediaType,
				bytes,
				name,
				expSec,
				overMs,
				tamper,
			) => {
				clockMs = 1_700_000_000_000 + dNum * 10_000;
				const [dId, iId] = [dlvId(dNum), imgId(iNum)];
				const key =
					action === "put"
						? storeA.stagingKey(dId, iId)
						: storeA.committedKey(dId, iId);
				const trimmedName = name.trim();
				let url: string;
				if (action === "put") {
					url = (
						await storeA.presignUpload({
							objectKey: key,
							mediaType,
							bytes,
							expiresInSeconds: expSec,
						})
					).url;
				} else {
					await storeA.putObject(key, new Uint8Array([1, 2, 3]), mediaType);
					const dl = await storeA.presignDownload({
						objectKey: key,
						image: MessageImage.parse({
							id: iId,
							name: trimmedName,
							mediaType,
							bytes,
						}),
						directUrl: true,
						expiresInSeconds: expSec,
					});
					assert.equal(dl?.kind, "redirect");
					if (dl?.kind !== "redirect") return;
					url = dl.url;
				}
				const token = url.split("/").at(-1) ?? "";
				const exp = clockMs + expSec * 1000;
				const ticket = storeA.verifyTransferToken?.(token, clockMs);
				assert.ok(ticket !== undefined);
				assert.equal(ticket.action, action);
				assert.equal(ticket.objectKey, key);
				assert.equal(ticket.mediaType, mediaType);
				assert.equal(ticket.expiresAtMs, exp);
				assert.equal(
					ticket.action === "put" ? ticket.bytes : ticket.name,
					action === "put" ? bytes : trimmedName,
				);
				assert.equal(storeA.verifyTransferToken?.(token, exp), undefined);
				assert.equal(
					storeA.verifyTransferToken?.(token, exp + 1 + overMs),
					undefined,
				);
				assert.equal(
					storeA.verifyTransferToken?.(mutateToken(token, tamper), clockMs),
					undefined,
				);
				assert.equal(storeB.verifyTransferToken?.(token, clockMs), undefined);
			},
		),
		pbtOptions("object-store.transfer-tickets-60122da", {
			runs: 120,
			examples: [
				["put", 1, 1, "image/png", 64, "shot.png", 60, 1, "flip-sig"],
				["get", 2, 3, "image/webp", 128, "架构图.webp", 120, 500, "flip-body"],
			],
		}),
	);

	// Namespace disjointness, injectivity, path-traversal rejection, and 60122da legacy fallback.
	const legacyDir = mkdtempSync(join(tmpdir(), "pupa-pbt-legacy-"));
	const s3 = await startFakeS3Server();
	const s3Store = await createS3ObjectStore(
		s3Opts(s3, {
			dataDir: legacyDir,
			configureLifecycle: false,
			configureCors: false,
		}),
	);
	t.after(async () => {
		await s3Store.close();
		await s3.close();
		rmSync(legacyDir, { recursive: true, force: true });
	});

	const idInt = fc.integer({ min: 1, max: 100_000 });
	fc.assert(
		fc.property(idInt, idInt, idInt, idInt, sha256Arb, (d, i, a, w, sha) => {
			const [dId, iId, aId, wId] = [dlvId(d), imgId(i), artId(a), wspId(w)];
			const keysOf = (s: typeof storeA) => [
				s.stagingKey(dId, iId),
				s.committedKey(dId, iId),
				s.artifactKey(dId, aId),
				s.workspaceBlobKey(wId, sha),
			];
			const dirKeys = keysOf(storeA);
			assert.deepEqual(dirKeys, keysOf(s3Store));
			assert.equal(new Set(dirKeys).size, 4);
			for (const key of dirKeys) {
				assert.ok(
					!key.includes("..") &&
						!key.includes("\\") &&
						!key.includes("//") &&
						!key.startsWith("/"),
				);
			}
		}),
		pbtOptions("object-store.key-namespaces", { runs: 150 }),
	);

	for (const bad of [
		"../secret",
		"staging/dlv_1/../escape",
		"artifacts/../escape/file",
		"workspaces/wsp_1/blobs/not-a-sha256",
		"unknown/a/b",
	]) {
		await assert.rejects(
			storeA.putObject(bad, new Uint8Array([1]), "image/png"),
		);
		assert.equal(await storeA.readObject(bad), undefined);
		assert.equal(await storeA.inspectObject(bad), undefined);
	}

	let legacyIdx = 1;
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 4, maxLength: 64 }),
			fc.uint8Array({ minLength: 4, maxLength: 64 }),
			mediaTypeArb,
			async (legacyBytes, s3Bytes, mediaType) => {
				const dId = dlvId(1);
				const iId = imgId(legacyIdx++);
				const image = MessageImage.parse({
					id: iId,
					name: "legacy.png",
					mediaType,
					bytes: legacyBytes.byteLength,
				});
				writeImage(legacyDir, dId, image, legacyBytes);
				const key = s3Store.committedKey(dId, iId);
				const fallback = { deliveryId: dId, imageId: iId };
				assert.deepEqual(
					await s3Store.readObject(key, fallback),
					Uint8Array.from(legacyBytes),
				);
				await s3Store.putObject(key, s3Bytes, mediaType);
				assert.deepEqual(
					await s3Store.readObject(key, fallback),
					Uint8Array.from(s3Bytes),
				);
				await s3Store.deleteObject(key);
			},
		),
		pbtOptions("object-store.legacy-fallback-60122da", { runs: 40 }),
	);
});
