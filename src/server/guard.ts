import type { ApiErrorCode } from "../shared/api.ts";

const localHostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);

const isLocalUrl = (url: string) => {
	try {
		return localHostnames.has(new URL(url).hostname);
	} catch {
		return false;
	}
};

export type GuardInput = {
	method: string;
	path: string;
	host: string | undefined;
	origin: string | undefined;
	contentType: string | undefined;
};

export type GuardRejection = {
	status: 400 | 403;
	code: Extract<ApiErrorCode, "forbidden_origin" | "invalid_request">;
	message: string;
};

export const guardRequest = (request: GuardInput): GuardRejection | null => {
	if (request.host === undefined || !isLocalUrl(`http://${request.host}`)) {
		return {
			status: 403,
			code: "forbidden_origin",
			message: "This server answers only requests addressed to localhost.",
		};
	}
	if (request.origin !== undefined && !isLocalUrl(request.origin)) {
		return {
			status: 403,
			code: "forbidden_origin",
			message: "Requests from other origins are not allowed.",
		};
	}
	const isApi = request.path === "/api" || request.path.startsWith("/api/");
	const mediaType = request.contentType?.split(";")[0]?.trim().toLowerCase();
	if (isApi && request.method !== "GET" && mediaType !== "application/json") {
		return {
			status: 400,
			code: "invalid_request",
			message: "Send API writes with content-type: application/json.",
		};
	}
	return null;
};
