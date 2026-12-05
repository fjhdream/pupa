import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clockTime,
	duration,
	formatBytes,
	fullTimestamp,
	initial,
	listDate,
	splitPath,
} from "./format.ts";

const local = (...parts: [number, number, number, number, number, number]) =>
	new Date(...parts).toISOString();

test("shows a time of day as 24-hour HH:mm", () => {
	assert.equal(clockTime(local(2026, 10, 24, 9, 5, 7)), "09:05");
	assert.equal(clockTime(local(2026, 10, 24, 21, 40, 0)), "21:40");
});

test("spells out the full timestamp for the hover title", () => {
	assert.equal(
		fullTimestamp(local(2026, 10, 24, 9, 5, 7)),
		"2026年11月24日星期二 09:05:07",
	);
});

test("dates a list entry by time today, by day this year, and by year before", () => {
	const now = new Date(2026, 10, 24, 18, 0, 0);
	assert.equal(listDate(local(2026, 10, 24, 9, 5, 0), now), "09:05");
	assert.equal(listDate(local(2026, 2, 3, 9, 5, 0), now), "3月3日");
	assert.equal(listDate(local(2025, 11, 31, 9, 5, 0), now), "2025年12月31日");
});

test("reads a duration in the largest units that fit", () => {
	assert.equal(duration(700), "不到 1 秒");
	assert.equal(duration(1000), "1 秒");
	assert.equal(duration(12_400), "12 秒");
	assert.equal(duration(60_000), "1 分钟");
	assert.equal(duration(65_000), "1 分 5 秒");
	assert.equal(duration(3_600_000), "1 小时");
	assert.equal(duration(3_725_000), "1 小时 2 分");
});

test("never shows a negative duration", () => {
	assert.equal(duration(-1500), "不到 1 秒");
});

test("splits a path so its last segment survives truncation", () => {
	assert.deepEqual(splitPath("/Users/ana/pupa/data/workspaces/dlv_1"), {
		head: "/Users/ana/pupa/data/workspaces",
		tail: "/dlv_1",
	});
	assert.deepEqual(splitPath("/Users/ana/project/"), {
		head: "/Users/ana",
		tail: "/project/",
	});
	assert.deepEqual(splitPath("/tmp"), { head: "", tail: "/tmp" });
});

test("takes the first character of a name, Chinese included", () => {
	assert.equal(initial("claude"), "C");
	assert.equal(initial(" 小助手"), "小");
	assert.equal(initial(""), "?");
});

test("formats artifact byte sizes cleanly", () => {
	assert.equal(formatBytes(0), "0 B");
	assert.equal(formatBytes(512), "512 B");
	assert.equal(formatBytes(1536), "1.5 KB");
	assert.equal(formatBytes(12_800), "13 KB");
	assert.equal(formatBytes(3 * 1024 * 1024 + 256 * 1024), "3.3 MB");
	assert.equal(formatBytes(25 * 1024 * 1024), "25 MB");
});
