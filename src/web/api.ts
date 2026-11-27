import { z } from "zod";
import { ApiError, type ApiErrorCode } from "../contract/errors.ts";
import type { DeliveryId, MachineId, RunId, UserId } from "../contract/ids.ts";
import {
	AcceptedInvite,
	type AddAgentRequest,
	AddAgentResponse,
	AgentReadinessList,
	type ChangePasswordRequest,
	type CreateDeliveryRequest,
	CreatedInvite,
	CreatedMachine,
	type CreateInviteRequest,
	type CreateMachineRequest,
	Delivery,
	DeliveryList,
	DesktopReconnect,
	type InviteToken,
	InviteView,
	type LoginRequest,
	MachineList,
	PasswordReset,
	type PatchContextRequest,
	type PostMessageRequest,
	PostMessageResponse,
	paths,
	RevokedMachines,
	Session,
	type SetupRequest,
	SignedIn,
	SignedUpWithInvite,
	type SignupWithInviteRequest,
	UserList,
} from "../contract/web-api.ts";

export type ClientError =
	| { kind: "api"; code: ApiErrorCode; message: string }
	| { kind: "network" }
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

type Write = { method: "POST" | "DELETE"; body?: unknown };

const post = (body: unknown): Write => ({ method: "POST", body });

const request = async <T>(
	path: string,
	schema: z.ZodType<T>,
	write?: Write,
): Promise<Result<T>> => {
	let response: Response;
	try {
		response = await fetch(
			path,
			write === undefined
				? undefined
				: {
						method: write.method,
						headers: { "content-type": "application/json" },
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
		return {
			ok: false,
			error: { kind: "unexpected", status: response.status },
		};
	}
	if (failure.data.error.code === "unauthenticated") announceSessionChanged();
	return { ok: false, error: { kind: "api", ...failure.data.error } };
};

export const api = {
	session: () => request(paths.session, Session),
	setup: (body: z.input<typeof SetupRequest>) =>
		request(paths.setup, SignedIn, post(body)),
	login: (body: z.input<typeof LoginRequest>) =>
		request(paths.login, SignedIn, post(body)),
	logout: () => request(paths.logout, z.null(), post({})),
	changePassword: (body: z.input<typeof ChangePasswordRequest>) =>
		request(paths.password, z.null(), post(body)),
	users: () => request(paths.users, UserList),
	resetPassword: (id: UserId) =>
		request(paths.passwordReset(id), PasswordReset, post({})),
	revokeMachinesOf: (id: UserId) =>
		request(paths.revokeMachinesOf(id), RevokedMachines, post({})),
	listDeliveries: () => request(paths.deliveries, DeliveryList),
	createDelivery: (body: z.input<typeof CreateDeliveryRequest>) =>
		request(paths.deliveries, Delivery, post(body)),
	addAgent: (id: DeliveryId, body: z.input<typeof AddAgentRequest>) =>
		request(paths.agents(id), AddAgentResponse, post(body)),
	postMessage: (id: DeliveryId, body: z.input<typeof PostMessageRequest>) =>
		request(paths.messages(id), PostMessageResponse, post(body)),
	patchContext: (id: DeliveryId, body: z.input<typeof PatchContextRequest>) =>
		request(paths.context(id), z.null(), post(body)),
	cancelRun: (id: DeliveryId, runId: RunId) =>
		request(paths.cancelRun(id, runId), z.null(), post({})),
	createInvite: (id: DeliveryId, body: z.input<typeof CreateInviteRequest>) =>
		request(paths.invites(id), CreatedInvite, post(body)),
	invite: (token: InviteToken) => request(paths.invite(token), InviteView),
	signUpWithInvite: (
		token: InviteToken,
		body: z.input<typeof SignupWithInviteRequest>,
	) => request(paths.signupWithInvite(token), SignedUpWithInvite, post(body)),
	acceptInvite: (token: InviteToken) =>
		request(paths.acceptInvite(token), AcceptedInvite, post({})),
	machines: () => request(paths.machines, MachineList),
	desktopReconnect: () => request(paths.desktopReconnect, DesktopReconnect),
	reconnectDesktop: () => request(paths.desktopReconnect, z.null(), post({})),
	createMachine: (body: z.input<typeof CreateMachineRequest>) =>
		request(paths.machines, CreatedMachine, post(body)),
	revokeMachine: (id: MachineId) =>
		request(paths.machine(id), z.null(), { method: "DELETE" }),
	agentReadiness: (id: DeliveryId) =>
		request(paths.agentReadiness(id), AgentReadinessList),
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
	workspace_not_a_directory:
		"找不到这个目录。请填写一个已存在目录的绝对路径，或留空。",
	forbidden_origin:
		"Pupa 不接受来自这个网址的请求。请用服务器配置的地址打开它。",
	stale_context:
		"约定刚被更新了。请先取消，再按最新内容修改，以免盖掉别人的改动。",
	internal: "Pupa 服务出错了，请稍后重试。",
} satisfies Record<ApiErrorCode, string>;

export const errorText = (error: ClientError): string => {
	switch (error.kind) {
		case "api":
			return error.code === "program_not_ready" && error.message !== ""
				? error.message
				: apiErrorText[error.code];
		case "network":
			return "连不上 Pupa 服务。请确认它正在运行，然后重试。";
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
