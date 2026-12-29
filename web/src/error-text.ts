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
		"约定已更新，草稿已保留，请先对照。",
		"Context changed. Your draft is safe, compare first.",
	);
}

const apiErrorText = {
	invalid_request: () => t("内容无效，请检查。", "Check your entry."),
	unauthenticated: () =>
		t("登录失效，请重新登录。", "Session expired. Sign in again."),
	forbidden: () => t("你没有此权限。", "You don’t have permission."),
	not_found: () =>
		t(
			"交付不存在，或你不是成员。",
			"Delivery not found, or you’re not a member.",
		),
	invalid_credentials: () =>
		t("邮箱或密码不对。", "Incorrect email or password."),
	too_many_attempts: () =>
		t("尝试过多，请稍后再试。", "Too many attempts. Try again shortly."),
	email_taken: () =>
		t("邮箱已注册，请登录。", "Email already registered. Sign in."),
	handle_taken: () => t("提及名已被占用。", "That handle is taken."),
	invite_not_usable: () => t("邀请已失效。", "This invite is no longer valid."),
	program_not_ready: () =>
		t("程序未就绪，请检查该机器。", "Program not ready. Check that machine."),
	mount_unavailable: () =>
		t(
			"目录不可用，请检查该机器的 --mount。",
			"Folder unavailable. Check --mount on that machine.",
		),
	forbidden_origin: () =>
		t("请改用服务器配置的网址。", "Use the server’s configured URL."),
	stale_acceptance: () =>
		t(staleAcceptanceMessage, "Final version changed. Review it again."),
	stale_edition: () =>
		t(
			staleEditionMessage,
			"Deliverables or edition changed. Review them again.",
		),
	stale_context: staleContextMessage,
	internal: () => t("服务出错，请稍后重试。", "Server error. Try again later."),
	client_outdated: () =>
		desktopUpdate?.hint ??
		t("Pupa 已更新，请刷新。", "Pupa updated. Refresh the page."),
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
					"请求超时，请先核对是否生效。",
					"Timed out. Check whether it took effect first.",
				);
			}
			return t(
				"连不上 Pupa，请检查服务。",
				"Can’t reach Pupa. Check the server.",
			);
		case "unrecognized":
			return t("操作失败，请重试。", "Request failed. Try again.");
		case "unexpected":
			return t(
				`Pupa 响应异常（HTTP ${error.status}）。`,
				`Unexpected response (HTTP ${error.status}).`,
			);
		default: {
			const _exhaustive: never = error;
			return _exhaustive;
		}
	}
}
