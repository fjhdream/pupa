import assert from "node:assert/strict";
import { test } from "node:test";
import { roomBanner } from "./room-banner.ts";

const offline = "网络已断开，发送会失败。";
const reconnecting = "连接已断开，正在重新连接…";

test("offline wins over a reconnect and over a live room", () => {
	assert.equal(roomBanner("reconnecting", false, true), offline);
	assert.equal(roomBanner("live", true, true), offline);
});

test("a local server does not claim that an offline browser cannot send", () => {
	assert.equal(roomBanner("live", false, true, true), null);
	assert.equal(roomBanner("reconnecting", false, true, true), reconnecting);
});

test("an online room keeps the reconnect, broken, and stale sentences", () => {
	assert.equal(roomBanner("reconnecting", false, false), reconnecting);
	assert.equal(
		roomBanner("broken", true, false),
		"收到了无法识别的更新，实时同步已停止。请刷新页面。",
	);
	assert.equal(
		roomBanner("live", true, false),
		"Pupa 已更新，刷新页面后才能看到全部内容。",
	);
	assert.equal(roomBanner("connecting", false, false), null);
	assert.equal(roomBanner("live", false, false), null);
});
