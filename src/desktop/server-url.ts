import {
	evaluateTailnetUrlPolicy,
	isLoopbackHostname,
	isTailnetHost,
} from "../runtime/loopback.ts";
import { t } from "./language.ts";

export const unencryptedWarning = [
	"明文 HTTP 会暴露密码、登录 Cookie 和机器令牌。",
	"Plain HTTP exposes your password, session cookie and machine token.",
] as const;

export const tailnetHttpWarning = [
	"仅限可信的私有 Tailnet。WireGuard 加密传输，但没有 TLS 和 Secure Cookie。",
	"Use only on a trusted private tailnet. WireGuard encrypts traffic, but HTTP lacks TLS and secure cookies.",
] as const;

export const defaultCloudOrigin = "https://app.pupa-ai.com";

export const cloudOrigin = (saved: string | undefined): string =>
	saved ?? defaultCloudOrigin;

export type ServerAddress =
	| { ok: true; origin: string; unencrypted: boolean }
	| { ok: false; message: string; messages: readonly [string, string] };

function invalid(...messages: [string, string]): ServerAddress {
	return { ok: false, message: t(...messages), messages };
}

function invalidProtocol() {
	return invalid(
		"地址要以 http:// 或 https:// 开头。",
		"Start the address with http:// or https://.",
	);
}

export type ParseServerUrlOptions = {
	allowTailnetHttp?: boolean;
	tailnetOnly?: boolean;
};

export const isTailnetServerOrigin = (origin: string): boolean => {
	try {
		const url = new URL(origin);
		return (
			(url.protocol === "http:" || url.protocol === "https:") &&
			isTailnetHost(url.hostname)
		);
	} catch {
		return false;
	}
};

export const isTailnetHttpOrigin = (origin: string): boolean => {
	try {
		const url = new URL(origin);
		return url.protocol === "http:" && isTailnetHost(url.hostname);
	} catch {
		return false;
	}
};

export const parseServerUrl = (
	input: string,
	options?: ParseServerUrlOptions,
): ServerAddress => {
	const trimmed = input.trim();
	if (trimmed === "") {
		return invalid("填写 Pupa 的地址。", "Enter the Pupa server address.");
	}
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return invalidProtocol();
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return invalidProtocol();
	}
	if (url.username !== "" || url.password !== "") {
		return invalid(
			"地址里不要写账号或密码。",
			"Remove the username and password from the address.",
		);
	}
	if (url.hostname === "") {
		return invalidProtocol();
	}
	const policy = evaluateTailnetUrlPolicy(url, {
		allowTailnetHttp: options?.allowTailnetHttp,
	});
	if (!policy.allowed) {
		if (policy.reason === "quad100_forbidden") {
			return invalid(
				"100.100.100.100 是 Tailscale 本机 DNS 地址，不能作为 Pupa 服务地址。",
				"100.100.100.100 is the local Tailscale DNS address. Enter the Pupa server address instead.",
			);
		}
		return invalid(
			"请使用 https://*.ts.net，或勾选允许通过 WireGuard 使用 HTTP。",
			"Use https://*.ts.net or enable HTTP over WireGuard.",
		);
	}
	if (options?.tailnetOnly === true && !isTailnetHost(url.hostname)) {
		return invalid(
			"请填写 Tailnet 地址（例如 https://pupa.your-tailnet.ts.net）。",
			"Enter a tailnet address such as https://pupa.your-tailnet.ts.net.",
		);
	}
	return {
		ok: true,
		origin: url.origin,
		unencrypted: url.protocol === "http:" && !isLoopbackHostname(url.hostname),
	};
};
