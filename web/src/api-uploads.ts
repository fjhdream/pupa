import { extractResponseCorrelation } from "@pupa/contract/diagnostics/index.ts";
import { ApiError } from "@pupa/contract/errors.ts";
import {
	type DeliveryId,
	newTraceId,
	type TraceId,
} from "@pupa/contract/ids.ts";
import {
	imageNameHeader,
	maxBytesForMediaType,
	normalizeAttachmentMediaType,
} from "@pupa/contract/images.ts";
import { fillPattern, type ReplyOf } from "@pupa/contract/route.ts";
import { type DirectUploadTarget, webApi } from "@pupa/contract/web-api.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
} from "@pupa/contract/workspaces.ts";
import type { z } from "zod";
import {
	call,
	networkFailure,
	parseResponse,
	type Result,
	send,
	tracedHeaders,
} from "./api-http.ts";
import { type ClientError, recordClientError } from "./diagnostics/http.ts";
import {
	getDiagnosticAccountEpoch,
	webDiagnostics,
} from "./diagnostics/hub.ts";
import { imageSentences } from "./images.ts";

const json = { "content-type": "application/json" };

interface Trace {
	readonly traceId: TraceId;
	readonly epoch: number;
}

interface Claim<Created> {
	readonly created: Created;
	readonly cause: unknown;
}

interface UploadRoute<Reply> {
	readonly pattern: string;
	readonly reply: z.ZodType<Reply>;
}

/** Claim a file, put its bytes in object storage, then complete the claim. */
interface ClaimedUpload<Created, Reply> {
	readonly id: DeliveryId;
	readonly file: File;
	readonly signal: AbortSignal | undefined;
	readonly create: UploadRoute<Created>;
	readonly complete: UploadRoute<Reply>;
	readonly body: object;
	readonly completeBody: object;
	readonly ids: (created: Created) => Record<string, string>;
	/** Whether a 404 means the server has no claims, not that the room is gone. */
	readonly lacksClaims: (response: Response) => Promise<boolean>;
	/** Sends the bytes through the server. A failed claim is the caller's to drop. */
	readonly legacy: (
		trace: Trace,
		failed?: Claim<Created>,
	) => Promise<Result<Reply>>;
}

async function uploadClaimed<
	Created extends { upload: DirectUploadTarget | null },
	Reply,
>(plan: ClaimedUpload<Created, Reply>): Promise<Result<Reply>> {
	const { id, file, signal } = plan;
	const trace = { traceId: newTraceId(), epoch: getDiagnosticAccountEpoch() };
	const create = {
		...trace,
		route: fillPattern(plan.create.pattern, { id }),
		method: "POST",
		stage: "claim_create",
		signal,
	};
	let response: Response;
	try {
		response = await fetch(create.route, {
			method: create.method,
			headers: tracedHeaders(trace.traceId, json),
			body: JSON.stringify(plan.body),
			signal,
		});
	} catch (cause) {
		return networkFailure(cause, create);
	}
	if (response.status === 404 && (await plan.lacksClaims(response))) {
		await response.body?.cancel();
		return plan.legacy(trace);
	}
	const created = await parseResponse(response, plan.create.reply, create);
	if (!created.ok) return created;

	const corr = extractResponseCorrelation(response.headers);
	const claim = { ...trace, traceId: corr.traceId ?? trace.traceId };
	const { upload } = created.value;
	const ids = plan.ids(created.value);
	if (upload === null) return plan.legacy(claim);

	const put = {
		route: "direct-upload",
		method: upload.method,
		stage: "direct_put",
	};
	let stored: Response;
	try {
		stored = await fetch(upload.url, {
			method: upload.method,
			headers: upload.headers,
			body: file,
			signal,
		});
		await stored.body?.cancel();
	} catch (cause) {
		return !signal?.aborted && /^https?:\/\//i.test(upload.url)
			? plan.legacy(claim, { created: created.value, cause })
			: networkFailure(cause, { ...claim, ...put, signal });
	}
	if (!stored.ok) {
		const error: ClientError = {
			kind: "unexpected",
			status: stored.status,
			httpStatus: stored.status,
			...corr,
			traceId: claim.traceId,
			...put,
		};
		const amzRequestId = stored.headers.get("x-amz-request-id") ?? undefined;
		recordClientError(error, { ...ids, amzRequestId }, trace.epoch);
		return { ok: false, error };
	}
	return send(
		{
			...claim,
			route: fillPattern(plan.complete.pattern, { id, ...ids }),
			method: "POST",
			stage: "claim_complete",
			signal,
		},
		plan.complete.reply,
		{
			headers: tracedHeaders(claim.traceId, json),
			body: JSON.stringify(plan.completeBody),
		},
	);
}

