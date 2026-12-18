import type { ApiErrorCode } from "../../packages/contract/src/errors.ts";
import { isLoopbackHostname, normalizeHostname } from "../runtime/loopback.ts";

const PORT_RE = /^\d{1,5}$/;
const UNSAFE_HOST_RE = /[\s/?#@\\]/;

const isValidPort = (portText: string): boolean => {
	if (!PORT_RE.test(portText)) return false;
	const port = Number(portText);
	return Number.isInteger(port) && port >= 1 && port <= 65535;
};

const canonicalizeHost = (raw: string): string | undefined => {
	const norm = normalizeHostname(raw);
	if (norm === "") return undefined;
	if (norm.includes(":")) {
		try {
			const parsed = new URL(`http://[${norm}]`);
			const canonical = normalizeHostname(parsed.hostname);
			return canonical === "" ? undefined : canonical;
		} catch {
			return undefined;
		}
	}
	return norm;
};

const hostHeaderHostname = (rawHost: string): string | undefined => {
	const trimmed = rawHost.trim();
	if (trimmed === "" || UNSAFE_HOST_RE.test(trimmed)) return undefined;

	if (trimmed.startsWith("[")) {
		const close = trimmed.indexOf("]");
		if (close === -1) return undefined;
		const inside = trimmed.slice(1, close);
		if (!inside.includes(":")) return undefined;
		const rest = trimmed.slice(close + 1);
		if (rest !== "") {
			if (!rest.startsWith(":") || !isValidPort(rest.slice(1))) {
				return undefined;
			}
		}
		return canonicalizeHost(inside);
	}

	const firstColon = trimmed.indexOf(":");
	if (firstColon !== -1) {
		const lastColon = trimmed.lastIndexOf(":");
		if (firstColon !== lastColon) {
			return canonicalizeHost(trimmed);
		}
		const hostPart = trimmed.slice(0, firstColon);
		const portPart = trimmed.slice(firstColon + 1);
		if (hostPart === "" || !isValidPort(portPart)) return undefined;
		return canonicalizeHost(hostPart);
	}

	return canonicalizeHost(trimmed);
};

const originHostname = (rawOrigin: string): string | undefined => {
	let parsed: URL;
	try {
		parsed = new URL(rawOrigin);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return undefined;
	}
	if (parsed.username !== "" || parsed.password !== "") {
		return undefined;
	}
	return canonicalizeHost(parsed.hostname);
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
	const publicHost = publicUrl && canonicalizeHost(publicUrl.hostname);
	const isAllowedHostname = (hostname: string | undefined): boolean =>
		hostname !== undefined &&
		(isLoopbackHostname(hostname) || hostname === publicHost);

	return (request: GuardInput): GuardRejection | null => {
		if (
			request.host === undefined ||
			!isAllowedHostname(hostHeaderHostname(request.host))
		) {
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
			!isAllowedHostname(originHostname(request.origin))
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
