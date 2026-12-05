import { ApiError, type ApiErrorCode } from "@pupa/contract/errors.ts";
import type {
	ArtifactId,
	DeliveryId,
	ImageId,
	MachineId,
	OrgId,
	RunId,
	UserId,
	WorkspaceId,
} from "@pupa/contract/ids.ts";
import {
	ImageMediaType,
	imageLimits,
	imageNameHeader,
	imageSentences,
} from "@pupa/contract/images.ts";
import {
	type AnyRoute,
	type BodyOf,
	fillPattern,
	type ParamsOf,
	type ReplyOf,
} from "@pupa/contract/route.ts";
import { contractHeader, contractVersion } from "@pupa/contract/version.ts";
import { type InviteToken, webApi } from "@pupa/contract/web-api.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
	type SyncDirection,
	type SyncMode,
} from "@pupa/contract/workspaces.ts";
import { z } from "zod";

const UnknownApiError = z.object({
	error: z.object({ code: z.string(), message: z.string().min(1) }),
});

export type ClientError =
	| { kind: "api"; code: ApiErrorCode; message: string }
	| { kind: "network" }
	// A newer server answered with an error code this page does not know.
	| { kind: "unrecognized"; message: string }
	| { kind: "unexpected"; status: number };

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

const outdatedListeners = new Set<() => void>();
let outdated = false;

// The server answers client_outdated once it no longer serves this page's
// contract version. The page then asks to be refreshed.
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

const request = async <T>(
	path: string,
	schema: z.ZodType<T>,
	write?: { method: "POST" | "PUT" | "DELETE"; body?: unknown },
): Promise<Result<T>> => {
	let response: Response;
	try {
		response = await fetch(
			path,
			write === undefined
				? { headers: versioned }
				: {
						method: write.method,
						headers: { ...versioned, "content-type": "application/json" },
						body:
							write.body === undefined ? undefined : JSON.stringify(write.body),
					},
		);
	} catch {
		return { ok: false, error: { kind: "network" } };
	}
	const payload = await readBody(response).catch(() => undefined);
	if (response.ok) {
		const parsed = schema.safeParse(payload);
		return parsed.success
			? { ok: true, value: parsed.data }
			: { ok: false, error: { kind: "unexpected", status: response.status } };
	}
	const failure = ApiError.safeParse(payload);
	if (!failure.success) {
		const other = UnknownApiError.safeParse(payload);
		return {
			ok: false,
			error: other.success
				? { kind: "unrecognized", message: other.data.error.message }
				: { kind: "unexpected", status: response.status },
		};
	}
	if (failure.data.error.code === "unauthenticated") announceSessionChanged();
	if (failure.data.error.code === "client_outdated") announceOutdated();
	return { ok: false, error: { kind: "api", ...failure.data.error } };
};

type Input<R extends AnyRoute> = {
	params?: ParamsOf<R>;
	body?: BodyOf<R>;
};

// Calls one route from the contract's table and reads the reply with the
// table's schema. A POST without a body schema still sends {} as JSON,
// because the server takes API writes only as application/json.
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
	signal?: AbortSignal,
): Promise<Result<ReplyOf<typeof webApi.uploadImage>>> => {
	let response: Response;
	try {
		response = await fetch(fillPattern(webApi.uploadImage.pattern, { id }), {
			method: "POST",
			headers: {
				...versioned,
				"content-type": file.type,
				[imageNameHeader]: encodeURIComponent(file.name),
			},
			body: file,
			signal,
		});
	} catch {
		return { ok: false, error: { kind: "network" } };
	}
	const payload = await readBody(response).catch(() => undefined);
	if (response.ok) {
		const parsed = webApi.uploadImage.reply.safeParse(payload);
		return parsed.success
			? { ok: true, value: parsed.data }
			: { ok: false, error: { kind: "unexpected", status: response.status } };
	}
	const failure = ApiError.safeParse(payload);
	if (!failure.success) {
		const other = UnknownApiError.safeParse(payload);
		return {
			ok: false,
			error: other.success
				? { kind: "unrecognized", message: other.data.error.message }
				: { kind: "unexpected", status: response.status },
		};
	}
	if (failure.data.error.code === "unauthenticated") announceSessionChanged();
	if (failure.data.error.code === "client_outdated") announceOutdated();
	return { ok: false, error: { kind: "api", ...failure.data.error } };
};

