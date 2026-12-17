import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionPartition } from "./session-partition.ts";

test("two origins on one host get different partitions", () => {
	const first = sessionPartition({
		data: "server",
		serverUrl: "http://127.0.0.1:4100",
	});
	const second = sessionPartition({
		data: "server",
		serverUrl: "http://127.0.0.1:4101",
	});
	assert.equal(first, "persist:http%3A%2F%2F127.0.0.1%3A4100");
	assert.equal(second, "persist:http%3A%2F%2F127.0.0.1%3A4101");
	assert.notEqual(first, second);
	assert.equal(sessionPartition({ data: "tailnet" }), "persist:tailnet-mesh");
	assert.equal(
		sessionPartition({
			data: "server",
			serverUrl: "https://127.0.0.1:4100",
		}),
		"persist:https%3A%2F%2F127.0.0.1%3A4100",
	);
});
