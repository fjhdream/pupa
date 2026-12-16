import {
	evaluateTailnetUrlPolicy,
	isLoopbackHostname,
	isTailnetHost,
} from "../runtime/loopback.ts";

export const unencryptedWarning =
	"明文 HTTP 会暴露密码、登录 Cookie 和机器令牌。";

export const tailnetHttpWarning =
	"仅限可信的私有 Tailnet。WireGuard 加密传输，但没有 TLS 和 Secure Cookie。";

export const defaultCloudOrigin = "https://pupa.neosober.tech";

export const cloudOrigin = (saved: string | undefined): string =>
	saved ?? defaultCloudOrigin;

export type ServerAddress =
	| { ok: true; origin: string; unencrypted: boolean }
	| { ok: false; message: string };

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
	if (trimmed === "") return { ok: false, message: "填写 Pupa 的地址。" };
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return { ok: false, message: "地址要以 http:// 或 https:// 开头。" };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { ok: false, message: "地址要以 http:// 或 https:// 开头。" };
	}
	if (url.username !== "" || url.password !== "") {
		return { ok: false, message: "地址里不要写账号或密码。" };
	}
	if (url.hostname === "") {
		return { ok: false, message: "地址要以 http:// 或 https:// 开头。" };
	}
	const policy = evaluateTailnetUrlPolicy(url, {
		allowTailnetHttp: options?.allowTailnetHttp,
	});
	if (!policy.allowed) {
		if (policy.reason === "quad100_forbidden") {
			return {
				ok: false,
				message:
					"100.100.100.100 是 Tailscale 本机 DNS 地址，不能作为 Pupa 服务地址。",
			};
		}
		return {
			ok: false,
			message: "请使用 https://*.ts.net，或勾选允许通过 WireGuard 使用 HTTP。",
		};
	}
	if (options?.tailnetOnly === true && !isTailnetHost(url.hostname)) {
		return {
			ok: false,
			message: "请填写 Tailnet 地址（例如 https://pupa.your-tailnet.ts.net）。",
		};
	}
	return {
		ok: true,
		origin: url.origin,
		unencrypted: url.protocol === "http:" && !isLoopbackHostname(url.hostname),
	};
};
