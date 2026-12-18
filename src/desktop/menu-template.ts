import type { MenuItemConstructorOptions } from "electron";
import { t } from "./language.ts";
import type { DesktopLanguage } from "./language-bridge.ts";
import type { UpdaterState } from "./updater.ts";

export type UpdateMenu = {
	state: UpdaterState;
	checkForUpdates(): void;
	installUpdate(): void;
};

export type DataMenu = {
	language?: Pick<DesktopLanguage, "choice" | "set">;
	currentMode?: "server" | "tailnet";
	reconnectNeeded: boolean;
	useTailnet?: () => void;
	changeServer(): void;
	reconnect(): void;
	update?: UpdateMenu;
	copyDiagnostics?: () => void;
};

export const tailnetMenuId = "data-tailnet";

export const changeServerMenuId = "data-server-change";

export const reconnectMenuId = "data-server-reconnect";

export const updateMenuId = "app-update";

export const copyDiagnosticsMenuId = "app-copy-diagnostics";

export type UpdateMenuEntry = {
	readonly id: string;
	readonly label: string;
	readonly enabled: boolean;
	readonly click?: () => void;
};

export const updateMenuItem = ({
	state,
	checkForUpdates,
	installUpdate,
}: UpdateMenu): UpdateMenuEntry => {
	switch (state.kind) {
		case "idle":
		case "error":
			return {
				id: updateMenuId,
				label: t("检查更新…", "Check for updates…"),
				enabled: true,
				click: () => checkForUpdates(),
			};
		case "checking":
			return {
				id: updateMenuId,
				label: t("正在检查更新…", "Checking for updates…"),
				enabled: false,
			};
		case "downloading":
			return {
				id: updateMenuId,
				label: t(
					`正在下载更新 v${state.version}`,
					`Downloading update v${state.version}`,
				),
				enabled: false,
			};
		case "ready":
			return {
				id: updateMenuId,
				label: t(
					`重启以更新到 v${state.version}`,
					`Restart to update to v${state.version}`,
				),
				enabled: true,
				click: () => installUpdate(),
			};
		default: {
			const unreachable: never = state;
			return unreachable;
		}
	}
};

function languageMenu(
	language: Pick<DesktopLanguage, "choice" | "set">,
): MenuItemConstructorOptions {
	const labels = [
		["system", t("跟随系统", "Follow system")],
		["zh-CN", "简体中文"],
		["en", "English"],
	] as const;
	return {
		label: t("语言", "Language"),
		submenu: labels.map(([choice, label]) => ({
			id: `language-${choice}`,
			type: "radio",
			label,
			checked: language.choice === choice,
			click: () => language.set(choice),
		})),
	};
}

export const applicationMenuTemplate = ({
	currentMode,
	language,
	reconnectNeeded,
	useTailnet,
	changeServer,
	reconnect,
	update,
	copyDiagnostics,
}: DataMenu): MenuItemConstructorOptions[] => [
	{
		label: "Pupa",
		submenu: [
			{ role: "about", label: t("关于 Pupa", "About Pupa") },
			...(update === undefined ? [] : [updateMenuItem(update)]),
			...(copyDiagnostics === undefined
				? []
				: [
						{
							id: copyDiagnosticsMenuId,
							label: t("复制诊断信息", "Copy diagnostics"),
							click: () => copyDiagnostics(),
						},
					]),
			...(language === undefined ? [] : [languageMenu(language)]),
			{ type: "separator" },
			{ role: "hide", label: t("隐藏 Pupa", "Hide Pupa") },
			{ type: "separator" },
			{ role: "quit", label: t("退出 Pupa", "Quit Pupa") },
		],
	},
	{
		label: t("数据", "Data"),
		visible: currentMode !== undefined,
		submenu: [
			...(useTailnet === undefined
				? []
				: [
						{
							id: tailnetMenuId,
							label: t("Tailscale 联机", "Connect via Tailscale"),
							type: "checkbox" as const,
							checked: currentMode === "tailnet",
							click: () => useTailnet(),
						},
					]),
			{
				id: changeServerMenuId,
				label: t("更改服务地址", "Change server address…"),
				click: () => changeServer(),
			},
			...(reconnectNeeded
				? [
						{
							id: reconnectMenuId,
							label: t("重新连接这台电脑", "Reconnect this computer"),
							click: () => reconnect(),
						},
					]
				: []),
		],
	},
	{
		label: t("编辑", "Edit"),
		submenu: [
			{ role: "undo", label: t("撤销", "Undo") },
			{ role: "redo", label: t("重做", "Redo") },
			{ type: "separator" },
			{ role: "cut", label: t("剪切", "Cut") },
			{ role: "copy", label: t("拷贝", "Copy") },
			{ role: "paste", label: t("粘贴", "Paste") },
			{ role: "selectAll", label: t("全选", "Select All") },
		],
	},
	{
		label: t("视图", "View"),
		submenu: [
			{ role: "reload", label: t("重新载入", "Reload") },
			{ type: "separator" },
			{ role: "resetZoom", label: t("实际大小", "Actual Size") },
			{ role: "zoomIn", label: t("放大", "Zoom In") },
			{ role: "zoomOut", label: t("缩小", "Zoom Out") },
			{ type: "separator" },
			{ role: "togglefullscreen", label: t("进入全屏", "Enter Full Screen") },
			{ type: "separator" },
			{ role: "toggleDevTools", label: t("开发者工具", "Developer Tools") },
		],
	},
	{
		label: t("窗口", "Window"),
		submenu: [
			{ role: "minimize", label: t("最小化", "Minimize") },
			{ role: "zoom", label: t("缩放", "Zoom") },
			{ type: "separator" },
			{ role: "close", label: t("关闭", "Close") },
		],
	},
];
