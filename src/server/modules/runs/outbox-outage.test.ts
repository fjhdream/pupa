import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger } from "../../../runtime/log.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { eventually } from "../../testing.ts";
import { createDirectoryObjectStore } from "../images/index.ts";
import { openRooms } from "../rooms/index.ts";
import { createDurableRunCoordinator } from "./durable-runs.ts";

test("a failed outbox read is logged, and the next wakeup reads the outbox again", async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "pupa-outbox-outage-"));
	const lines: string[] = [];
	const log = createLogger((line) => lines.push(line));
	const store = await openPostgresStore(await createTestDatabase());
	let isDown = false;
	let reads = 0;
	const claimOutbox: typeof store.claimOutbox = async (...args) => {
		if (isDown) throw new Error("the database is restarting");
		const items = await store.claimOutbox(...args);
		reads += 1;
		return items;
	};
	const eventStream = createLocalEventStream({ store });
	const objectStore = createDirectoryObjectStore({
		dataDir,
		sweepIntervalMs: 0,
	});
	const rooms = await openRooms({
		dataDir,
		store,
		log,
		eventStream,
		graceMs: 10_000,
		idleEvictMs: 0,
		evictSweepMs: 0,
	});
	const coordinator = createDurableRunCoordinator({
		store: { ...store, claimOutbox },
		rooms,
		eventStream,
		objectStore,
		runners: { "claude-code": async () => ({ reply: "" }) },
		log,
		role: "control",
		graceMs: 10_000,
	});
	t.after(async () => {
		await coordinator.shutdown();
		await rooms.close();
		await eventStream.close();
		await objectStore.close();
		await store.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	await coordinator.ready();

	const wakeups = {
		"a wakeup from another server": () =>
			eventStream.publishControl({ kind: "outbox.wakeup" }),
		"a commit on this server": () => coordinator.kickOutbox(),
	};
	for (const [name, wake] of Object.entries(wakeups)) {
		isDown = true;
		lines.length = 0;
		await wake();
		await eventually(
			() => lines.join("").includes("coordinator.outbox_failed"),
			`${name} logs the failure`,
		);
		isDown = false;
		const before = reads;
		await wake();
		await eventually(() => reads > before, `${name} reads the outbox`);
	}
});
