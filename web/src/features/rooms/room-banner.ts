import { desktopUpdate } from "../../desktop-update.ts";
import { t } from "../../i18n.ts";
import type { Connection } from "./connection.ts";

export function reconnectReason() {
	return t("已断开，", "Disconnected · ");
}

export function reconnectAction() {
	return t("重连中…", "Reconnecting…");
}

export const roomBanner = (
	connection: Connection,
	stale: boolean,
	offline: boolean,
): string | null => {
	if (offline) {
		return t("已离线，无法发送。", "Offline. Messages won’t send.");
	}
	switch (connection) {
		case "connecting":
		case "live":
			return stale
				? (desktopUpdate?.hint ??
						t("Pupa 已更新，请刷新。", "Pupa updated. Refresh the page."))
				: null;
		case "reconnecting":
			return reconnectReason() + reconnectAction();
		case "broken":
			return t(
				"实时同步已停止，请刷新。",
				"Live sync stopped. Refresh the page.",
			);
		default: {
			const _exhaustive: never = connection;
			return _exhaustive;
		}
	}
};
