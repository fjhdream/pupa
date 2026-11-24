import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createFeed,
	formatServer,
	isFailure,
	type NetworkEntry,
	routeOf,
	summarizeNetwork,
} from "./feeds.ts";

const request = (change: Partial<NetworkEntry>): NetworkEntry => ({
	at: "2026-11-24T07:00:00.000Z",
	method: "GET",
	url: "http://127.0.0.1:1/api/deliveries",
	path: "/api/deliveries",
	kind: "fetch",
	state: "done",
	status: 200,
	ms: 5,
	bytes: 10,
	failure: null,
	...change,
});

test("a feed returns what arrived after a count, also once old items are dropped", () => {
	const feed = createFeed<number>(3);
	feed.push(1);
	const mark = feed.count();
	for (const item of [2, 3, 4, 5]) feed.push(item);

	assert.deepEqual(feed.all(), [3, 4, 5]);
	assert.deepEqual(feed.since(mark), [3, 4, 5]);
	assert.deepEqual(feed.since(feed.count() - 1), [5]);
});

test("clearing a feed keeps later marks pointing at later items", () => {
	const feed = createFeed<string>();
	feed.push("before");
	feed.clear();
	const mark = feed.count();
	feed.push("after");

	assert.deepEqual(feed.all(), ["after"]);
	assert.deepEqual(feed.since(mark), ["after"]);
});

test("a follower hears each new item until it stops following", () => {
	const feed = createFeed<string>();
	const heard: string[] = [];
	const stop = feed.follow((item) => heard.push(item));
	feed.push("one");
	stop();
	feed.push("two");

	assert.deepEqual(heard, ["one"]);
});

test("a failure is a failed request or a 4xx or 5xx answer, not an open stream", () => {
	assert.equal(isFailure(request({ status: 409 })), true);
	assert.equal(isFailure(request({ state: "failed", status: null })), true);
	assert.equal(isFailure(request({ state: "open" })), false);
	assert.equal(isFailure(request({ failure: "aborted" })), false);
});

test("a route names ids by kind and drops the query", () => {
	assert.equal(
		routeOf(
			"/api/deliveries/dlv_0123456789abcdef/runs/run_0123456789abcdef/cancel",
		),
		"/api/deliveries/:delivery/runs/:run/cancel",
	);
	assert.equal(
		routeOf("/api/deliveries/dlv_0123456789abcdef/events?after=12"),
		"/api/deliveries/:delivery/events",
	);
});

test("the summary counts outcomes, groups files by kind, and lists failures", () => {
	const lines = summarizeNetwork([
		request({}),
		request({ path: "/App.tsx", kind: "script" }),
		request({ path: "/main.tsx", kind: "script" }),
		request({
			method: "POST",
			status: 409,
			path: "/api/deliveries/dlv_0123456789abcdef/members",
		}),
	]).join("\n");

	assert.match(lines, /4 requests, 40 bytes received/);
	assert.match(lines, / {4}3 {2}2xx/);
	assert.match(lines, / {4}1 {2}4xx/);
	assert.match(lines, / {4}2 {2}GET \(script files\)/);
	assert.match(lines, /failures\n.*409 +POST.*\/members/);
});

test("a JSON log line from the server reads as level, event, and fields", () => {
	const line = formatServer({
		at: "2026-11-24T07:26:27.794Z",
		source: "server",
		line: '{"at":"2026-11-24T07:26:27.794Z","level":"info","event":"run.started","runId":"run_1"}',
	});

	assert.equal(line, "07:26:27.794 server info run.started runId=run_1");
	assert.equal(
		formatServer({
			at: "2026-11-24T07:26:27.794Z",
			source: "vite",
			line: "ready",
		}),
		"07:26:27.794 vite   ready",
	);
});
