import type { Hono } from "hono";
import {
	ArtifactId,
	DeliveryId,
	ImageId,
	newId,
} from "../../packages/contract/src/ids.ts";
import {
	imageNameFromHeader,
	imageNameHeader,
	maxBytesForMediaType,
	normalizeAttachmentMediaType,
} from "../../packages/contract/src/images.ts";
import {
	latestArtifacts,
	latestEdition,
} from "../../packages/contract/src/room.ts";
import {
	AcceptArtifactRequest,
	CreateDeliverableRequest,
	CreateImageUploadRequest,
	FinalizeEditionRequest,
	PromoteImageRequest,
	ReopenDeliveryRequest,
	RequestReviewRequest,
} from "../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	artifactLimits,
	artifactNameFromHeader,
	artifactNameHeader,
	artifactSummaryHeader,
	cleanArtifactName,
	type RoomArtifact,
} from "../../packages/contract/src/workspaces.ts";
import {
	apiFail,
	ensureLocalMemberSeat,
	loadProjectedDelivery,
	type MeshWebApiContext,
} from "./web-api-context.ts";

interface PendingDirectUpload {
	readonly deliveryId: DeliveryId;
	readonly imageId: ImageId;
	readonly name: string;
	readonly mediaType: NonNullable<
		ReturnType<typeof normalizeAttachmentMediaType>
	>;
	readonly expectedBytes: number;
	uploadedBytes?: Uint8Array;
}

