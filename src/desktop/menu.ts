import { Menu } from "electron";

export const buildApplicationMenu = () =>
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
