import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";
import {
	ApiError,
	type ApiErrorCode,
	staleAcceptanceMessage,
	staleEditionMessage,
} from "@pupa/contract/errors.ts";
import {
	type ArtifactId,
	type CheckId,
	type DeliveryId,
	type ImageId,
	type MachineId,
	newId,
	type OrgId,
	RequestId,
	type RunId,
	TraceId,
	type UserId,
	type WorkspaceId,
} from "@pupa/contract/ids.ts";
import {
	type AttachmentMediaType,
	imageNameHeader,
	imageSentences,
	maxBytesForMediaType,
	normalizeAttachmentMediaType,
} from "@pupa/contract/images.ts";
import {
	type AnyRoute,
	type BodyOf,
	fillPattern,
	type ParamsOf,
	type ReplyOf,
} from "@pupa/contract/route.ts";
import {
	contractHeader,
	contractQuery,
	contractVersion,
	requestIdHeader,
	traceIdHeader,
} from "@pupa/contract/version.ts";
import {
	type AcceptArtifactRequest,
	type InviteToken,
	webApi,
} from "@pupa/contract/web-api.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
	type SyncDirection,
	type SyncMode,
} from "@pupa/contract/workspaces.ts";
import { z } from "zod";
import { desktopUpdate } from "./desktop-update.ts";
import {
	buildHttpFault,
	type ClientError,
	type ClientErrorMeta,
	causalFromClientError,
	recordClientError,
} from "./diagnostics/http.ts";
import {
	getDiagnosticAccountEpoch,
	webDiagnostics,
} from "./diagnostics/hub.ts";

export { type ClientError, type ClientErrorMeta, causalFromClientError };

const UnknownApiError = z.object({
	error: z.object({
		code: z.string(),
		message: z.string().min(1),
		traceId: TraceId.optional(),
		requestId: RequestId.optional(),
	}),
});

export type Result<T> =
	| { ok: true; value: T }
	| { ok: false; error: ClientError };

const sessionListeners = new Set<() => void>();

export const onSessionChanged = (listener: () => void) => {
	sessionListeners.add(listener);
	return () => {
		sessionListeners.delete(listener);
	};
};

const announceSessionChanged = () => {
	for (const listener of sessionListeners) listener();
};

