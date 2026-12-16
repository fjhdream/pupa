import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import fc from "fast-check";
import { Hono } from "hono";
import {
	DeliveryId,
	ImageId,
	type MessageId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import type { ImageMediaType } from "../../../../packages/contract/src/images.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	CreatedImageUpload,
	Email,
	PostMessageResponse,
	type User,
} from "../../../../packages/contract/src/web-api.ts";
import { createLogger } from "../../../runtime/log.ts";
import { callersOver } from "../../callers.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import { defaultOrgId, type Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { type FakeS3Server, startFakeS3Server } from "../../test-s3.ts";
import { hashToken, newToken } from "../accounts/auth.ts";
import { createSessions, sessionCookie } from "../accounts/sessions.ts";
import { openRooms } from "../rooms/rooms.ts";
import { deliveryRoutes } from "../rooms/routes/deliveries.ts";
import { createDurableRunCoordinator } from "../runs/durable-runs.ts";
import { sha256OfBytes } from "./images.ts";
import {
	createDirectoryObjectStore,
	createS3ObjectStore,
	type ObjectStore,
} from "./object-store.ts";

const silentLog = createLogger(() => {});
const claimCheckTtlMs = 24 * 60 * 60 * 1000;
const baseClockMs = Date.parse("2026-12-03T00:00:00.000Z");

const validImageBytes = (mediaType: ImageMediaType, tag: number): Buffer => {
	const head =
		mediaType === "image/png"
			? Buffer.from([
					0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
				])
			: mediaType === "image/jpeg"
				? Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])
				: mediaType === "image/gif"
					? Buffer.from("GIF89a\x01\x00\x01\x00")
					: Buffer.from("RIFF\x10\x00\x00\x00WEBP");
	return Buffer.concat([
		head,
		Buffer.from([tag & 0xff, (tag >> 8) & 0xff, 0x42, 0x99]),
	]);
};

const evilSameLengthBytes = (len: number, tag: number): Buffer =>
	Buffer.alloc(len, `<html><script>evil(${tag})</script>`);

type FaultKind = "copy-throw" | "copy-false" | "inspect-503";

type SlotModel = {
	imageId: ImageId;
	mediaType: ImageMediaType;
	validBytes: Buffer;
	uploadUrl: string;
	uploadHeaders: Record<string, string>;
	status: "pending" | "staged" | "bound" | "deleted";
	stagingUploaded: "none" | "valid" | "bad-magic";
	uploadExpiresAtMs: number;
	expiresAtMs: number | null;
	messageId: MessageId | null;
	committedBytes: Buffer | null;
};

type ClaimModel = {
	clockMs: number;
	nextTag: number;
	slots: Map<number, SlotModel>;
};

type ClaimReal = {
	mode: "directory" | "s3";
	deliveryId: DeliveryId;
	store: Store;
	rawObjects: ObjectStore;
	s3?: FakeS3Server;
	setClock: (ms: number) => void;
	armFault: (fault: FaultKind) => void;
	setGcPhase: (active: boolean) => void;
	reconcile: () => Promise<void>;
	api: (method: string, path: string, body?: unknown) => Promise<Response>;
	putTransfer: (
		url: string,
		headers: Record<string, string>,
		body: Uint8Array,
	) => Promise<Response>;
	assertInvariants: (model: ClaimModel) => Promise<void>;
	close: () => Promise<void>;
};

const parseObjectKey = (key: string) => {
	const [prefix, rawDlv, rawImg, extra] = key.split("/");
	if (extra !== undefined || (prefix !== "staging" && prefix !== "committed")) {
		return undefined;
	}
	const d = DeliveryId.safeParse(rawDlv);
	const i = ImageId.safeParse(rawImg);
	return d.success && i.success
		? { prefix, deliveryId: d.data, imageId: i.data }
		: undefined;
};

