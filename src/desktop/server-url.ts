import {
	evaluateTailnetUrlPolicy,
	isLoopbackHostname,
	isTailnetHost,
} from "../runtime/loopback.ts";

export const unencryptedWarning =
	"这个地址是明文 HTTP。密码、登录 cookie 和机器令牌会以明文在网络上传输。";

export const tailnetHttpWarning =
	"此地址通过 WireGuard 加密传输，但没有 TLS 与 Secure Cookie。仅在受信任的私有 Tailnet 中显式启用。";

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
			message:
				"Tailnet 默认仅允许 https://*.ts.net。若确需通过 WireGuard 使用 http://，请勾选允许选项。",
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
