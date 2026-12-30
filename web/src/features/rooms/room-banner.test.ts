import assert from "node:assert/strict";
import { test } from "node:test";
import { roomBanner } from "./room-banner.ts";

const offline = "已离线，无法发送。";
const reconnecting = "已断开，重连中…";

test("offline wins over a reconnect and over a live room", () => {
	assert.equal(roomBanner("reconnecting", false, true), offline);
	assert.equal(roomBanner("live", true, true), offline);
});

test("an online room keeps the reconnect, broken, and stale sentences", () => {
	assert.equal(roomBanner("reconnecting", false, false), reconnecting);
	assert.equal(roomBanner("broken", true, false), "实时同步已停止，请刷新。");
	assert.equal(roomBanner("live", true, false), "Pupa 已更新，请刷新。");
	assert.equal(roomBanner("connecting", false, false), null);
	assert.equal(roomBanner("live", false, false), null);
});
