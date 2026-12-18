import { desktopUpdate } from "../../desktop-update.ts";
import { t } from "../../i18n.ts";
import type { Connection } from "./connection.ts";

export function reconnectReason() {
	return t("连接已断开，", "Disconnected · ");
}

export function reconnectAction() {
	return t("正在重新连接…", "Reconnecting…");
}

export const roomBanner = (
	connection: Connection,
	stale: boolean,
	offline: boolean,
): string | null => {
	if (offline) {
		return t("网络已断开，发送会失败。", "Offline. Messages won’t send.");
	}
	switch (connection) {
		case "connecting":
		case "live":
			return stale
				? (desktopUpdate?.hint ??
						t(
							"Pupa 已更新，刷新页面后才能看到全部内容。",
							"Pupa updated. Refresh to see all changes.",
						))
				: null;
		case "reconnecting":
			return reconnectReason() + reconnectAction();
		case "broken":
			return t(
				"收到了无法识别的更新，实时同步已停止。请刷新页面。",
				"An unknown update stopped live sync. Refresh the page.",
			);
		default: {
			const _exhaustive: never = connection;
			return _exhaustive;
		}
	}
};
