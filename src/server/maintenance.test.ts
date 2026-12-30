import assert from "node:assert/strict";
import { test } from "node:test";
import { createLeaderGate } from "./maintenance.ts";

function heldLease() {
	const lease = { holder: "" };
	const reached = Promise.withResolvers<void>();
	const commit = Promise.withResolvers<void>();
	return {
		lease,
		reached: reached.promise,
		commit: () => commit.resolve(),
		store: {
			tryAcquireMaintenanceLease: async (_name: string, holder: string) => {
				reached.resolve();
				await commit.promise;
				lease.holder = holder;
				return true;
			},
			releaseMaintenanceLease: async (_name: string, holder: string) => {
				if (lease.holder === holder) {
					lease.holder = "";
				}
			},
		},
	};
}

test("a leader that stops while it renews its lease does not keep the lease", async () => {
	const { lease, reached, commit, store } = heldLease();
	const gate = createLeaderGate({
		store,
		holderId: "replica-a",
		sweepMs: 2_000,
		graceMs: 45_000,
	});

	const tick = gate.shouldRunTick(0);
	await reached;
	const released = gate.release();
	await new Promise((resolve) => setImmediate(resolve));
	commit();
	await Promise.all([tick, released]);

	assert.equal(lease.holder, "");
});

test("a tick during a slow renewal does not start a second one", async () => {
	const { reached, commit, store } = heldLease();
	const gate = createLeaderGate({
		store,
		holderId: "replica-a",
		sweepMs: 2_000,
		graceMs: 45_000,
	});

	const slow = gate.shouldRunTick(0);
	await reached;
	assert.equal(await gate.shouldRunTick(2_000), false);
	commit();
	assert.equal(await slow, true);
	assert.equal(await gate.shouldRunTick(4_000), true);
});