const createHarness = async (
	t: TestContext,
	mode: "directory" | "s3",
	sharedS3?: FakeS3Server,
): Promise<ClaimReal> => {
	const dir = mkdtempSync(join(tmpdir(), `pupa-claim-pbt-${mode}-`));
	let clockMs = baseClockMs;
	t.mock.timers.setTime(clockMs);

	const store = await openPostgresStore(await createTestDatabase());
	const eventStream = createLocalEventStream({ store });
	const rawObjects =
		mode === "s3" && sharedS3 !== undefined
			? await createS3ObjectStore({
					...sharedS3,
					configureLifecycle: false,
					configureCors: false,
					now: () => new Date(clockMs),
				})
			: createDirectoryObjectStore({
					dataDir: dir,
					sweepIntervalMs: 0,
					now: () => clockMs,
				});

	let armedFault: FaultKind | undefined;
	let gcPhase = false;
	const takeFault = (kind: FaultKind) => {
		if (armedFault !== kind) return false;
		armedFault = undefined;
		return true;
	};

	const monitoredObjects: ObjectStore = {
		...rawObjects,
		copyObject: async (sourceKey, targetKey) => {
			if (takeFault("copy-throw")) throw new Error("Simulated S3 reset");
			if (takeFault("copy-false")) return false;
			return rawObjects.copyObject(sourceKey, targetKey);
		},
		inspectObject: async (objectKey, headBytes) => {
			if (takeFault("inspect-503")) {
				throw new Error(`S3 GET ${objectKey} failed with HTTP 503.`);
			}
			return rawObjects.inspectObject(objectKey, headBytes);
		},
		deleteObject: async (objectKey) => {
			assert.equal(
				objectKey.startsWith("assets/"),
				false,
				`Delete content-addressed asset ${objectKey}`,
			);
			const parsed = parseObjectKey(objectKey);
			if (parsed !== undefined) {
				const ref = await store.hasImageRef(parsed.deliveryId, parsed.imageId);
				const claim = await store.imageClaim(parsed.deliveryId, parsed.imageId);
				if (parsed.prefix === "committed") {
					if (ref || claim?.status === "committed") {
						assert.ok(claim !== undefined && claim.sha256 !== null);
						const assetKey = rawObjects.assetBlobKey(
							parsed.deliveryId,
							claim.sha256,
						);
						assert.equal(claim.objectKey, assetKey);
						assert.ok(
							(await rawObjects.inspectObject(assetKey, 1)) !== undefined,
						);
					}
				}
				if (gcPhase) {
					assert.ok(
						claim === undefined || claim.objectKey !== objectKey,
						`GC deleted active ${objectKey} before DB`,
					);
				} else if (claim !== undefined) {
					assert.notEqual(claim.objectKey, objectKey);
				}
			}
			await rawObjects.deleteObject(objectKey);
		},
	};

	const rooms = await openRooms({
		dataDir: dir,
		store,
		log: silentLog,
		eventStream,
		holderId: "claim_pbt_node",
		idleEvictMs: 0,
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clockMs,
	});
	const coordinator = createDurableRunCoordinator({
		store,
		rooms,
		eventStream,
		objectStore: monitoredObjects,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silentLog,
		role: "control",
		now: () => clockMs,
	});
	await coordinator.ready();

	const sessions = createSessions({
		store,
		secure: false,
		eventStream,
	});
	const user: User = {
		id: newId.user(),
		email: Email.parse("pbt@example.com"),
		displayName: "PBT",
		isAdmin: true,
	};
	await store.insertUser(
		{ user, passwordHash: "unused" },
		new Date(clockMs).toISOString(),
	);
	const rawSession = newToken.session();
	await store.insertSession({
		tokenHash: hashToken(rawSession),
		userId: user.id,
		createdAt: new Date(clockMs).toISOString(),
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
	const cookie = `${sessionCookie}=${rawSession}`;

	const created = await rooms.create(
		user,
		{ title: "ClaimCheck PBT", brief: "" },
		{ id: defaultOrgId },
	);
	assert.equal(created.ok, true);
	if (!created.ok) throw new Error("Failed to create delivery");
	const deliveryId = created.delivery.id;

	const ac = new AbortController();
	const app = new Hono();
	app.onError((_err, c) => c.json({ error: "internal" }, 500));
	deliveryRoutes(app, {
		store,
		rooms,
		sessions,
		callers: callersOver(store, false),
		coordinator,
		eventStream,
		objectStore: monitoredObjects,
		heartbeatMs: 25_000,
		closing: ac.signal,
		dataDir: dir,
	});

	const api = async (method: string, path: string, body?: unknown) =>
		app.request(path, {
			method,
			headers: {
				cookie,
				[contractHeader]: String(contractVersion.web),
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});

	const putTransfer = async (
		url: string,
		headers: Record<string, string>,
		body: Uint8Array,
	) => {
		const init = { method: "PUT", headers, body: Uint8Array.from(body) };
		return url.startsWith("http") ? fetch(url, init) : app.request(url, init);
	};

	const bytesEqual = (actual: Uint8Array | undefined, expected: Buffer) => {
		assert.ok(actual !== undefined);
		assert.deepEqual(Buffer.from(actual), expected);
	};

	const assertInvariants = async (model: ClaimModel) => {
		for (const slot of model.slots.values()) {
			const claim = await store.imageClaim(deliveryId, slot.imageId);
			const hasRef = await store.hasImageRef(deliveryId, slot.imageId);
			const stagingKey = rawObjects.stagingKey(deliveryId, slot.imageId);
			const committedKey = rawObjects.committedKey(deliveryId, slot.imageId);

			if (slot.status === "deleted") {
				assert.ok(claim === undefined && !hasRef);
				continue;
			}
			assert.ok(claim !== undefined, `Missing DB claim for ${slot.imageId}`);
			if (slot.status === "pending") {
				assert.ok(
					claim.status === "pending" &&
						claim.objectKey === stagingKey &&
						claim.messageId === null &&
						!hasRef,
				);
				if (slot.stagingUploaded === "valid") {
					bytesEqual(await rawObjects.readObject(stagingKey), slot.validBytes);
				}
			} else if (slot.status === "staged") {
				assert.ok(
					claim.status === "staged" &&
						claim.objectKey === committedKey &&
						claim.messageId === null &&
						!hasRef &&
						slot.committedBytes !== null,
				);
				bytesEqual(
					await rawObjects.readObject(committedKey),
					slot.committedBytes,
				);
			} else if (slot.status === "bound") {
				assert.ok(slot.committedBytes !== null);
				const expectedSha = sha256OfBytes(slot.committedBytes);
				const assetKey = rawObjects.assetBlobKey(deliveryId, expectedSha);
				assert.ok(
					claim.status === "committed" &&
						claim.sha256 === expectedSha &&
						claim.objectKey === assetKey &&
						claim.expiresAt === null &&
						claim.messageId === slot.messageId &&
						hasRef,
				);
				bytesEqual(await rawObjects.readObject(assetKey), slot.committedBytes);
				const dlRes = await api(
					"GET",
					`/api/deliveries/${deliveryId}/images/${slot.imageId}`,
				);
				let finalRes = dlRes;
				if (mode === "s3") {
					assert.equal(dlRes.status, 307);
					finalRes = await fetch(dlRes.headers.get("location") ?? "");
				}
				assert.equal(finalRes.status, 200);
				bytesEqual(
					new Uint8Array(await finalRes.arrayBuffer()),
					slot.committedBytes,
				);
			}
		}
	};

	return {
		mode,
		deliveryId,
		store,
		rawObjects,
		...(sharedS3 === undefined ? {} : { s3: sharedS3 }),
		setClock: (ms) => {
			clockMs = ms;
			t.mock.timers.setTime(ms);
		},
		armFault: (fault) => {
			armedFault = fault;
		},
		setGcPhase: (active) => {
			gcPhase = active;
		},
		reconcile: async () => {
			gcPhase = true;
			try {
				await coordinator.reconcileOnce();
			} finally {
				gcPhase = false;
			}
		},
		api,
		putTransfer,
		assertInvariants,
		close: async () => {
			ac.abort();
			sessions.close();
			await coordinator.shutdown();
			await rooms.close();
			await rawObjects.close();
			await eventStream.close();
			await store.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
};

type ClaimCmd = fc.AsyncCommand<ClaimModel, ClaimReal>;

const createClaimCmd = (
	slotIdx: number,
	mediaType: ImageMediaType,
): ClaimCmd => ({
	check: (m) => {
		const existing = m.slots.get(slotIdx);
		return existing === undefined || existing.status === "deleted";
	},
	run: async (m, r) => {
		const tag = m.nextTag++;
		const validBytes = validImageBytes(mediaType, tag);
		const res = await r.api(
			"POST",
			`/api/deliveries/${r.deliveryId}/images/uploads`,
			{
				name: `img_${slotIdx}_${tag}.png`,
				mediaType,
				bytes: validBytes.byteLength,
			},
		);
		assert.equal(res.status, 201);
		const created = CreatedImageUpload.parse(await res.json());
		m.slots.set(slotIdx, {
			imageId: created.image.id,
			mediaType,
			validBytes,
			uploadUrl: created.upload.url,
			uploadHeaders: created.upload.headers,
			status: "pending",
			stagingUploaded: "none",
			uploadExpiresAtMs: m.clockMs + 900_000,
			expiresAtMs: m.clockMs + claimCheckTtlMs,
			messageId: null,
			committedBytes: null,
		});
		await r.assertInvariants(m);
	},
	toString: () => `CreateClaim(slot=${slotIdx}, ${mediaType})`,
});

const uploadStagingCmd = (
	slotIdx: number,
	kind: "valid" | "bad-magic" | "malicious-overwrite",
): ClaimCmd => ({
	check: (m) => {
		const s = m.slots.get(slotIdx);
		if (s === undefined || s.status === "deleted") return false;
		if (kind === "malicious-overwrite") {
			return s.status === "staged" || s.status === "bound";
		}
		return s.status === "pending";
	},
	run: async (m, r) => {
		const s = m.slots.get(slotIdx);
		assert.ok(s !== undefined);
		const ticketExpired =
			r.mode === "directory" && m.clockMs > s.uploadExpiresAtMs;
		if (kind === "malicious-overwrite") {
			const evil = evilSameLengthBytes(s.validBytes.byteLength, m.nextTag++);
			const putRes = await r.putTransfer(s.uploadUrl, s.uploadHeaders, evil);
			assert.equal(
				putRes.status,
				ticketExpired ? 404 : r.mode === "directory" ? 409 : 200,
			);
			await r.rawObjects.putObject(
				r.rawObjects.stagingKey(r.deliveryId, s.imageId),
				evil,
				s.mediaType,
			);
			const reComplete = await r.api(
				"POST",
				`/api/deliveries/${r.deliveryId}/images/${s.imageId}/complete`,
			);
			assert.equal(reComplete.status, 200);
		} else {
			const bytes =
				kind === "valid"
					? s.validBytes
					: evilSameLengthBytes(s.validBytes.byteLength, m.nextTag++);
			const putRes = await r.putTransfer(s.uploadUrl, s.uploadHeaders, bytes);
			if (ticketExpired) {
				assert.equal(putRes.status, 404);
			} else {
				assert.equal(putRes.status, 200);
				s.stagingUploaded = kind;
			}
		}
		await r.assertInvariants(m);
	},
	toString: () => `UploadStaging(slot=${slotIdx}, ${kind})`,
});

type CompleteMode =
	| "normal"
	| "concurrent-double"
	| "transient-copy-throw"
	| "transient-copy-false"
	| "transient-inspect-503"
	| "abandoned-completing";

const completeUploadCmd = (slotIdx: number, mode: CompleteMode): ClaimCmd => ({
	check: (m) => {
		const s = m.slots.get(slotIdx);
		if (s === undefined || s.status === "deleted") return false;
		return mode === "normal"
			? true
			: s.status === "pending" && s.stagingUploaded === "valid";
	},
	run: async (m, r) => {
		const s = m.slots.get(slotIdx);
		assert.ok(s !== undefined);
		const path = `/api/deliveries/${r.deliveryId}/images/${s.imageId}/complete`;
		const markStaged = () => {
			s.status = "staged";
			s.committedBytes = Buffer.from(s.validBytes);
		};
		if (s.status !== "pending") {
			assert.equal((await r.api("POST", path)).status, 200);
		} else if (mode === "concurrent-double") {
			const [a, b] = await Promise.all([
				r.api("POST", path),
				r.api("POST", path),
			]);
			assert.equal(a.status, 200);
			assert.equal(b.status, 200);
			markStaged();
		} else if (mode === "transient-copy-throw") {
			if (r.s3 !== undefined) r.s3.failNextCopy();
			else r.armFault("copy-throw");
			assert.ok((await r.api("POST", path)).status >= 500);
		} else if (mode === "transient-copy-false") {
			r.armFault("copy-false");
			assert.equal((await r.api("POST", path)).status, 400);
		} else if (mode === "transient-inspect-503") {
			if (r.s3 !== undefined) r.s3.failNextGetWithStatus(503);
			else r.armFault("inspect-503");
			assert.ok((await r.api("POST", path)).status >= 500);
		} else if (mode === "abandoned-completing") {
			await r.store.updateImageClaimObjectKey(
				r.deliveryId,
				s.imageId,
				`staging/${r.deliveryId}/completing_${m.clockMs - 1}_${s.imageId}`,
			);
			assert.equal((await r.api("POST", path)).status, 200);
			markStaged();
		} else {
			const res = await r.api("POST", path);
			if (s.stagingUploaded === "none") assert.equal(res.status, 400);
			else if (s.stagingUploaded === "bad-magic") {
				assert.equal(res.status, 400);
				s.status = "deleted";
			} else {
				assert.equal(res.status, 200);
				markStaged();
			}
		}
		await r.assertInvariants(m);
	},
	toString: () => `CompleteUpload(slot=${slotIdx}, ${mode})`,
});

const bindToMessageCmd = (slotIdx: number): ClaimCmd => ({
	check: (m) => m.slots.has(slotIdx),
	run: async (m, r) => {
		const s = m.slots.get(slotIdx);
		assert.ok(s !== undefined);
		const res = await r.api(
			"POST",
			`/api/deliveries/${r.deliveryId}/messages`,
			{
				body: `attach_${slotIdx}`,
				images: [s.imageId],
			},
		);
		const expired = s.expiresAtMs !== null && s.expiresAtMs <= m.clockMs;
		if (s.status === "staged" && !expired) {
			assert.equal(res.status, 201);
			const parsed = PostMessageResponse.parse(await res.json());
			s.status = "bound";
			s.expiresAtMs = null;
			s.messageId = parsed.messageId;
		} else if (s.status === "bound") {
			assert.equal(res.status, 409);
		} else {
			assert.equal(res.status, 404);
		}
		await r.assertInvariants(m);
	},
	toString: () => `BindToMessage(slot=${slotIdx})`,
});

const deleteUnboundCmd = (slotIdx: number): ClaimCmd => ({
	check: (m) => m.slots.has(slotIdx),
	run: async (m, r) => {
		const s = m.slots.get(slotIdx);
		assert.ok(s !== undefined);
		r.setGcPhase(true);
		const res = await r
			.api("DELETE", `/api/deliveries/${r.deliveryId}/images/${s.imageId}`)
			.finally(() => r.setGcPhase(false));
		if (s.status === "bound") {
			assert.equal(res.status, 409);
		} else {
			assert.equal(res.status, 204);
			s.status = "deleted";
		}
		await r.assertInvariants(m);
	},
	toString: () => `DeleteUnbound(slot=${slotIdx})`,
});

const concurrentBindAndDeleteCmd = (slotIdx: number): ClaimCmd => ({
	check: (m) => {
		const s = m.slots.get(slotIdx);
		return (
			s !== undefined &&
			s.status === "staged" &&
			s.expiresAtMs !== null &&
			s.expiresAtMs > m.clockMs
		);
	},
	run: async (m, r) => {
		const s = m.slots.get(slotIdx);
		assert.ok(s !== undefined);
		const [bindRes, delRes] = await Promise.all([
			r.api("POST", `/api/deliveries/${r.deliveryId}/messages`, {
				body: `race_${slotIdx}`,
				images: [s.imageId],
			}),
			r.api("DELETE", `/api/deliveries/${r.deliveryId}/images/${s.imageId}`),
		]);
		if (bindRes.status === 201) {
			assert.equal(delRes.status, 409);
			const parsed = PostMessageResponse.parse(await bindRes.json());
			s.status = "bound";
			s.expiresAtMs = null;
			s.messageId = parsed.messageId;
		} else {
			assert.equal(bindRes.status, 404);
			assert.equal(delRes.status, 204);
			s.status = "deleted";
		}
		await r.assertInvariants(m);
	},
	toString: () => `ConcurrentBindAndDelete(slot=${slotIdx})`,
});

const advanceClockCmd = (hours: number): ClaimCmd => ({
	check: () => true,
	run: async (m, r) => {
		m.clockMs += hours * 60 * 60 * 1000;
		r.setClock(m.clockMs);
		await r.assertInvariants(m);
	},
	toString: () => `AdvanceClock(+${hours}h)`,
});

const sweepExpiredCmd = (): ClaimCmd => ({
	check: () => true,
	run: async (m, r) => {
		await r.reconcile();
		let hasLivePendingStaging = false;
		for (const s of m.slots.values()) {
			if (
				(s.status === "pending" || s.status === "staged") &&
				s.expiresAtMs !== null &&
				s.expiresAtMs <= m.clockMs
			) {
				s.status = "deleted";
			} else if (s.status === "pending" && s.stagingUploaded !== "none") {
				hasLivePendingStaging = true;
			}
		}
		if (r.s3 !== undefined && !hasLivePendingStaging) {
			r.s3.runLifecycleExpiration();
		}
		await r.assertInvariants(m);
	},
	toString: () => "SweepExpiredClaims()",
});

const uploadKindArb = fc.constantFrom(
	"valid" as const,
	"valid" as const,
	"bad-magic" as const,
	"malicious-overwrite" as const,
);
const completeModeArb = fc.constantFrom<CompleteMode>(
	"normal",
	"normal",
	"concurrent-double",
	"transient-copy-throw",
	"transient-copy-false",
	"transient-inspect-503",
	"abandoned-completing",
);
const mediaArb = fc.constantFrom<ImageMediaType>(
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
);
const slotArb = fc.integer({ min: 0, max: 2 });
const commandArbs = [
	fc.tuple(slotArb, mediaArb).map(([s, mt]) => createClaimCmd(s, mt)),
	fc.tuple(slotArb, uploadKindArb).map(([s, k]) => uploadStagingCmd(s, k)),
	fc.tuple(slotArb, completeModeArb).map(([s, m]) => completeUploadCmd(s, m)),
	slotArb.map(bindToMessageCmd),
	slotArb.map(deleteUnboundCmd),
	slotArb.map(concurrentBindAndDeleteCmd),
	fc.integer({ min: 4, max: 16 }).map(advanceClockCmd),
	fc.constant(sweepExpiredCmd()),
];

const historicalReproSteps: ClaimCmd[][] = [
	[
		createClaimCmd(0, "image/png"),
		uploadStagingCmd(0, "valid"),
		completeUploadCmd(0, "concurrent-double"),
		uploadStagingCmd(0, "malicious-overwrite"),
		bindToMessageCmd(0),
		createClaimCmd(1, "image/jpeg"),
		uploadStagingCmd(1, "valid"),
		completeUploadCmd(1, "normal"),
		advanceClockCmd(25),
		sweepExpiredCmd(),
		deleteUnboundCmd(0),
	],
	[
		createClaimCmd(0, "image/webp"),
		uploadStagingCmd(0, "valid"),
		completeUploadCmd(0, "transient-copy-throw"),
		completeUploadCmd(0, "transient-inspect-503"),
		completeUploadCmd(0, "abandoned-completing"),
		bindToMessageCmd(0),
	],
	[
		createClaimCmd(0, "image/gif"),
		uploadStagingCmd(0, "valid"),
		completeUploadCmd(0, "normal"),
		concurrentBindAndDeleteCmd(0),
	],
];

const withModelHarness = async (
	t: TestContext,
	mode: "directory" | "s3",
	sharedS3: FakeS3Server | undefined,
	work: (model: ClaimModel, real: ClaimReal) => Promise<void>,
) => {
	const real = await createHarness(t, mode, sharedS3);
	const model: ClaimModel = {
		clockMs: baseClockMs,
		nextTag: 1,
		slots: new Map(),
	};
	try {
		await work(model, real);
	} finally {
		await real.close();
	}
};

const runStatefulSuite = async (
	t: TestContext,
	mode: "directory" | "s3",
	runs: number,
	maxCommands: number,
	sharedS3?: FakeS3Server,
) => {
	for (const steps of historicalReproSteps) {
		await withModelHarness(t, mode, sharedS3, async (model, real) => {
			for (const cmd of steps) if (cmd.check(model)) await cmd.run(model, real);
		});
	}
	await fc.assert(
		fc.asyncProperty(fc.commands(commandArbs, { maxCommands }), (cmds) =>
			withModelHarness(t, mode, sharedS3, (model, real) =>
				fc.asyncModelRun(() => ({ model, real }), cmds),
			),
		),
		pbtOptions(`claim-check.stateful-${mode}`, { runs }),
	);
};

test("Stateful PBT (Directory + PostgreSQL): Claim-Check lifecycle invariants under overwrites, transient 5xx, concurrent CAS, and expiry GC", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: baseClockMs });
	t.after(() => t.mock.timers.reset());
	await runStatefulSuite(t, "directory", 25, 22);
});

test("Stateful PBT (Fake S3 + PostgreSQL): Claim-Check lifecycle invariants under S3 presigned overwrites, HTTP 503, copy drops, and expiry GC", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: baseClockMs });
	const s3 = await startFakeS3Server();
	t.after(async () => {
		await s3.close();
		t.mock.timers.reset();
	});
	await runStatefulSuite(t, "s3", 15, 18, s3);
});