const uploadImage = async (
	id: DeliveryId,
	file: File,
	signal?: AbortSignal,
): Promise<Result<ReplyOf<typeof webApi.uploadImage>>> => {
	const name = file.name.trim() === "" ? "image" : file.name.slice(0, 200);
	const mediaType = ImageMediaType.safeParse(
		file.type.split(";")[0]?.trim().toLowerCase(),
	);
	if (!mediaType.success) {
		return {
			ok: false,
			error: {
				kind: "api",
				code: "invalid_request",
				message: imageSentences.type(name),
			},
		};
	}
	if (file.size > imageLimits.maxBytes) {
		return {
			ok: false,
			error: {
				kind: "api",
				code: "invalid_request",
				message: imageSentences.size(name),
			},
		};
	}
	if (file.size <= 0) {
		return {
			ok: false,
			error: {
				kind: "api",
				code: "invalid_request",
				message: imageSentences.type(name),
			},
		};
	}

	let createResponse: Response;
	try {
		createResponse = await fetch(
			fillPattern(webApi.createImageUpload.pattern, { id }),
			{
				method: "POST",
				headers: { ...versioned, "content-type": "application/json" },
				body: JSON.stringify({
					name,
					mediaType: mediaType.data,
					bytes: file.size,
				}),
				signal,
			},
		);
	} catch {
		return { ok: false, error: { kind: "network" } };
	}

	if (createResponse.status === 404) {
		const errBody = await readBody(createResponse).catch(() => undefined);
		const apiErr = ApiError.safeParse(errBody);
		if (
			apiErr.success &&
			apiErr.data.error.code === "not_found" &&
			apiErr.data.error.message.includes(webApi.createImageUpload.method)
		) {
			return legacyUploadImage(id, file, signal);
		}
		return {
			ok: false,
			error: apiErr.success
				? { kind: "api", ...apiErr.data.error }
				: { kind: "unexpected", status: 404 },
		};
	}

	const createdPayload = await readBody(createResponse).catch(() => undefined);
	if (!createResponse.ok) {
		const failure = ApiError.safeParse(createdPayload);
		if (!failure.success) {
			const other = UnknownApiError.safeParse(createdPayload);
			return {
				ok: false,
				error: other.success
					? { kind: "unrecognized", message: other.data.error.message }
					: { kind: "unexpected", status: createResponse.status },
			};
		}
		if (failure.data.error.code === "unauthenticated") announceSessionChanged();
		if (failure.data.error.code === "client_outdated") announceOutdated();
		return { ok: false, error: { kind: "api", ...failure.data.error } };
	}

	const created = webApi.createImageUpload.reply.safeParse(createdPayload);
	if (!created.success) {
		return {
			ok: false,
			error: { kind: "unexpected", status: createResponse.status },
		};
	}

	let transferResponse: Response;
	try {
		transferResponse = await fetch(created.data.upload.url, {
			method: created.data.upload.method,
			headers: created.data.upload.headers,
			body: file,
			signal,
		});
		await transferResponse.body?.cancel();
	} catch {
		if (!signal?.aborted && /^https?:\/\//i.test(created.data.upload.url)) {
			void call(webApi.deleteImage, {
				params: { id, imageId: created.data.image.id },
			});
			return legacyUploadImage(id, file, signal);
		}
		return { ok: false, error: { kind: "network" } };
	}
	if (!transferResponse.ok) {
		return {
			ok: false,
			error: { kind: "unexpected", status: transferResponse.status },
		};
	}

	let completeResponse: Response;
	try {
		completeResponse = await fetch(
			fillPattern(webApi.completeImageUpload.pattern, {
				id,
				imageId: created.data.image.id,
			}),
			{
				method: "POST",
				headers: { ...versioned, "content-type": "application/json" },
				body: "{}",
				signal,
			},
		);
	} catch {
		return { ok: false, error: { kind: "network" } };
	}
	const completePayload = await readBody(completeResponse).catch(
		() => undefined,
	);
	if (completeResponse.ok) {
		const parsed = webApi.completeImageUpload.reply.safeParse(completePayload);
		return parsed.success
			? { ok: true, value: parsed.data }
			: {
					ok: false,
					error: { kind: "unexpected", status: completeResponse.status },
				};
	}
	const failure = ApiError.safeParse(completePayload);
	if (!failure.success) {
		const other = UnknownApiError.safeParse(completePayload);
		return {
			ok: false,
			error: other.success
				? { kind: "unrecognized", message: other.data.error.message }
				: { kind: "unexpected", status: completeResponse.status },
		};
	}
	if (failure.data.error.code === "unauthenticated") announceSessionChanged();
	if (failure.data.error.code === "client_outdated") announceOutdated();
	return { ok: false, error: { kind: "api", ...failure.data.error } };
};

