import { isLoopbackHostname } from "../runtime/loopback.ts";

export const unencryptedWarning =
	"这个地址是明文 HTTP。密码、登录 cookie 和机器令牌会以明文在网络上传输。";

export const defaultCloudOrigin = "https://pupa.neosober.tech";

export const cloudOrigin = (saved: string | undefined): string =>
	saved ?? defaultCloudOrigin;

export type ServerAddress =
	| { ok: true; origin: string; unencrypted: boolean }
	| { ok: false; message: string };

export const parseServerUrl = (input: string): ServerAddress => {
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
	return {
		ok: true,
		origin: url.origin,
		unencrypted: url.protocol === "http:" && !isLoopbackHostname(url.hostname),
	};
};
