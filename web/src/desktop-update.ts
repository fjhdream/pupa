// The API and room banner also run in Node tests without a DOM.
declare const document: { querySelector(selector: string): unknown };

export const desktopUpdateHint = () => {
	if (typeof document === "undefined") return null;
	return document.querySelector('meta[name="pupa-desktop"][content="bundled"]')
		? "请在「Pupa」菜单中选择「检查更新…」，下载完成后选择「重启以更新」。如果没有此菜单项，请手动安装最新版 Pupa。"
		: null;
};
