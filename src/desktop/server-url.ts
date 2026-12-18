import { isLoopbackHostname } from "../runtime/loopback.ts";

export const unencryptedWarning = [
	"明文 HTTP 会暴露密码、登录 Cookie 和机器令牌。",
	"Plain HTTP exposes your password, session cookie and machine token.",
] as const;

export interface ServerOrigin {
	ok: true;
	origin: string;
	unencrypted: boolean;
}

export type ServerAddress =
	| ServerOrigin
	| { ok: false; messages: readonly [string, string] };

function invalid(...messages: [string, string]): ServerAddress {
	return { ok: false, messages };
}

function invalidProtocol() {
	return invalid(
		"地址要以 http:// 或 https:// 开头。",
		"Start the address with http:// or https://.",
	);
}

export const parseServerUrl = (input: string): ServerAddress => {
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
	return {
		ok: true,
		origin: url.origin,
		unencrypted: url.protocol === "http:" && !isLoopbackHostname(url.hostname),
	};
};
