import { Menu } from "electron";
import type { DataChoice } from "./data-choice.ts";

export type DataMenu = {
	current: DataChoice;
	databaseAvailable: boolean;
	serverUrlSaved: boolean;
	reconnectNeeded: boolean;
	choose(data: DataChoice): void;
	changeServer(): void;
	reconnect(): void;
};

export const dataMenuIds = {
	"this-computer": "data-this-computer",
	database: "data-database",
	server: "data-server",
} satisfies Record<DataChoice, string>;

export const changeServerMenuId = "data-server-change";

export const reconnectMenuId = "data-server-reconnect";

export const buildApplicationMenu = ({
	current,
	databaseAvailable,
	serverUrlSaved,
	reconnectNeeded,
	choose,
	changeServer,
	reconnect,
}: DataMenu) =>
	Menu.buildFromTemplate([
		{
			label: "Pupa",
			submenu: [
				{ role: "about", label: "关于 Pupa" },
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
					id: dataMenuIds.database,
					type: "radio",
					label: databaseAvailable
						? "已有的数据库"
						: "已有的数据库（没有可用的 DATABASE_URL）",
					enabled: databaseAvailable,
					checked: current === "database",
					click: () => choose("database"),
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
					enabled: serverUrlSaved,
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
	]);
