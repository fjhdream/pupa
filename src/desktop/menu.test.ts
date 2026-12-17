import assert from "node:assert/strict";
import { test } from "node:test";
import type { MenuItemConstructorOptions } from "electron";
import {
	applicationMenuTemplate,
	changeServerMenuId,
	copyDiagnosticsMenuId,
	reconnectMenuId,
	tailnetMenuId,
	updateMenuId,
	updateMenuItem,
} from "./menu-template.ts";

const findSubmenu = (
	template: readonly MenuItemConstructorOptions[],
	label: string,
): readonly MenuItemConstructorOptions[] => {
	const found = template.find((item) => item.label === label);
	assert.ok(found !== undefined && Array.isArray(found.submenu));
	return found.submenu;
};

test("renders update menu item across idle, checking, downloading, ready, and error states", () => {
	let checks = 0;
	let installs = 0;
	const callbacks = {
		checkForUpdates: () => {
			checks += 1;
		},
		installUpdate: () => {
			installs += 1;
		},
	};

	const idle = updateMenuItem({
		state: { kind: "idle" },
		...callbacks,
	});
	assert.equal(idle.id, updateMenuId);
	assert.equal(idle.label, "检查更新…");
	assert.equal(idle.enabled, true);
	idle.click?.();
	assert.equal(checks, 1);
	assert.equal(installs, 0);

	const checking = updateMenuItem({
		state: { kind: "checking" },
		...callbacks,
	});
	assert.equal(checking.label, "正在检查更新…");
	assert.equal(checking.enabled, false);

	const downloading = updateMenuItem({
		state: { kind: "downloading", version: "0.2.0" },
		...callbacks,
	});
	assert.equal(downloading.label, "正在下载更新 v0.2.0");
	assert.equal(downloading.enabled, false);

	const ready = updateMenuItem({
		state: {
			kind: "ready",
			version: "0.2.0",
			targetBundlePath: "/Applications/Pupa.app",
			stagedBundlePath: "/Applications/.pupa-update-1/Pupa.app",
			relaunchOnQuit: false,
		},
		...callbacks,
	});
	assert.equal(ready.label, "重启以更新到 v0.2.0");
	assert.equal(ready.enabled, true);
	ready.click?.();
	assert.equal(checks, 1);
	assert.equal(installs, 1);

	const failed = updateMenuItem({
		state: { kind: "error", message: "网络不可用" },
		...callbacks,
	});
	assert.equal(failed.label, "检查更新…");
	assert.equal(failed.enabled, true);
	failed.click?.();
	assert.equal(checks, 2);
});

test("places update item under Pupa submenu while preserving data menu items", () => {
	let switchedToTailnet = 0;
	const template = applicationMenuTemplate({
		currentMode: "tailnet",
		reconnectNeeded: true,
		useTailnet: () => {
			switchedToTailnet += 1;
		},
		changeServer: () => {},
		reconnect: () => {},
		update: {
			state: { kind: "downloading", version: "0.3.1" },
			checkForUpdates: () => {},
			installUpdate: () => {},
		},
	});

	const pupaMenu = findSubmenu(template, "Pupa");
	assert.equal(pupaMenu[0]?.label, "关于 Pupa");
	assert.equal(pupaMenu[1]?.id, updateMenuId);
	assert.equal(pupaMenu[1]?.label, "正在下载更新 v0.3.1");
	assert.equal(pupaMenu[1]?.enabled, false);
	assert.equal(pupaMenu.at(-1)?.label, "退出 Pupa");

	const dataMenu = findSubmenu(template, "数据");
	const tailnetItem = dataMenu.find((item) => item.id === tailnetMenuId);
	assert.ok(tailnetItem !== undefined);
	assert.equal(tailnetItem.checked, true);
	(tailnetItem.click as (() => void) | undefined)?.();
	assert.equal(switchedToTailnet, 1);
	assert.equal(
		dataMenu.some((item) => item.id === changeServerMenuId),
		true,
	);
	assert.equal(
		dataMenu.some((item) => item.id === reconnectMenuId),
		true,
	);
});

test("places copy diagnostics item under Pupa submenu after update and invokes callback", () => {
	let copied = 0;
	const template = applicationMenuTemplate({
		reconnectNeeded: false,
		changeServer: () => {},
		reconnect: () => {},
		update: {
			state: { kind: "idle" },
			checkForUpdates: () => {},
			installUpdate: () => {},
		},
		copyDiagnostics: () => {
			copied += 1;
		},
	});

	const pupaMenu = findSubmenu(template, "Pupa");
	assert.equal(pupaMenu[0]?.label, "关于 Pupa");
	assert.equal(pupaMenu[1]?.id, updateMenuId);
	assert.equal(pupaMenu[2]?.id, copyDiagnosticsMenuId);
	assert.equal(pupaMenu[2]?.label, "复制诊断信息");
	assert.equal(pupaMenu.at(-1)?.label, "退出 Pupa");

	const click = pupaMenu[2]?.click;
	assert.equal(typeof click, "function");
	(click as (() => void) | undefined)?.();
	assert.equal(copied, 1);
});
