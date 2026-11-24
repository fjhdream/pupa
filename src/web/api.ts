import { z } from "zod";
import {
	type AddAgentRequest,
	AddAgentResponse,
	ApiError,
	type ApiErrorCode,
	type CreateDeliveryRequest,
	Delivery,
	DeliveryList,
	type PostMessageRequest,
	PostMessageResponse,
	paths,
} from "../shared/api.ts";
import type { DeliveryId, RunId } from "../shared/ids.ts";

export type ClientError =
	| { kind: "api"; code: ApiErrorCode; message: string }
	| { kind: "network" }
	| { kind: "unexpected"; status: number };

export type Result<T> =
	| { ok: true; value: T }
	| { ok: false; error: ClientError };

const readBody = async (response: Response): Promise<unknown> => {
	const text = await response.text();
	if (text === "") return null;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const request = async <T>(
	path: string,
	body: unknown,
	schema: z.ZodType<T>,
): Promise<Result<T>> => {
	let response: Response;
	try {
		response = await fetch(
			path,
			body === undefined
				? undefined
				: {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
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
	return {
		ok: false,
		error: failure.success
			? { kind: "api", ...failure.data.error }
			: { kind: "unexpected", status: response.status },
	};
};

export const api = {
	listDeliveries: () => request(paths.deliveries, undefined, DeliveryList),
	createDelivery: (body: z.input<typeof CreateDeliveryRequest>) =>
		request(paths.deliveries, body, Delivery),
	addAgent: (id: DeliveryId, body: z.input<typeof AddAgentRequest>) =>
		request(paths.members(id), body, AddAgentResponse),
	postMessage: (id: DeliveryId, body: z.input<typeof PostMessageRequest>) =>
		request(paths.messages(id), body, PostMessageResponse),
	cancelRun: (id: DeliveryId, runId: RunId) =>
		request(paths.cancelRun(id, runId), {}, z.null()),
};

const apiErrorText = {
	invalid_request: "提交的内容无效，请检查后重试。",
	not_found: "找不到这个交付。",
	handle_taken: "这个提及名已被本交付的成员占用。",
	author_not_human_member: "只有本交付的人类成员可以发消息。",
	workspace_not_a_directory:
		"找不到这个目录。请填写一个已存在目录的绝对路径，或留空。",
	forbidden_origin: "Pupa 只接受来自本机的请求。",
	internal: "Pupa 服务出错了，请稍后重试。",
} satisfies Record<ApiErrorCode, string>;

export const errorText = (error: ClientError): string => {
	switch (error.kind) {
		case "api":
			return apiErrorText[error.code];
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
