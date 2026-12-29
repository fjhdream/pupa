import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { routePath } from "hono/route";
import {
	parseEdgeRequestId,
	parseTraceparent,
} from "../../packages/contract/src/diagnostics/index.ts";
import {
	AttachmentMediaType,
	attachmentLimits,
	imageNameFromHeader,
	imageNameHeader,
	imageSentences,
	maxBytesForMediaType,
} from "../../packages/contract/src/images.ts";
import { machineApi } from "../../packages/contract/src/machine-api.ts";
import {
	type ContractClient,
	type ContractWindows,
	contractHeader,
	contractQuery,
	fenceReasonHeader,
	railwayRequestIdHeader,
	requestIdHeader,
	skewOf,
	traceIdHeader,
	traceIdQuery,
	versionOf,
} from "../../packages/contract/src/version.ts";
import { artifactLimits } from "../../packages/contract/src/workspaces.ts";
import {
	currentTraceContext,
	runWithRequestTrace,
} from "../runtime/diagnostics/index.ts";
import type { Logger } from "../runtime/log.ts";
import { createGuard, isMachinePath } from "./guard.ts";
import { fail } from "./http.ts";
import { BusyError } from "./modules/accounts/index.ts";
import type { ServerDiagnostics } from "./modules/diagnostics/index.ts";
import { objectTransferPrefix } from "./modules/images/index.ts";
import { isInvalidStoredText } from "./stored-text.ts";
import {
	annotateRequestRoute,
	annotateRequestSpan,
	readActiveOtelContext,
	recordSpanError,
} from "./telemetry.ts";
import {
	formatServerTiming,
	initRequestTiming,
	isServerTimingEnabled,
	recordTiming,
} from "./timing.ts";