const uploadArtifact = async (
	id: DeliveryId,
	file: File,
	summary?: string,
	signal?: AbortSignal,
): Promise<Result<ReplyOf<typeof webApi.uploadArtifact>>> => {
	const headers: Record<string, string> = {
		...versioned,
		"content-type": file.type || "application/octet-stream",
		[artifactNameHeader]: encodeURIComponent(file.name),
	};
	const trimmedSummary = summary?.trim();
	if (trimmedSummary !== undefined && trimmedSummary !== "") {
		headers[artifactSummaryHeader] = encodeURIComponent(trimmedSummary);
	}
	let response: Response;
	try {
		response = await fetch(fillPattern(webApi.uploadArtifact.pattern, { id }), {
			method: "POST",
			headers,
			body: file,
			signal,
		});
	} catch {
		return { ok: false, error: { kind: "network" } };
	}
	const payload = await readBody(response).catch(() => undefined);
	if (response.ok) {
		const parsed = webApi.uploadArtifact.reply.safeParse(payload);
		return parsed.success
			? { ok: true, value: parsed.data }
			: { ok: false, error: { kind: "unexpected", status: response.status } };
	}
	const failure = ApiError.safeParse(payload);
	if (!failure.success) {
		const other = UnknownApiError.safeParse(payload);
		return {
			ok: false,
			error: other.success
				? { kind: "unrecognized", message: other.data.error.message }
				: { kind: "unexpected", status: response.status },
		};
	}
	if (failure.data.error.code === "unauthenticated") announceSessionChanged();
	if (failure.data.error.code === "client_outdated") announceOutdated();
	return { ok: false, error: { kind: "api", ...failure.data.error } };
};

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
	postMessage: (id: DeliveryId, body: BodyOf<typeof webApi.postMessage>) =>
		call(webApi.postMessage, { params: { id }, body }),
	uploadImage: (id: DeliveryId, file: File, signal?: AbortSignal) =>
		uploadImage(id, file, signal),
	deleteImage: (id: DeliveryId, imageId: ImageId) =>
		call(webApi.deleteImage, { params: { id, imageId } }),
	uploadArtifact: (
		id: DeliveryId,
		file: File,
		summary?: string,
		signal?: AbortSignal,
	) => uploadArtifact(id, file, summary, signal),
	artifactUrl: (id: DeliveryId, artifactId: ArtifactId) =>
		fillPattern(webApi.downloadArtifact.pattern, { id, artifactId }),
	acceptArtifact: (
		id: DeliveryId,
		artifactId: ArtifactId,
		body?: { note?: string },
	) =>
		call(webApi.acceptArtifact, {
			params: { id, artifactId },
			body: body ?? {},
		}),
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
	desktopReconnect: () => call(webApi.desktopReconnect),
	reconnectDesktop: () => call(webApi.reconnectDesktop),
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
	stale_context:
		"约定刚被更新了。请先取消，再按最新内容修改，以免盖掉别人的改动。",
	internal: "Pupa 服务出错了，请稍后重试。",
	client_outdated: "Pupa 已经更新，请刷新页面。",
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
