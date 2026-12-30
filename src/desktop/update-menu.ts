import { app } from "electron";
import { t } from "./language.ts";
import type { UpdateMenu } from "./menu-template.ts";
import type { DesktopUpdater } from "./updater.ts";
import { showWindowMessageBox } from "./window.ts";

/** The menu item for updates, with the dialogs that it opens. */
export function createUpdateMenu(
	updater: DesktopUpdater,
	isQuitting: () => boolean,
): () => UpdateMenu {
	let checking = false;

	async function confirmRestart(message: string) {
		const { response } = await showWindowMessageBox({
			type: "info",
			message,
			detail: t(
				"请先保存草稿。「稍后」则退出时更新。",
				"Save your drafts first. “Later” updates on quit.",
			),
			buttons: [t("立即重启", "Restart now"), t("稍后", "Later")],
			defaultId: 1,
			cancelId: 1,
		});
		if (response === 0 && !isQuitting() && updater.markRelaunchOnQuit()) {
			app.quit();
		}
	}

	async function checkAndReport() {
		const outcome = await updater.check();
		if (isQuitting()) return;
		switch (outcome.kind) {
			case "up-to-date": {
				await showWindowMessageBox({
					type: "info",
					message: t("已是最新版本", "Pupa is up to date"),
					detail: t(
						`Pupa v${outcome.currentVersion}`,
						`Pupa v${outcome.currentVersion}`,
					),
					buttons: [t("好", "OK")],
				});
				return;
			}
			case "ready": {
				await confirmRestart(
					t(
						`Pupa v${outcome.version} 已就绪`,
						`Pupa v${outcome.version} is ready`,
					),
				);
				return;
			}
			case "error": {
				await showWindowMessageBox({
					type: "warning",
					message: t("检查更新失败", "Update check failed"),
					detail: outcome.message,
					buttons: [t("好", "OK")],
				});
				return;
			}
			default: {
				const unreachable: never = outcome;
				return unreachable;
			}
		}
	}

	return () => ({
		state: updater.state(),
		checkForUpdates: () => {
			if (checking || isQuitting()) return;
			checking = true;
			void checkAndReport().finally(() => {
				checking = false;
			});
		},
		installUpdate: () =>
			void confirmRestart(t("重启并更新？", "Restart to update?")),
	});
}