export function mountMeshArtifactRoutes(
	app: Hono,
	ctx: MeshWebApiContext,
): void {
	const pendingUploads = new Map<string, PendingDirectUpload>();

	app.post("/api/deliveries/:id/images/uploads", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = CreateImageUploadRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "不支持的附件格式或大小超限。");
		}
		const imageId = newId.image();
		const cleanName = parsed.data.name.trim().slice(0, 120) || "file";
		pendingUploads.set(`${parsedId.data}:${imageId}`, {
			deliveryId: parsedId.data,
			imageId,
			name: cleanName,
			mediaType: parsed.data.mediaType,
			expectedBytes: parsed.data.bytes,
		});
		return c.json(
			{
				image: {
					id: imageId,
					name: cleanName,
					mediaType: parsed.data.mediaType,
					bytes: parsed.data.bytes,
				},
				upload: {
					method: "PUT" as const,
					url: `/api/deliveries/${parsedId.data}/images/${imageId}/blob`,
					headers: {
						"content-type": parsed.data.mediaType,
					},
				},
			},
			201,
		);
	});

	app.put("/api/deliveries/:id/images/:imageId/blob", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedImgId = ImageId.safeParse(c.req.param("imageId"));
		if (!parsedId.success || !parsedImgId.success) {
			return apiFail(c, 404, "not_found", "找不到待上传附件。");
		}
		const entry = pendingUploads.get(`${parsedId.data}:${parsedImgId.data}`);
		if (entry === undefined) {
			return apiFail(c, 404, "not_found", "上传会话已过期。");
		}
		const bytes = new Uint8Array(await c.req.arrayBuffer());
		if (bytes.byteLength > maxBytesForMediaType(entry.mediaType)) {
			return apiFail(c, 413, "invalid_request", "附件大小超出限制。");
		}
		entry.uploadedBytes = bytes;
		return c.body(null, 200);
	});

	app.post("/api/deliveries/:id/images/:imageId/complete", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedImgId = ImageId.safeParse(c.req.param("imageId"));
		if (!parsedId.success || !parsedImgId.success) {
			return apiFail(c, 404, "not_found", "找不到待上传附件。");
		}
		const key = `${parsedId.data}:${parsedImgId.data}`;
		const entry = pendingUploads.get(key);
		if (entry === undefined || entry.uploadedBytes === undefined) {
			return apiFail(c, 400, "invalid_request", "尚未完成文件上传。");
		}
		pendingUploads.delete(key);
		const blob = ctx.store.putBlob(
			entry.uploadedBytes,
			entry.mediaType,
			entry.name,
		);
		ctx.store.putImage({
			imageId: entry.imageId,
			deliveryId: entry.deliveryId,
			sha256: blob.sha256,
			mediaType: entry.mediaType,
			filename: entry.name,
			bytes: blob.bytes,
			uploadedBy: ctx.getLocalIdentity().userId,
			createdAt: new Date().toISOString(),
		});
		return c.json({
			image: {
				id: entry.imageId,
				name: entry.name,
				mediaType: entry.mediaType,
				bytes: blob.bytes,
			},
		});
	});

	app.post("/api/deliveries/:id/images", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const fileName = imageNameFromHeader(c.req.header(imageNameHeader));
		const mediaType = normalizeAttachmentMediaType(
			c.req.header("content-type"),
			fileName,
		);
		if (mediaType === undefined) {
			return apiFail(c, 400, "invalid_request", "不支持的附件类型。");
		}
		const bytes = new Uint8Array(await c.req.arrayBuffer());
		if (
			bytes.byteLength === 0 ||
			bytes.byteLength > maxBytesForMediaType(mediaType)
		) {
			return apiFail(c, 400, "invalid_request", "附件为空或超出大小限制。");
		}
		const imageId = newId.image();
		const blob = ctx.store.putBlob(bytes, mediaType, fileName);
		ctx.store.putImage({
			imageId,
			deliveryId: parsedId.data,
			sha256: blob.sha256,
			mediaType,
			filename: fileName,
			bytes: blob.bytes,
			uploadedBy: ctx.getLocalIdentity().userId,
			createdAt: new Date().toISOString(),
		});
		return c.json(
			{
				image: {
					id: imageId,
					name: fileName,
					mediaType,
					bytes: blob.bytes,
				},
			},
			201,
		);
	});

	app.get("/api/deliveries/:id/images/:imageId", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedImgId = ImageId.safeParse(c.req.param("imageId"));
		if (!parsedId.success || !parsedImgId.success) {
			return apiFail(c, 404, "not_found", "找不到该附件。");
		}
		const stored = ctx.store.getImage(parsedId.data, parsedImgId.data);
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		const sha = stored?.sha256 ?? projected?.imageBlobs.get(parsedImgId.data);
		if (sha === undefined) {
			return apiFail(c, 404, "not_found", "找不到该附件。");
		}
		await ctx.ensureBlob(sha);
		const blob = ctx.store.getBlob(sha);
		if (blob === undefined) {
			return apiFail(c, 404, "not_found", "附件文件尚未同步完成。");
		}
		return new Response(new Uint8Array(blob.bytes), {
			status: 200,
			headers: {
				"content-type": stored?.mediaType ?? blob.meta.mediaType,
				"content-length": String(blob.meta.bytes),
				"cache-control": "private, max-age=3600",
			},
		});
	});

	app.delete("/api/deliveries/:id/images/:imageId", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedImgId = ImageId.safeParse(c.req.param("imageId"));
		if (!parsedId.success || !parsedImgId.success) {
			return apiFail(c, 404, "not_found", "找不到该附件。");
		}
		ctx.store.deleteImage(parsedId.data, parsedImgId.data);
		return c.body(null, 204);
	});

	app.post("/api/deliveries/:id/images/:imageId/promote", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedImgId = ImageId.safeParse(c.req.param("imageId"));
		if (!parsedId.success || !parsedImgId.success) {
			return apiFail(c, 404, "not_found", "找不到该附件。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const stored = ctx.store.getImage(parsedId.data, parsedImgId.data);
		if (stored === undefined) {
			return apiFail(c, 404, "not_found", "找不到该附件。");
		}
		let bodyJson: unknown = {};
		try {
			const text = await c.req.text();
			if (text.trim() !== "") {
				bodyJson = JSON.parse(text);
			}
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = PromoteImageRequest.safeParse(bodyJson);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "升级产物参数不合法。");
		}
		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, initial);
		const artifactName = ArtifactName.parse(
			cleanArtifactName(parsed.data.name ?? stored.filename),
		);
		const artifact: RoomArtifact = {
			id: newId.artifact(),
			lineageKey: artifactName,
			name: artifactName,
			version: 1,
			parentArtifactId: null,
			source: {
				kind: "file",
				mediaType: stored.mediaType,
				bytes: stored.bytes,
				sha256: stored.sha256,
			},
			createdBy: member.id,
			runId: null,
			workspaceId: null,
			...(parsed.data.summary !== undefined
				? { summary: parsed.data.summary }
				: {}),
		};
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "artifact.published",
			artifact,
			blobSha256: stored.sha256,
		});
		const refreshed = loadProjectedDelivery(ctx, parsedId.data);
		const resolved = refreshed?.state.artifacts.get(artifact.id) ?? artifact;
		return c.json({ artifact: resolved }, 201);
	});

	app.post("/api/deliveries/:id/artifacts", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const bytes = new Uint8Array(await c.req.arrayBuffer());
		if (bytes.byteLength > artifactLimits.maxBytes) {
			return apiFail(c, 413, "invalid_request", "文件大小超出 100 MB 限制。");
		}
		const name = ArtifactName.parse(
			artifactNameFromHeader(c.req.header(artifactNameHeader)),
		);
		const rawSummary = c.req.header(artifactSummaryHeader);
		let summary: string | undefined;
		if (rawSummary !== undefined && rawSummary !== "") {
			try {
				summary = decodeURIComponent(rawSummary).trim().slice(0, 400);
			} catch (error) {
				void error;
				summary = rawSummary.trim().slice(0, 400);
			}
		}
		const mediaType =
			c.req.header("content-type")?.split(";", 1)[0]?.trim() ||
			"application/octet-stream";
		const blob = ctx.store.putBlob(bytes, mediaType, name);
		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, initial);
		const artifact: RoomArtifact = {
			id: newId.artifact(),
			lineageKey: name,
			name,
			version: 1,
			parentArtifactId: null,
			source: {
				kind: "file",
				mediaType,
				bytes: blob.bytes,
				sha256: blob.sha256,
			},
			createdBy: member.id,
			runId: null,
			workspaceId: null,
			...(summary !== undefined && summary !== "" ? { summary } : {}),
		};
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "artifact.published",
			artifact,
			blobSha256: blob.sha256,
		});
		const refreshed = loadProjectedDelivery(ctx, parsedId.data);
		const resolved = refreshed?.state.artifacts.get(artifact.id) ?? artifact;
		return c.json({ artifact: resolved }, 201);
	});

	app.get("/api/deliveries/:id/artifacts/:artifactId", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedArtId = ArtifactId.safeParse(c.req.param("artifactId"));
		if (!parsedId.success || !parsedArtId.success) {
			return apiFail(c, 404, "not_found", "找不到该产物。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		const artifact = projected?.state.artifacts.get(parsedArtId.data);
		if (
			projected === undefined ||
			artifact === undefined ||
			artifact.source.kind !== "file"
		) {
			return apiFail(c, 404, "not_found", "找不到该产物文件。");
		}
		const sha =
			projected.artifactBlobs.get(artifact.id) ?? artifact.source.sha256;
		await ctx.ensureBlob(sha);
		const blob = ctx.store.getBlob(sha);
		if (blob === undefined) {
			return apiFail(c, 404, "not_found", "产物文件尚未从对端节点同步完成。");
		}
		const filename = artifact.name.split("/").pop() ?? artifact.name;
		const disposition =
			c.req.query("download") === "1"
				? `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
				: "inline";
		return new Response(new Uint8Array(blob.bytes), {
			status: 200,
			headers: {
				"content-type": artifact.source.mediaType,
				"content-length": String(blob.meta.bytes),
				"content-disposition": disposition,
				"x-content-type-options": "nosniff",
			},
		});
	});

	app.post("/api/deliveries/:id/artifacts/:artifactId/accept", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedArtId = ArtifactId.safeParse(c.req.param("artifactId"));
		if (!parsedId.success || !parsedArtId.success) {
			return apiFail(c, 404, "not_found", "找不到该产物。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		const artifact = initial?.state.artifacts.get(parsedArtId.data);
		if (initial === undefined || artifact === undefined) {
			return apiFail(c, 404, "not_found", "找不到该产物。");
		}
		let rawBody: unknown = {};
		try {
			const text = await c.req.text();
			if (text.trim() !== "") {
				rawBody = JSON.parse(text);
			}
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = AcceptArtifactRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "采纳参数不合法。");
		}
		const currentAccepted = initial.state.acceptedArtifacts.get(
			artifact.lineageKey,
		);
		if (
			parsed.data.expectedAcceptedArtifactId !== undefined &&
			(currentAccepted?.artifactId ?? null) !==
				parsed.data.expectedAcceptedArtifactId
		) {
			return apiFail(
				c,
				409,
				"stale_acceptance",
				"终稿状态刚刚发生变化，请刷新后再确认。",
			);
		}
		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, initial);
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "artifact.accepted",
			artifactId: artifact.id,
			lineageKey: artifact.lineageKey,
			acceptedBy: member.id,
			strategy: "manual",
			...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
		});
		return c.json({
			artifactId: artifact.id,
			lineageKey: artifact.lineageKey,
			strategy: "manual" as const,
		});
	});

	app.post("/api/deliveries/:id/deliverables", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = CreateDeliverableRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "交付物信息不合法。");
		}
		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, initial);
		const artifact: RoomArtifact = {
			id: newId.artifact(),
			lineageKey: parsed.data.lineageKey ?? parsed.data.name,
			name: parsed.data.name,
			version: 1,
			parentArtifactId: null,
			source: parsed.data.source,
			createdBy: member.id,
			runId: null,
			workspaceId: null,
			...(parsed.data.summary !== undefined
				? { summary: parsed.data.summary }
				: {}),
		};
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "artifact.published",
			artifact,
		});
		const refreshed = loadProjectedDelivery(ctx, parsedId.data);
		const resolved = refreshed?.state.artifacts.get(artifact.id) ?? artifact;
		return c.json({ artifact: resolved }, 201);
	});

	app.post("/api/deliveries/:id/review-request", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown = {};
		try {
			const text = await c.req.text();
			if (text.trim() !== "") {
				rawBody = JSON.parse(text);
			}
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = RequestReviewRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "提交确认参数不合法。");
		}
		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, initial);
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "delivery.review_requested",
			requestedBy: member.id,
			...(parsed.data.summary !== undefined
				? { summary: parsed.data.summary }
				: {}),
		});
		return c.json({ status: "review" as const });
	});

	app.post("/api/deliveries/:id/editions", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = FinalizeEditionRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "定稿参数不合法。");
		}
		const latest = latestEdition(initial.state);
		const currentNumber = latest?.number ?? 0;
		if (parsed.data.expectedEditionNumber !== currentNumber) {
			return apiFail(
				c,
				409,
				"stale_edition",
				"交付版次已更新，请核对最新版本后再定稿。",
			);
		}
		if (parsed.data.expectedLatestArtifactIds !== undefined) {
			const currentLatestIds = latestArtifacts(initial.state)
				.map((item) => item.id)
				.sort();
			const expectedIds = [...parsed.data.expectedLatestArtifactIds].sort();
			if (
				currentLatestIds.length !== expectedIds.length ||
				currentLatestIds.some((id, idx) => id !== expectedIds[idx])
			) {
				return apiFail(
					c,
					409,
					"stale_edition",
					"交付物列表刚刚更新，请核对后再定稿。",
				);
			}
		}

		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, initial);
		for (const item of parsed.data.acceptArtifacts ?? []) {
			const target = initial.state.artifacts.get(item.artifactId);
			if (target === undefined) {
				continue;
			}
			ctx.appendAndBroadcast(parsedId.data, {
				kind: "artifact.accepted",
				artifactId: target.id,
				lineageKey: target.lineageKey,
				acceptedBy: member.id,
				strategy: "manual",
			});
		}

		const editionId = newId.edition();
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "edition.finalized",
			edition: {
				id: editionId,
				number: currentNumber + 1,
				summary: parsed.data.summary,
				artifactIds: parsed.data.artifactIds,
				basedOnEditionId: latest?.id ?? null,
			},
			finalizedBy: member.id,
			strategy: "manual",
		});

		const refreshed = loadProjectedDelivery(ctx, parsedId.data);
		const storedEdition = refreshed?.state.editions.get(editionId);
		if (storedEdition === undefined) {
			return apiFail(c, 500, "internal", "没能保存交付印本。");
		}
		return c.json({ edition: storedEdition }, 201);
	});

	app.post("/api/deliveries/:id/reopen", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = ReopenDeliveryRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "发起修订参数不合法。");
		}
		if (!initial.state.editions.has(parsed.data.fromEditionId)) {
			return apiFail(c, 404, "not_found", "找不到对应版次。");
		}
		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, initial);
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "delivery.reopened",
			reopenedBy: member.id,
			fromEditionId: parsed.data.fromEditionId,
			...(parsed.data.reason !== undefined
				? { reason: parsed.data.reason }
				: {}),
		});
		return c.json({ status: "review" as const });
	});
}
