import type { MenuItemConstructorOptions } from "electron";
import type { DataChoice } from "./data-choice.ts";
import type { UpdaterState } from "./updater.ts";

export type UpdateMenu = {
	state: UpdaterState;
	checkForUpdates(): void;
	installUpdate(): void;
};

export type DataMenu = {
	current: DataChoice;
	reconnectNeeded: boolean;
	choose(data: DataChoice): void;
	changeServer(): void;
	reconnect(): void;
	update?: UpdateMenu;
	copyDiagnostics?: () => void;
};

export const dataMenuIds = {
	"this-computer": "data-this-computer",
	server: "data-server",
} satisfies Record<DataChoice, string>;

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
				label: "检查更新…",
				enabled: true,
				click: () => checkForUpdates(),
			};
		case "checking":
			return {
				id: updateMenuId,
				label: "正在检查更新…",
				enabled: false,
			};
		case "downloading":
			return {
				id: updateMenuId,
				label: `正在下载更新 v${state.version}`,
				enabled: false,
			};
		case "ready":
			return {
				id: updateMenuId,
				label: `重启以更新到 v${state.version}`,
				enabled: true,
				click: () => installUpdate(),
			};
		default: {
			const unreachable: never = state;
			return unreachable;
		}
	}
};

export const applicationMenuTemplate = ({
	current,
	reconnectNeeded,
	choose,
	changeServer,
	reconnect,
	update,
	copyDiagnostics,
}: DataMenu): MenuItemConstructorOptions[] => [
	{
		label: "Pupa",
		submenu: [
			{ role: "about", label: "关于 Pupa" },
			...(update === undefined ? [] : [updateMenuItem(update)]),
			...(copyDiagnostics === undefined
				? []
				: [
						{
							id: copyDiagnosticsMenuId,
							label: "复制诊断信息",
							click: () => copyDiagnostics(),
						},
					]),
			{ type: "separator" },
			{ role: "hide", label: "隐藏 Pupa" },
			{ type: "separator" },
			{ role: "quit", label: "退出 Pupa" },
		],
	},
	{
		label: "数据",
		submenu: [
			{
				id: dataMenuIds["this-computer"],
				type: "radio",
				label: "只用这台电脑",
				checked: current === "this-computer",
				click: () => choose("this-computer"),
			},
			{
				id: dataMenuIds.server,
				type: "radio",
				label: "连接到服务",
				checked: current === "server",
				click: () => choose("server"),
			},
			{ type: "separator" },
			{
				id: changeServerMenuId,
				label: "更改服务地址",
				click: () => changeServer(),
			},
			...(reconnectNeeded
				? [
						{
							id: reconnectMenuId,
							label: "重新连接这台电脑",
							click: () => reconnect(),
						},
					]
				: []),
		],
	},
	{
		label: "编辑",
		submenu: [
			{ role: "undo", label: "撤销" },
			{ role: "redo", label: "重做" },
			{ type: "separator" },
			{ role: "cut", label: "剪切" },
			{ role: "copy", label: "拷贝" },
			{ role: "paste", label: "粘贴" },
			{ role: "selectAll", label: "全选" },
		],
	},
	{
		label: "视图",
		submenu: [
			{ role: "reload", label: "重新载入" },
			{ type: "separator" },
			{ role: "resetZoom", label: "实际大小" },
			{ role: "zoomIn", label: "放大" },
			{ role: "zoomOut", label: "缩小" },
			{ type: "separator" },
			{ role: "togglefullscreen", label: "进入全屏" },
			{ type: "separator" },
			{ role: "toggleDevTools", label: "开发者工具" },
		],
	},
	{
		label: "窗口",
		submenu: [
			{ role: "minimize", label: "最小化" },
			{ role: "zoom", label: "缩放" },
			{ type: "separator" },
			{ role: "close", label: "关闭" },
		],
	},
];
