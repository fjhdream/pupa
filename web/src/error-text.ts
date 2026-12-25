import {
	type ApiErrorCode,
	staleAcceptanceMessage,
	staleEditionMessage,
} from "@pupa/contract/errors.ts";
import { desktopUpdate } from "./desktop-update.ts";
import type { ClientError } from "./diagnostics/http.ts";
import { t } from "./i18n.ts";

export function staleContextMessage() {
	return t(
		"约定刚被更新了，草稿已保留，请先对照最新内容。",
		"The shared context has changed. Your draft is safe. Compare it with the latest text before saving.",
	);
}

const apiErrorText = {
	invalid_request: () =>
		t(
			"提交的内容无效，请检查后重试。",
			"Check what you entered and try again.",
		),
	unauthenticated: () =>
		t("登录已失效，请重新登录。", "Your session expired. Sign in again."),
	forbidden: () =>
		t("你没有权限做这件事。", "You don’t have permission to do that."),
	not_found: () =>
		t(
			"找不到这个交付，或者你不是它的成员。",
			"This delivery doesn’t exist or you’re not a member.",
		),
	invalid_credentials: () =>
		t("邮箱或密码不对。", "Incorrect email or password."),
	too_many_attempts: () =>
		t(
			"等待核对的密码太多了，请稍等片刻再试。",
			"Too many sign-in attempts. Wait a moment and try again.",
		),
	email_taken: () =>
		t(
			"这个邮箱已经有账号了，请登录。",
			"An account with this email already exists. Sign in to continue.",
		),
	handle_taken: () =>
		t(
			"这个提及名已被本交付的成员占用。",
			"Someone in this delivery already uses that handle.",
		),
	invite_not_usable: () =>
		t("这个邀请已经不能用了。", "This invitation is no longer valid."),
	program_not_ready: () =>
		t(
			"这台机器上的程序还不能用。",
			"The program isn’t ready on this machine. Check its setup and try again.",
		),
	mount_unavailable: () =>
		t(
			"所选本机挂载目录当前不可用，请检查该机器的 --mount 配置。",
			"The selected directory is unavailable. Check the --mount setting on that machine.",
		),
	forbidden_origin: () =>
		t(
			"Pupa 不接受来自这个网址的请求。请用服务器配置的地址打开它。",
			"Pupa doesn’t accept requests from this address. Open the URL configured on the server.",
		),
	stale_acceptance: () =>
		t(
			staleAcceptanceMessage,
			"The final file version has changed. Check the current version and confirm again.",
		),
	stale_edition: () =>
		t(
			staleEditionMessage,
			"The deliverables or signed edition have changed. Review the latest edition and confirm again.",
		),
	stale_context: staleContextMessage,
	internal: () =>
		t(
			"Pupa 服务出错了，请稍后重试。",
			"Something went wrong on the Pupa server. Try again later.",
		),
	client_outdated: () =>
		desktopUpdate?.hint ??
		t(
			"Pupa 已经更新，请刷新页面。",
			"Pupa has been updated. Refresh the page.",
		),
} satisfies Record<ApiErrorCode, () => string>;

export function errorText(error: ClientError): string {
	switch (error.kind) {
		case "api":
			return error.code === "program_not_ready" && error.message !== ""
				? t(error.message, apiErrorText.program_not_ready())
				: apiErrorText[error.code]();
		case "network":
			if (
				error.method === "POST" &&
				error.cause instanceof DOMException &&
				error.cause.name === "TimeoutError"
			) {
				return t(
					"请求超时，结果尚未确认。请先核对是否已生效，再决定是否重试。",
					"The request timed out. Check whether it took effect before retrying.",
				);
			}
			return t(
				"连不上 Pupa 服务。请确认它正在运行，然后重试。",
				"Can’t reach Pupa. Check that the server is running and try again.",
			);
		case "unrecognized":
			return t(
				"服务器无法完成操作，请重试。",
				"The server couldn’t complete the request. Try again.",
			);
		case "unexpected":
			return t(
				`Pupa 服务返回了无法识别的响应（HTTP ${error.status}）。`,
				`Pupa returned an unexpected response (HTTP ${error.status}).`,
			);
		default: {
			const _exhaustive: never = error;
			return _exhaustive;
		}
	}
}
