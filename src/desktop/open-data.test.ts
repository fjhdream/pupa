import assert from "node:assert/strict";
import { test } from "node:test";
import { openDesktopData } from "./open-data.ts";

const started = (url: string) => ({ url, close: async () => {} });

test("a server address opens that origin and does not start this computer", async () => {
	let localStarts = 0;
	const session = await openDesktopData(
		{ data: "server", serverUrl: "https://pupa.example.com/room" },
		{
			startLocal: async () => {
				localStarts += 1;
				return started("http://127.0.0.1:1/");
			},
		},
	);

	assert.equal(session.url, "https://pupa.example.com/");
	assert.deepEqual(session.choice, {
		data: "server",
		serverUrl: "https://pupa.example.com",
	});
	await session.close();
	assert.equal(localStarts, 0);
});

test("a database URL is refused and does not start this computer", async () => {
	let localStarts = 0;
	await assert.rejects(
		openDesktopData(
			{ data: "server", serverUrl: "postgres://pupa:pupa@db/pupa" },
			{
				startLocal: async () => {
					localStarts += 1;
					return started("http://127.0.0.1:1/");
				},
			},
		),
	);
	assert.equal(localStarts, 0);
});

test("this computer opens through its own starter", async () => {
	let localStarts = 0;
	const local = await openDesktopData(
		{ data: "this-computer" },
		{
			startLocal: async () => {
				localStarts += 1;
				return started("http://127.0.0.1:9/enter");
			},
		},
	);
	assert.equal(local.url, "http://127.0.0.1:9/enter");
	assert.equal(localStarts, 1);
});