const secretInPath = /\b(inv|pmt|pss|pek)_[A-Za-z0-9_-]{43}/g;
const transferTicketInPath = /(\/object-transfer\/)[^/?#]+/gi;
const privateBytes =
	/^\/api\/(?:deliveries\/[^/]+\/(?:images|artifacts)\/[^/]+|machine\/(?:jobs\/[^/]+\/images\/[^/]+|workspaces\/[^/]+\/(?:artifacts|blobs)\/[^/]+))$/;
const imageUpload = /^\/api\/deliveries\/[^/]+\/images$/;
const artifactUpload =
	/^\/api\/(?:deliveries\/[^/]+\/artifacts|machine\/workspaces\/[^/]+\/artifacts)$/;
const blobUpload = /^\/api\/machine\/workspaces\/[^/]+\/blobs\/[^/]+$/;
const manifestCommit = /^\/api\/machine\/workspaces\/[^/]+\/manifest$/;
const imageBodyAllowance = 8 * 1024;
const manifestMaxBytes = 2 * 1024 * 1024;
const maxBodyBytes = 256 * 1024;

const limitArtifact = limitBody(
	artifactLimits.maxBytes + imageBodyAllowance,
	"The upload exceeds the 100 MB limit.",
);
const limitManifest = limitBody(
	manifestMaxBytes,
	"The workspace manifest is larger than 2 MB.",
);
const limitOther = limitBody(
	maxBodyBytes,
	"The request body is larger than 256 kB.",
);

function limitBody(maxSize: number, message: string) {
	return bodyLimit({
		maxSize,
		onError: (c) => fail(c, 413, "invalid_request", message),
	});
}

function withoutSecrets(path: string) {
	return path
		.replace(transferTicketInPath, "$1[REDACTED]")
		.replace(secretInPath, "$1_…");
}

export function answerErrors(app: Hono, log: Logger): void {
	app.onError((error, c) => {
		const trace = currentTraceContext(c.req.raw);
		if (trace !== undefined) {
			c.header(traceIdHeader, trace.traceId);
			c.header(requestIdHeader, trace.requestId);
		}
		if (error instanceof BusyError) {
			return fail(
				c,
				429,
				"too_many_attempts",
				"Too many password checks are waiting. Wait for one to finish, then try that check again.",
			);
		}
		const path = withoutSecrets(c.req.path);
		if (isInvalidStoredText(error)) {
			log.warn("http.invalid_text", {
				method: c.req.method,
				path,
				...(trace === undefined
					? {}
					: { traceId: trace.traceId, requestId: trace.requestId }),
			});
			return fail(
				c,
				400,
				"invalid_request",
				"This text cannot contain a NUL character.",
			);
		}
		recordSpanError(error);
		log.error("http.unhandled", {
			method: c.req.method,
			path,
			...(trace === undefined
				? {}
				: { traceId: trace.traceId, requestId: trace.requestId }),
			error,
		});
		return fail(
			c,
			500,
			"internal",
			"The server failed to handle this request. Retry it once. If it fails again, read the server log event http.unhandled.",
		);
	});
}

export function observeApi(
	app: Hono,
	{
		log,
		diagnostics,
	}: {
		log: Logger;
		diagnostics: Pick<ServerDiagnostics, "recordMachineFence">;
	},
): void {
	app.use("/api/*", async (c, next) => {
		const incomingTraceId =
			c.req.header(traceIdHeader) ?? c.req.query(traceIdQuery);
		const edgeRequestId = parseEdgeRequestId(
			c.req.header(railwayRequestIdHeader),
		);
		const otelTraceId =
			readActiveOtelContext()?.traceId ??
			parseTraceparent(c.req.header("traceparent"))?.traceId;
		const safePath = withoutSecrets(c.req.path);
		const startedAt = performance.now();
		await runWithRequestTrace(
			c.req.raw,
			{
				route: safePath,
				method: c.req.method,
				incomingTraceId,
				...(otelTraceId === undefined ? {} : { otelTraceId }),
				...(edgeRequestId === undefined ? {} : { edgeRequestId }),
			},
			async (trace) => {
				annotateRequestSpan({
					traceId: trace.traceId,
					requestId: trace.requestId,
					...(trace.edgeRequestId === undefined
						? {}
						: { edgeRequestId: trace.edgeRequestId }),
				});
				c.header(traceIdHeader, trace.traceId);
				c.header(requestIdHeader, trace.requestId);
				let matchedRoute: string | undefined;
				try {
					await next();
					const candidateRoute = routePath(c);
					if (
						candidateRoute !== undefined &&
						candidateRoute !== "*" &&
						candidateRoute !== "/api/*"
					) {
						matchedRoute = candidateRoute;
						annotateRequestRoute(c.req.method, matchedRoute);
					}
					const fenceReason = c.res.headers.get(fenceReasonHeader);
					if (fenceReason !== null) {
						log.warn("machine.fenced", {
							reason: fenceReason,
							status: c.res.status,
							path: safePath,
						});
						diagnostics.recordMachineFence({
							reason: fenceReason,
							status: c.res.status,
							traceId: trace.traceId,
						});
					}
				} finally {
					c.header(traceIdHeader, trace.traceId);
					c.header(requestIdHeader, trace.requestId);
					const status = c.res?.status ?? 500;
					const durationMs =
						Math.round((performance.now() - startedAt) * 10) / 10;
					const level =
						status >= 500 ? "error" : status >= 400 ? "warn" : "info";
					log[level]("http.request", {
						message: `${c.req.method} ${safePath} ${status} ${durationMs}ms [${trace.requestId}]`,
						method: c.req.method,
						path: safePath,
						...(matchedRoute === undefined ? {} : { route: matchedRoute }),
						status,
						durationMs,
					});
				}
			},
		);
	});

	app.use("/api/*", async (c, next) => {
		if (!isServerTimingEnabled()) {
			await next();
			return;
		}
		initRequestTiming(c.req.raw);
		const startedAt = performance.now();
		await next();
		recordTiming(c.req.raw, "total", performance.now() - startedAt);
		const header = formatServerTiming(c.req.raw);
		if (header !== undefined) {
			c.header("Server-Timing", header);
		}
	});

	app.use("/api/*", async (c, next) => {
		await next();
		c.header(
			"Cache-Control",
			c.req.method === "GET" &&
				c.res.status === 200 &&
				privateBytes.test(c.req.path)
				? "private"
				: "no-store",
		);
	});
}

export function guardRequests(app: Hono, publicUrl: URL | undefined): void {
	const guard = createGuard(publicUrl);
	app.use("*", async (c, next) => {
		const rejection = guard({
			method: c.req.method,
			path: c.req.path,
			host: c.req.header("host") ?? new URL(c.req.url).host,
			origin: c.req.header("origin"),
			contentType: c.req.header("content-type"),
		});
		if (rejection !== null) {
			return fail(c, rejection.status, rejection.code, rejection.message);
		}
		await next();
	});
}

export function limitApi(
	app: Hono,
	{ log, contract }: { log: Logger; contract: ContractWindows },
): void {
	app.use("/api/*", async (c, next) => {
		const client: ContractClient = isMachinePath(c.req.path)
			? "machine"
			: "web";
		const sent = c.req.header(contractHeader) ?? c.req.query(contractQuery);
		if (
			sent === undefined &&
			client === "machine" &&
			c.req.path === machineApi.jobs.pattern
		) {
			log.warn("machine.contract_missing", {
				hint: "This machine program is older than contract versions. Update Pupa's code on that computer.",
			});
		}
		if (skewOf(versionOf(sent), contract[client]) === "client-too-old") {
			return fail(
				c,
				426,
				"client_outdated",
				client === "machine"
					? "This machine program is too old for this server. Update Pupa's code on that computer, then start the machine again."
					: "This page is too old for this server. Refresh the page.",
			);
		}
		await next();
	});

	app.use(`${objectTransferPrefix}/*`, (c, next) =>
		bodyLimit({
			maxSize: attachmentLimits.maxBytes + imageBodyAllowance,
			onError: () =>
				fail(
					c,
					413,
					"invalid_request",
					imageSentences.size(
						imageNameFromHeader(c.req.header(imageNameHeader)),
						attachmentLimits.maxBytes,
					),
				),
		})(c, next),
	);

	app.use("/api/*", async (c, next) => {
		if (c.req.method === "POST" && imageUpload.test(c.req.path)) {
			const name = imageNameFromHeader(c.req.header(imageNameHeader));
			const declared = AttachmentMediaType.safeParse(
				c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase(),
			);
			const cap = declared.success
				? maxBytesForMediaType(declared.data)
				: attachmentLimits.maxBytes;
			return bodyLimit({
				maxSize: cap + imageBodyAllowance,
				onError: () =>
					declared.success
						? fail(c, 413, "invalid_request", imageSentences.size(name, cap))
						: fail(c, 400, "invalid_request", imageSentences.type(name)),
			})(c, next);
		}
		if (
			(c.req.method === "POST" && artifactUpload.test(c.req.path)) ||
			(c.req.method === "PUT" && blobUpload.test(c.req.path))
		) {
			return limitArtifact(c, next);
		}
		if (c.req.method === "POST" && manifestCommit.test(c.req.path)) {
			return limitManifest(c, next);
		}
		return limitOther(c, next);
	});
}
