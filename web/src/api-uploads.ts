import { extractResponseCorrelation } from "@pupa/contract/diagnostics/index.ts";
import {
	type DeliveryId,
	newTraceId,
	type TraceId,
} from "@pupa/contract/ids.ts";
import { fillPattern, type ReplyOf } from "@pupa/contract/route.ts";
import { webApi } from "@pupa/contract/web-api.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
} from "@pupa/contract/workspaces.ts";
import type { z } from "zod";
import { type ClientError, recordClientError } from "./diagnostics/http.ts";
import { getDiagnosticAccountEpoch } from "./diagnostics/hub.ts";

export type UploadResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: ClientError };

export interface DirectUploadDeps {
	tracedHeaders: (
		traceId: TraceId,
		extra?: Record<string, string>,
	) => Record<string, string>;
	parseHeaderId: <T>(
		schema: {
			safeParse: (
				input: unknown,
			) => { success: true; data: T } | { success: false };
		},
		value: string | null,
	) => T | undefined;
	parseResponse: <T>(
		response: Response,
		schema: z.ZodType<T>,
		route: string,
		method: string,
		fallbackTraceId: TraceId,
		stage?: string,
		epoch?: number,
	) => Promise<UploadResult<T>>;
	networkFailure: (
		cause: unknown,
		traceId: TraceId,
		route: string,
		method: string,
		stage?: string,
		signal?: AbortSignal,
		epoch?: number,
	) => UploadResult<never>;
}

async function legacyUploadArtifact(
	deps: DirectUploadDeps,
	id: DeliveryId,
	file: File,
	summary: string | undefined,
	signal: AbortSignal | undefined,
	traceId: TraceId,
	epoch: number,
): Promise<UploadResult<ReplyOf<typeof webApi.uploadArtifact>>> {
	const route = fillPattern(webApi.uploadArtifact.pattern, { id });
	const headers: Record<string, string> = deps.tracedHeaders(traceId, {
		"content-type": file.type || "application/octet-stream",
		[artifactNameHeader]: encodeURIComponent(file.name),
	});
	const trimmedSummary = summary?.trim();
	if (trimmedSummary !== undefined && trimmedSummary !== "") {
		headers[artifactSummaryHeader] = encodeURIComponent(trimmedSummary);
	}
	let response: Response;
	try {
		response = await fetch(route, {
			method: "POST",
			headers,
			body: file,
			signal,
		});
	} catch (cause) {
		return deps.networkFailure(
			cause,
			traceId,
			route,
			"POST",
			undefined,
			signal,
			epoch,
		);
	}
	return deps.parseResponse(
		response,
		webApi.uploadArtifact.reply,
		route,
		"POST",
		traceId,
		undefined,
		epoch,
	);
}

export async function uploadArtifactDirect(
	deps: DirectUploadDeps,
	id: DeliveryId,
	file: File,
	summary?: string,
	signal?: AbortSignal,
): Promise<UploadResult<ReplyOf<typeof webApi.uploadArtifact>>> {
	const traceId = newTraceId();
	const epoch = getDiagnosticAccountEpoch();
	const mediaType = file.type || "application/octet-stream";
	const trimmedSummary = summary?.trim();
	const payload = {
		name: file.name || "artifact.bin",
		mediaType,
		bytes: file.size,
		...(trimmedSummary ? { summary: trimmedSummary } : {}),
	};
	const createRoute = fillPattern(webApi.createArtifactUpload.pattern, { id });
	let createResponse: Response;
	try {
		createResponse = await fetch(createRoute, {
			method: "POST",
			headers: deps.tracedHeaders(traceId, {
				"content-type": "application/json",
			}),
			body: JSON.stringify(payload),
			signal,
		});
	} catch (cause) {
		return deps.networkFailure(
			cause,
			traceId,
			createRoute,
			"POST",
			"claim_create",
			signal,
			epoch,
		);
	}
	if (createResponse.status === 404) {
		await createResponse.body?.cancel();
		return legacyUploadArtifact(
			deps,
			id,
			file,
			summary,
			signal,
			traceId,
			epoch,
		);
	}
	const created = await deps.parseResponse(
		createResponse,
		webApi.createArtifactUpload.reply,
		createRoute,
		"POST",
		traceId,
		"claim_create",
		epoch,
	);
	if (!created.ok) {
		return created;
	}
	const claimCorr = extractResponseCorrelation(createResponse.headers);
	const claimTraceId = claimCorr.traceId ?? traceId;
	if (created.value.upload === null) {
		return legacyUploadArtifact(
			deps,
			id,
			file,
			summary,
			signal,
			claimTraceId,
			epoch,
		);
	}
	let putResponse: Response;
	try {
		putResponse = await fetch(created.value.upload.url, {
			method: created.value.upload.method,
			headers: created.value.upload.headers,
			body: file,
			signal,
		});
		await putResponse.body?.cancel();
	} catch (cause) {
		if (!signal?.aborted && /^https?:\/\//i.test(created.value.upload.url)) {
			return legacyUploadArtifact(
				deps,
				id,
				file,
				summary,
				signal,
				claimTraceId,
				epoch,
			);
		}
		return deps.networkFailure(
			cause,
			claimTraceId,
			"direct-upload",
			created.value.upload.method,
			"direct_put",
			signal,
			epoch,
		);
	}
	if (!putResponse.ok) {
		const amzRequestId =
			putResponse.headers.get("x-amz-request-id") ?? undefined;
		const error: ClientError = {
			kind: "unexpected",
			status: putResponse.status,
			httpStatus: putResponse.status,
			traceId: claimTraceId,
			...(claimCorr.requestId !== undefined
				? { requestId: claimCorr.requestId }
				: {}),
			...(claimCorr.otelTraceId !== undefined
				? { otelTraceId: claimCorr.otelTraceId }
				: {}),
			...(claimCorr.edgeRequestId !== undefined
				? { edgeRequestId: claimCorr.edgeRequestId }
				: {}),
			route: "direct-upload",
			method: created.value.upload.method,
			stage: "direct_put",
		};
		recordClientError(
			error,
			{
				artifactId: created.value.artifactId,
				...(amzRequestId !== undefined ? { amzRequestId } : {}),
			},
			epoch,
		);
		return { ok: false, error };
	}
	const completeRoute = fillPattern(webApi.completeArtifactUpload.pattern, {
		id,
		artifactId: created.value.artifactId,
	});
	let completeResponse: Response;
	try {
		completeResponse = await fetch(completeRoute, {
			method: "POST",
			headers: deps.tracedHeaders(claimTraceId, {
				"content-type": "application/json",
			}),
			body: JSON.stringify(payload),
			signal,
		});
	} catch (cause) {
		return deps.networkFailure(
			cause,
			claimTraceId,
			completeRoute,
			"POST",
			"claim_complete",
			signal,
			epoch,
		);
	}
	return deps.parseResponse(
		completeResponse,
		webApi.completeArtifactUpload.reply,
		completeRoute,
		"POST",
		claimTraceId,
		"claim_complete",
		epoch,
	);
}
