import assert from "node:assert/strict";
import { test } from "node:test";
import { machinePaths } from "../../packages/contract/src/machine-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import { readHeartbeat, setUp, waitUntil } from "./machine-test-helpers.ts";

test("a hanging hurry request is aborted at two seconds and does not stretch the backoff", {
	timeout: 20_000,
}, async (t) => {
	const lines: string[] = [];
	const hurryMs: number[] = [];
	let opened = 0;
	const { connect, online, dropConnections } = await setUp(
		t,
		async (request) => {
			const { pathname } = new URL(request.url);
			if (pathname === machinePaths.hurry) {
				const started = Date.now();
				return new Promise((resolve) => {
					const timer = setTimeout(() => {
						hurryMs.push(Date.now() - started);
						resolve(Response.json({ hurry: false }));
					}, 5_000);
					request.signal.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							hurryMs.push(Date.now() - started);
							resolve(Response.json({ hurry: false }));
						},
						{ once: true },
					);
				});
			}
			if ((await readHeartbeat(request))?.register !== true) return undefined;
			opened += 1;
			return opened === 1 ? undefined : new Response(null, { status: 503 });
		},
	);
	connect(createScriptedRunner(), {
		graceMs: 1,
		log: createLogger((line) => lines.push(line)),
	});
	await online(true);
	dropConnections();
	await waitUntil(
		() => lines.some((line) => line.includes('"inMs":4000')),
		"the backoff reached 4s",
		12_000,
	);
	const logged = lines.length;
	const started = Date.now();
	await waitUntil(
		() =>
			lines.slice(logged).some((line) => line.includes("machine.reconnecting")),
		"the 4s backoff ended",
		12_000,
	);
	const elapsed = Date.now() - started;
	assert.ok(elapsed < 7_000, `backoff took ${elapsed}ms`);
	assert.ok(hurryMs.length > 0);
	assert.ok(Math.max(...hurryMs) < 3_000);
});
