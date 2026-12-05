import type { ApiErrorCode } from "../../packages/contract/src/errors.ts";
import { isLoopbackHostname, loopbackHostnames } from "../runtime/loopback.ts";

export const reachableFromOtherComputers = (
	host: string,
	publicUrl: URL | undefined,
) => publicUrl !== undefined || !isLoopbackHostname(host);

const hostnameOf = (url: string) => {
	try {
		return new URL(url).hostname;
	} catch {
		return undefined;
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
	status: 400 | 403 | 405;
	code: Extract<ApiErrorCode, "forbidden_origin" | "invalid_request">;
	message: string;
};

export const isMachinePath = (path: string) =>
	path === "/api/machine" || path.startsWith("/api/machine/");

export const createGuard = (publicUrl: URL | undefined) => {
	const allowed = new Set(
		publicUrl === undefined
			? loopbackHostnames
			: [...loopbackHostnames, publicUrl.hostname],
	);
	const isAllowed = (url: string) => {
		const hostname = hostnameOf(url);
		return hostname !== undefined && allowed.has(hostname);
	};

	return (request: GuardInput): GuardRejection | null => {
		if (request.host === undefined || !isAllowed(`http://${request.host}`)) {
			return {
				status: 403,
				code: "forbidden_origin",
				message:
					"This server does not answer requests for this host name. Use the host it was started with, or a loopback host.",
			};
		}
		if (
			request.origin !== undefined &&
			!isMachinePath(request.path) &&
			!isAllowed(request.origin)
		) {
			return {
				status: 403,
				code: "forbidden_origin",
				message:
					"Requests from other origins are not allowed. Send the request from the Pupa page's origin.",
			};
		}
		const isApi = request.path === "/api" || request.path.startsWith("/api/");
		if (isApi && request.method === "HEAD") {
			return {
				status: 405,
				code: "invalid_request",
				message: "The API does not answer HEAD. Use GET.",
			};
		}
		const mediaType = request.contentType?.split(";")[0]?.trim().toLowerCase();
		const rawBinaryWrite =
			(request.method === "POST" &&
				(/^\/api\/deliveries\/[^/]+\/images$/.test(request.path) ||
					/^\/api\/deliveries\/[^/]+\/artifacts$/.test(request.path) ||
					/^\/api\/machine\/workspaces\/[^/]+\/artifacts$/.test(
						request.path,
					))) ||
			(request.method === "PUT" &&
				/^\/api\/machine\/workspaces\/[^/]+\/blobs\/[^/]+$/.test(request.path));
		if (
			isApi &&
			request.method !== "GET" &&
			!rawBinaryWrite &&
			mediaType !== "application/json"
		) {
			return {
				status: 400,
				code: "invalid_request",
				message: "Send API writes with content-type: application/json.",
			};
		}
		return null;
	};
};