const readBody = async (response: Response): Promise<unknown> => {
	const text = await response.text();
	if (text === "") return null;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const versioned = { [contractHeader]: String(contractVersion.web) };

const tracedHeaders = (
	traceId: TraceId,
	extra?: Record<string, string>,
): Record<string, string> => ({
	...versioned,
	[traceIdHeader]: traceId,
	...extra,
});

const parseHeaderId = <T>(
	schema: {
		safeParse: (
			input: unknown,
		) => { success: true; data: T } | { success: false };
	},
	value: string | null,
): T | undefined => {
	if (value === null || value === "") return undefined;
	const parsed = schema.safeParse(value.trim());
	return parsed.success ? parsed.data : undefined;
};

const outdatedListeners = new Set<() => void>();
let outdated = false;

export const onOutdated = (listener: () => void) => {
	outdatedListeners.add(listener);
	return () => {
		outdatedListeners.delete(listener);
	};
};

export const isOutdated = () => outdated;

const announceOutdated = () => {
	if (outdated) return;
	outdated = true;
	for (const listener of outdatedListeners) listener();
};

const parseResponse = async <T>(
	response: Response,
	schema: z.ZodType<T>,
	route: string,
	method: string,
	fallbackTraceId: TraceId,
	stage?: string,
	epoch?: number,
): Promise<Result<T>> => {
	const headerTraceId = parseHeaderId(
		TraceId,
		response.headers.get(traceIdHeader),
	);
	const headerRequestId = parseHeaderId(
		RequestId,
		response.headers.get(requestIdHeader),
	);
	const serverTiming = response.headers.get("server-timing") ?? undefined;
	const baseMeta: ClientErrorMeta = {
		httpStatus: response.status,
		route,
		method,
		...(serverTiming !== undefined && serverTiming !== ""
			? { serverTiming }
			: {}),
		...(stage !== undefined ? { stage } : {}),
	};
	const payload = await readBody(response).catch(() => undefined);
	if (response.ok) {
		const parsed = schema.safeParse(payload);
		if (parsed.success) return { ok: true, value: parsed.data };
		const error: ClientError = {
			kind: "unexpected",
			status: response.status,
			...baseMeta,
			traceId: headerTraceId ?? fallbackTraceId,
			...(headerRequestId !== undefined ? { requestId: headerRequestId } : {}),
		};
		recordClientError(error, { schemaMismatch: true }, epoch);
		return { ok: false, error };
	}
	const failure = ApiError.safeParse(payload);
	if (!failure.success) {
		const other = UnknownApiError.safeParse(payload);
		if (other.success) {
			const traceId =
				headerTraceId ?? other.data.error.traceId ?? fallbackTraceId;
			const requestId = headerRequestId ?? other.data.error.requestId;
			const error: ClientError = {
				kind: "unrecognized",
				message: other.data.error.message,
				...baseMeta,
				rawCode: other.data.error.code,
				traceId,
				...(requestId !== undefined ? { requestId } : {}),
			};
			recordClientError(error, undefined, epoch);
			return { ok: false, error };
		}
		const error: ClientError = {
			kind: "unexpected",
			status: response.status,
			...baseMeta,
			traceId: headerTraceId ?? fallbackTraceId,
			...(headerRequestId !== undefined ? { requestId: headerRequestId } : {}),
		};
		recordClientError(error, undefined, epoch);
		return { ok: false, error };
	}
	if (failure.data.error.code === "unauthenticated") announceSessionChanged();
	if (failure.data.error.code === "client_outdated") announceOutdated();
	const traceId =
		headerTraceId ?? failure.data.error.traceId ?? fallbackTraceId;
	const requestId = headerRequestId ?? failure.data.error.requestId;
	const error: ClientError = {
		kind: "api",
		code: failure.data.error.code,
		message: failure.data.error.message,
		...baseMeta,
		traceId,
		...(requestId !== undefined ? { requestId } : {}),
	};
	recordClientError(error, undefined, epoch);
	return { ok: false, error };
};

const networkFailure = (
	cause: unknown,
	traceId: TraceId,
	route: string,
	method: string,
	stage?: string,
	signal?: AbortSignal,
	epoch?: number,
): Result<never> => {
	const error: ClientError = {
		kind: "network",
		cause,
		traceId,
		route,
		method,
		...(stage !== undefined ? { stage } : {}),
	};
	if (!signal?.aborted) recordClientError(error, undefined, epoch);
	return { ok: false, error };
};

const request = async <T>(
	path: string,
	schema: z.ZodType<T>,
	write?: { method: "POST" | "PUT" | "DELETE"; body?: unknown },
	signal?: AbortSignal,
): Promise<Result<T>> => {
	const method = write?.method ?? "GET";
	const traceId = newId.trace();
	const epoch = getDiagnosticAccountEpoch();
	let response: Response;
	try {
		response = await fetch(
			path,
			write === undefined
				? { headers: tracedHeaders(traceId), signal }
				: {
						method: write.method,
						headers: tracedHeaders(traceId, {
							"content-type": "application/json",
						}),
						body:
							write.body === undefined ? undefined : JSON.stringify(write.body),
					},
		);
	} catch (cause) {
		return networkFailure(
			cause,
			traceId,
			path,
			method,
			undefined,
			signal,
			epoch,
		);
	}
	return parseResponse(
		response,
		schema,
		path,
		method,
		traceId,
		undefined,
		epoch,
	);
};

type Input<R extends AnyRoute> = {
	params?: ParamsOf<R>;
	body?: BodyOf<R>;
};

const call = <R extends AnyRoute>(
	route: R,
	input: Input<R> = {},
): Promise<Result<ReplyOf<R>>> =>
	request(
		fillPattern(route.pattern, input.params),
		route.reply as z.ZodType<ReplyOf<R>>,
		route.method === "GET"
			? undefined
			: {
					method: route.method,
					body: route.method === "POST" ? (input.body ?? {}) : undefined,
				},
	);

const legacyUploadImage = async (
	id: DeliveryId,
	file: File,
	mediaType: AttachmentMediaType,
	signal?: AbortSignal,
	traceId: TraceId = newId.trace(),
	epoch: number = getDiagnosticAccountEpoch(),
): Promise<Result<ReplyOf<typeof webApi.uploadImage>>> => {
	const route = fillPattern(webApi.uploadImage.pattern, { id });
	let response: Response;
	try {
		response = await fetch(route, {
			method: "POST",
			headers: tracedHeaders(traceId, {
				"content-type": mediaType,
				[imageNameHeader]: encodeURIComponent(file.name),
			}),
			body: file,
			signal,
		});
	} catch (cause) {
		return networkFailure(
			cause,
			traceId,
			route,
			"POST",
			"legacy_upload",
			signal,
			epoch,
		);
	}
	return parseResponse(
		response,
		webApi.uploadImage.reply,
		route,
		"POST",
		traceId,
		"legacy_upload",
		epoch,
	);
};

const uploadImage = async (
	id: DeliveryId,
	file: File,
	signal?: AbortSignal,
): Promise<Result<ReplyOf<typeof webApi.uploadImage>>> => {
	const name = file.name.trim() === "" ? "file" : file.name.slice(0, 200);
	const mediaType = normalizeAttachmentMediaType(file.type, file.name);
	if (mediaType === undefined || file.size <= 0) {
		return {
			ok: false,
			error: {
				kind: "api",
				code: "invalid_request",
				message: imageSentences.type(name),
				httpStatus: 400,
			},
		};
	}
	const maxBytes = maxBytesForMediaType(mediaType);
	if (file.size > maxBytes) {
		return {
			ok: false,
			error: {
				kind: "api",
				code: "invalid_request",
				message: imageSentences.sizeWithArtifactsHint(name, maxBytes),
				httpStatus: 400,
			},
		};
	}

	const traceId = newId.trace();
	const epoch = getDiagnosticAccountEpoch();
	const createRoute = fillPattern(webApi.createImageUpload.pattern, { id });
	let createResponse: Response;
	try {
		createResponse = await fetch(createRoute, {
			method: "POST",
			headers: tracedHeaders(traceId, { "content-type": "application/json" }),
			body: JSON.stringify({
				name,
				mediaType,
				bytes: file.size,
			}),
			signal,
		});
	} catch (cause) {
		return networkFailure(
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
		const errBody = await readBody(createResponse).catch(() => undefined);
		const apiErr = ApiError.safeParse(errBody);
		if (
			apiErr.success &&
			apiErr.data.error.code === "not_found" &&
			apiErr.data.error.message.includes(webApi.createImageUpload.method)
		) {
			if (epoch === getDiagnosticAccountEpoch()) {
				webDiagnostics.recordEvent({
					level: "info",
					domain: "images",
					event: "upload.legacy_fallback",
					traceId,
					fields: { stage: "claim_create", deliveryId: id },
				});
			}
			return legacyUploadImage(id, file, mediaType, signal, traceId, epoch);
		}
		const headerTraceId = parseHeaderId(
			TraceId,
			createResponse.headers.get(traceIdHeader),
		);
		const error: ClientError = apiErr.success
			? {
					kind: "api",
					code: apiErr.data.error.code,
					message: apiErr.data.error.message,
					httpStatus: 404,
					route: createRoute,
					method: "POST",
					stage: "claim_create",
					traceId: headerTraceId ?? apiErr.data.error.traceId ?? traceId,
				}
			: {
					kind: "unexpected",
					status: 404,
					httpStatus: 404,
					route: createRoute,
					method: "POST",
					stage: "claim_create",
					traceId: headerTraceId ?? traceId,
				};
		recordClientError(error, undefined, epoch);
		return { ok: false, error };
	}

	const created = await parseResponse(
		createResponse,
		webApi.createImageUpload.reply,
		createRoute,
		"POST",
		traceId,
		"claim_create",
		epoch,
	);
	if (!created.ok) return created;

	const claimTraceId =
		parseHeaderId(TraceId, createResponse.headers.get(traceIdHeader)) ??
		traceId;

	let transferResponse: Response;
	try {
		transferResponse = await fetch(created.value.upload.url, {
			method: created.value.upload.method,
			headers: created.value.upload.headers,
			body: file,
			signal,
		});
		await transferResponse.body?.cancel();
	} catch (cause) {
		if (!signal?.aborted && /^https?:\/\//i.test(created.value.upload.url)) {
			if (epoch === getDiagnosticAccountEpoch()) {
				webDiagnostics.recordEvent({
					level: "warn",
					domain: "images",
					event: "upload.direct_put_fallback",
					traceId: claimTraceId,
					fields: {
						stage: "direct_put",
						deliveryId: id,
						imageId: created.value.image.id,
						error: cause,
					},
				});
			}
			void call(webApi.deleteImage, {
				params: { id, imageId: created.value.image.id },
			});
			return legacyUploadImage(
				id,
				file,
				mediaType,
				signal,
				claimTraceId,
				epoch,
			);
		}
		return networkFailure(
			cause,
			claimTraceId,
			"direct-upload",
			created.value.upload.method,
			"direct_put",
			signal,
			epoch,
		);
	}
	if (!transferResponse.ok) {
		const amzRequestId =
			transferResponse.headers.get("x-amz-request-id") ?? undefined;
		const error: ClientError = {
			kind: "unexpected",
			status: transferResponse.status,
			httpStatus: transferResponse.status,
			traceId: claimTraceId,
			route: "direct-upload",
			method: created.value.upload.method,
			stage: "direct_put",
		};
		recordClientError(
			error,
			{
				imageId: created.value.image.id,
				...(amzRequestId !== undefined ? { amzRequestId } : {}),
			},
			epoch,
		);
		return { ok: false, error };
	}

	const completeRoute = fillPattern(webApi.completeImageUpload.pattern, {
		id,
		imageId: created.value.image.id,
	});
	let completeResponse: Response;
	try {
		completeResponse = await fetch(completeRoute, {
			method: "POST",
			headers: tracedHeaders(claimTraceId, {
				"content-type": "application/json",
			}),
			body: "{}",
			signal,
		});
	} catch (cause) {
		return networkFailure(
			cause,
			claimTraceId,
			completeRoute,
			"POST",
			"claim_complete",
			signal,
			epoch,
		);
	}
	return parseResponse(
		completeResponse,
		webApi.completeImageUpload.reply,
		completeRoute,
		"POST",
		claimTraceId,
		"claim_complete",
		epoch,
	);
};

const uploadArtifact = async (
	id: DeliveryId,
	file: File,
	summary?: string,
	signal?: AbortSignal,
): Promise<Result<ReplyOf<typeof webApi.uploadArtifact>>> => {
	const traceId = newId.trace();
	const epoch = getDiagnosticAccountEpoch();
	const route = fillPattern(webApi.uploadArtifact.pattern, { id });
	const headers: Record<string, string> = tracedHeaders(traceId, {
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
		return networkFailure(
			cause,
			traceId,
			route,
			"POST",
			undefined,
			signal,
			epoch,
		);
	}
	return parseResponse(
		response,
		webApi.uploadArtifact.reply,
		route,
		"POST",
		traceId,
		undefined,
		epoch,
	);
};

// Native image and download requests can't set the API version header.
const mediaUrl = (path: string) =>
	`${path}?${contractQuery}=${contractVersion.web}`;

export const api = {
	session: () => call(webApi.session),
	setup: (body: BodyOf<typeof webApi.setup>) => call(webApi.setup, { body }),
	login: (body: BodyOf<typeof webApi.login>) => call(webApi.login, { body }),
	logout: () => call(webApi.logout),
	signup: (body: BodyOf<typeof webApi.signup>) => call(webApi.signup, { body }),
	changePassword: (body: BodyOf<typeof webApi.changePassword>) =>
		call(webApi.changePassword, { body }),
	users: () => call(webApi.users),
	resetPassword: (id: UserId) => call(webApi.resetPassword, { params: { id } }),
	revokeMachinesOf: (id: UserId) =>
		call(webApi.revokeMachinesOf, { params: { id } }),
	listDeliveries: () => call(webApi.deliveries),
	orgs: () => call(webApi.orgs),
	createOrg: (body: BodyOf<typeof webApi.createOrg>) =>
		call(webApi.createOrg, { body }),
	orgMembers: (orgId: OrgId) => call(webApi.orgMembers, { params: { orgId } }),
	createOrgInvite: (
		orgId: OrgId,
		body: BodyOf<typeof webApi.createOrgInvite>,
	) => call(webApi.createOrgInvite, { params: { orgId }, body }),
	orgDeliveries: (orgId: OrgId) =>
		call(webApi.orgDeliveries, { params: { orgId } }),
	createOrgDelivery: (
		orgId: OrgId,
		body: BodyOf<typeof webApi.createOrgDelivery>,
	) => call(webApi.createOrgDelivery, { params: { orgId }, body }),
	addAgent: (id: DeliveryId, body: BodyOf<typeof webApi.addAgent>) =>
		call(webApi.addAgent, { params: { id }, body }),
	messagePage: (id: DeliveryId, after: number, signal?: AbortSignal) =>
		request(
			`${fillPattern(webApi.messagePage.pattern, { id })}?after=${after}`,
			webApi.messagePage.reply,
			undefined,
			signal,
		),
	stepPage: (id: DeliveryId, after: number, signal?: AbortSignal) =>
		request(
			`${fillPattern(webApi.stepPage.pattern, { id })}?after=${after}`,
			webApi.stepPage.reply,
			undefined,
			signal,
		),
	postMessage: (id: DeliveryId, body: BodyOf<typeof webApi.postMessage>) =>
		call(webApi.postMessage, { params: { id }, body }),
	uploadImage: (id: DeliveryId, file: File, signal?: AbortSignal) =>
		uploadImage(id, file, signal),
	deleteImage: (id: DeliveryId, imageId: ImageId) =>
		call(webApi.deleteImage, { params: { id, imageId } }),
	promoteImage: (
		id: DeliveryId,
		imageId: ImageId,
		body?: BodyOf<typeof webApi.promoteImage>,
	) =>
		call(webApi.promoteImage, {
			params: { id, imageId },
			body: body ?? {},
		}),
	uploadArtifact: (
		id: DeliveryId,
		file: File,
		summary?: string,
		signal?: AbortSignal,
	) => uploadArtifact(id, file, summary, signal),
	artifactUrl: (id: DeliveryId, artifactId: ArtifactId) =>
		mediaUrl(fillPattern(webApi.downloadArtifact.pattern, { id, artifactId })),
	imageUrl: (id: DeliveryId, imageId: ImageId) =>
		mediaUrl(fillPattern(webApi.image.pattern, { id, imageId })),
	acceptArtifact: (
		id: DeliveryId,
		artifactId: ArtifactId,
		body: AcceptArtifactRequest = {},
	) =>
		call(webApi.acceptArtifact, {
			params: { id, artifactId },
			body,
		}),
	createDeliverable: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.createDeliverable>,
	) => call(webApi.createDeliverable, { params: { id }, body }),
	requestReview: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.requestReview> = {},
	) => call(webApi.requestReview, { params: { id }, body }),
	finalizeEdition: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.finalizeEdition>,
	) => call(webApi.finalizeEdition, { params: { id }, body }),
	reopenDelivery: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.reopenDelivery>,
	) => call(webApi.reopenDelivery, { params: { id }, body }),
	updateWorkspacePolicy: (
		id: DeliveryId,
		workspaceId: WorkspaceId,
		body: { syncMode: SyncMode },
	) =>
		call(webApi.updateWorkspacePolicy, { params: { id, workspaceId }, body }),
	syncWorkspace: (
		id: DeliveryId,
		workspaceId: WorkspaceId,
		body: { direction: SyncDirection },
	) => call(webApi.syncWorkspace, { params: { id, workspaceId }, body }),
	patchContext: (id: DeliveryId, body: BodyOf<typeof webApi.patchContext>) =>
		call(webApi.patchContext, { params: { id }, body }),
	decideCheck: (
		id: DeliveryId,
		checkId: CheckId,
		body: { agreed: boolean; authorizesRun?: boolean },
	) => call(webApi.decideCheck, { params: { id, checkId }, body }),
	cancelRun: (id: DeliveryId, runId: RunId) =>
		call(webApi.cancelRun, { params: { id, runId } }),
	retryRun: (id: DeliveryId, runId: RunId) =>
		call(webApi.retryRun, { params: { id, runId } }),
	reconnectMachine: (id: MachineId) =>
		call(webApi.reconnectMachine, { params: { id } }),
	createInvite: (id: DeliveryId, body: BodyOf<typeof webApi.createInvite>) =>
		call(webApi.createInvite, { params: { id }, body }),
	invite: (token: InviteToken) => call(webApi.invite, { params: { token } }),
	signUpWithInvite: (
		token: InviteToken,
		body: BodyOf<typeof webApi.signupWithInvite>,
	) => call(webApi.signupWithInvite, { params: { token }, body }),
	acceptInvite: (token: InviteToken) =>
		call(webApi.acceptInvite, { params: { token } }),
	orgInvite: (token: InviteToken) =>
		call(webApi.orgInvite, { params: { token } }),
	signUpWithOrgInvite: (
		token: InviteToken,
		body: BodyOf<typeof webApi.signupWithOrgInvite>,
	) => call(webApi.signupWithOrgInvite, { params: { token }, body }),
	acceptOrgInvite: (token: InviteToken) =>
		call(webApi.acceptOrgInvite, { params: { token } }),
	machines: () => call(webApi.machines),
	createMachine: (body: BodyOf<typeof webApi.createMachine>) =>
		call(webApi.createMachine, { body }),
	revokeMachine: (id: MachineId) =>
		call(webApi.revokeMachine, { params: { id } }),
	agentReadiness: (id: DeliveryId) =>
		call(webApi.agentReadiness, { params: { id } }),
};

