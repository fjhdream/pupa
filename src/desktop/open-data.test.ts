import assert from "node:assert/strict";
import { test } from "node:test";
import { openDesktopData } from "./open-data.ts";

const started = (url: string) => ({ url, close: async () => {} });

test("a server address opens that origin and does not open a database", async () => {
	let localStarts = 0;
	let databaseStarts = 0;
	const session = await openDesktopData(
		{ data: "server", serverUrl: "https://pupa.example.com/room" },
		{
			startLocal: async () => {
				localStarts += 1;
				return started("http://127.0.0.1:1/");
			},
			startDatabase: async () => {
				databaseStarts += 1;
				return started("http://127.0.0.1:2/");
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
	assert.equal(databaseStarts, 0);
});

test("a database URL is refused and still does not open a database", async () => {
	let databaseStarts = 0;
	await assert.rejects(
		openDesktopData(
			{ data: "server", serverUrl: "postgres://pupa:pupa@db/pupa" },
			{
				startLocal: async () => started("http://127.0.0.1:1/"),
				startDatabase: async () => {
					databaseStarts += 1;
					return started("http://127.0.0.1:2/");
				},
			},
		),
	);
	assert.equal(databaseStarts, 0);
});

test("this computer and the existing database still open through their own starters", async () => {
	let localStarts = 0;
	let databaseStarts = 0;
	const deps = {
		startLocal: async () => {
			localStarts += 1;
			return started("http://127.0.0.1:9/enter");
		},
		startDatabase: async () => {
			databaseStarts += 1;
			return started("http://127.0.0.1:8/");
		},
	};

	const local = await openDesktopData({ data: "this-computer" }, deps);
	assert.equal(local.url, "http://127.0.0.1:9/enter");
	assert.equal(localStarts, 1);
	assert.equal(databaseStarts, 0);

	const database = await openDesktopData({ data: "database" }, deps);
	assert.equal(database.url, "http://127.0.0.1:8/");
	assert.equal(localStarts, 1);
	assert.equal(databaseStarts, 1);
});
