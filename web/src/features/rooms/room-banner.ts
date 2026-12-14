import { desktopUpdateHint } from "../../desktop-update.ts";
import type { Connection } from "./connection.ts";

export const reconnectingBanner = "连接已断开，正在重新连接…";

const brokenBanner = "收到了无法识别的更新，实时同步已停止。请刷新页面。";
const staleBanner = "Pupa 已更新，刷新页面后才能看到全部内容。";
const offlineBanner = "网络已断开，发送会失败。";

export const roomBanner = (
	connection: Connection,
	stale: boolean,
	offline: boolean,
	local = false,
): string | null => {
	if (offline && !local) return offlineBanner;
	switch (connection) {
		case "connecting":
		case "live":
			return stale ? (desktopUpdateHint() ?? staleBanner) : null;
		case "reconnecting":
			return reconnectingBanner;
		case "broken":
			return brokenBanner;
		default: {
			const _exhaustive: never = connection;
			return _exhaustive;
		}
	}
};