export const confirmAccount = async (expected: UserId | null) => {
	const result = await api.session();
	if (!result.ok) return;
	const current =
		result.value.state === "signed-in" ? result.value.user.id : null;
	if (current !== expected) announceSessionChanged();
};

export const staleContextMessage =
	"约定刚被更新了，草稿已保留，请先对照最新内容。";

const apiErrorText = {
	invalid_request: "提交的内容无效，请检查后重试。",
	unauthenticated: "登录已失效，请重新登录。",
	forbidden: "你没有权限做这件事。",
	not_found: "找不到这个交付，或者你不是它的成员。",
	setup_done: "这个服务器已经有管理员了，请直接登录。",
	invalid_credentials: "邮箱或密码不对。",
	too_many_attempts: "等待核对的密码太多了，请稍等片刻再试。",
	email_taken: "这个邮箱已经有账号了，请登录。",
	handle_taken: "这个提及名已被本交付的成员占用。",
	invite_not_usable: "这个邀请已经不能用了。",
	program_not_ready: "这台机器上的程序还不能用。",
	mount_unavailable:
		"所选本机挂载目录当前不可用，请检查该机器的 --mount 配置。",
	forbidden_origin:
		"Pupa 不接受来自这个网址的请求。请用服务器配置的地址打开它。",
	stale_acceptance: staleAcceptanceMessage,
	stale_edition: staleEditionMessage,
	stale_context: staleContextMessage,
	internal: "Pupa 服务出错了，请稍后重试。",
	client_outdated: desktopUpdate?.hint ?? "Pupa 已经更新，请刷新页面。",
} satisfies Record<ApiErrorCode, string>;

export const errorText = (error: ClientError): string => {
	switch (error.kind) {
		case "api":
			return error.code === "program_not_ready" && error.message !== ""
				? error.message
				: apiErrorText[error.code];
		case "network":
			return "连不上 Pupa 服务。请确认它正在运行，然后重试。";
		case "unrecognized":
			return error.message;
		case "unexpected":
			return `Pupa 服务返回了无法识别的响应（HTTP ${error.status}）。`;
		default: {
			const _exhaustive: never = error;
			return _exhaustive;
		}
	}
};

export const isApiError = (error: ClientError, code: ApiErrorCode) =>
	error.kind === "api" && error.code === code;

export const faultFromClientError = (
	error: ClientError,
	context?: {
		uiMessageShown?: string;
		primarySlice?: "http" | "workspaces" | "images";
	},
): DiagnosticFault =>
	buildHttpFault(error, {
		uiMessageShown: context?.uiMessageShown ?? errorText(error),
		primarySlice: context?.primarySlice,
	});
