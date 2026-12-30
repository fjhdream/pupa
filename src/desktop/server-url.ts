import { isLoopbackHostname } from "../runtime/loopback.ts";

export const unencryptedWarning = [
	"明文 HTTP 会泄露密码、Cookie 和令牌。",
	"Plain HTTP exposes passwords, cookies and tokens.",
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
		"地址须以 http(s):// 开头。",
		"Address must start with http(s)://.",
	);
}

export const parseServerUrl = (input: string): ServerAddress => {
	const trimmed = input.trim();
	if (trimmed === "") {
		return invalid("请填写服务地址。", "Enter the server address.");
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
			"地址不能含账号或密码。",
			"Remove credentials from the address.",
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