function refusedImage(message: string): Result<never> {
	return {
		ok: false,
		error: { kind: "api", code: "invalid_request", message, httpStatus: 400 },
	};
}

export async function uploadImage(
	id: DeliveryId,
	file: File,
	signal?: AbortSignal,
): Promise<Result<ReplyOf<typeof webApi.uploadImage>>> {
	const name = file.name.trim() === "" ? "file" : file.name.slice(0, 200);
	const mediaType = normalizeAttachmentMediaType(file.type, file.name);
	if (mediaType === undefined || file.size <= 0) {
		return refusedImage(imageSentences.type(name));
	}
	const maxBytes = maxBytesForMediaType(mediaType);
	if (file.size > maxBytes) {
		return refusedImage(imageSentences.sizeWithArtifactsHint(name, maxBytes));
	}
	return uploadClaimed({
		id,
		file,
		signal,
		create: webApi.createImageUpload,
		complete: webApi.completeImageUpload,
		body: { name, mediaType, bytes: file.size },
		completeBody: {},
		ids: ({ image }) => ({ imageId: image.id }),
		async lacksClaims(response) {
			// parseResponse still has to read the body when this is another 404.
			const copy = response.clone();
			const missing = ApiError.safeParse(
				await copy.json().catch(() => undefined),
			);
			return (
				missing.success &&
				missing.data.error.code === "not_found" &&
				missing.data.error.message.includes(webApi.createImageUpload.method)
			);
		},
		legacy({ traceId, epoch }, failed) {
			const imageId = failed?.created.image.id;
			if (epoch === getDiagnosticAccountEpoch()) {
				webDiagnostics.recordEvent({
					level: "info",
					domain: "images",
					event:
						failed === undefined
							? "upload.legacy_fallback"
							: "upload.direct_put_fallback",
					traceId,
					fields: {
						stage: failed === undefined ? "claim_create" : "direct_put",
						deliveryId: id,
						...(failed && { imageId, error: failed.cause }),
					},
				});
			}
			if (imageId !== undefined) {
				void call(webApi.deleteImage, { params: { id, imageId } });
			}
			return send(
				{
					route: fillPattern(webApi.uploadImage.pattern, { id }),
					method: "POST",
					traceId,
					epoch,
					stage: "legacy_upload",
					signal,
				},
				webApi.uploadImage.reply,
				{
					headers: tracedHeaders(traceId, {
						"content-type": mediaType,
						[imageNameHeader]: encodeURIComponent(file.name),
					}),
					body: file,
				},
			);
		},
	});
}

export function uploadArtifact(
	id: DeliveryId,
	file: File,
	summary?: string,
	signal?: AbortSignal,
): Promise<Result<ReplyOf<typeof webApi.uploadArtifact>>> {
	const mediaType = file.type || "application/octet-stream";
	const note = summary?.trim();
	const body = {
		name: file.name || "artifact.bin",
		mediaType,
		bytes: file.size,
		...(note ? { summary: note } : {}),
	};
	return uploadClaimed({
		id,
		file,
		signal,
		create: webApi.createArtifactUpload,
		complete: webApi.completeArtifactUpload,
		body,
		completeBody: body,
		ids: ({ artifactId }) => ({ artifactId }),
		lacksClaims: async () => true,
		legacy(trace) {
			return send(
				{
					...trace,
					route: fillPattern(webApi.uploadArtifact.pattern, { id }),
					method: "POST",
					signal,
				},
				webApi.uploadArtifact.reply,
				{
					headers: tracedHeaders(trace.traceId, {
						"content-type": mediaType,
						[artifactNameHeader]: encodeURIComponent(file.name),
						...(note
							? { [artifactSummaryHeader]: encodeURIComponent(note) }
							: {}),
					}),
					body: file,
				},
			);
		},
	});
}
