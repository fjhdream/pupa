import assert from "node:assert/strict";
import { test } from "node:test";
import { openDesktopData } from "./open-data.ts";

test("a server address opens that normalized origin", async () => {
	const session = await openDesktopData({
		data: "server",
		serverUrl: "https://pupa.example.com/room",
	});

	assert.equal(session.url, "https://pupa.example.com/");
	assert.deepEqual(session.choice, {
		data: "server",
		serverUrl: "https://pupa.example.com",
	});
	await session.close();
});

test("a database URL is refused", async () => {
	await assert.rejects(
		openDesktopData({
			data: "server",
			serverUrl: "postgres://pupa:pupa@db/pupa",
		}),
	);
});

test("tailnet mode starts the embedded mesh node and closes cleanly", async () => {
	let closed = false;
	const session = await openDesktopData(
		{ data: "tailnet" },
		{
			startTailnet: async () => ({
				url: "http://127.0.0.1:49999/",
				close: async () => {
					closed = true;
				},
			}),
		},
	);

	assert.equal(session.url, "http://127.0.0.1:49999/");
	assert.deepEqual(session.choice, { data: "tailnet" });
	await session.close();
	assert.equal(closed, true);
});
