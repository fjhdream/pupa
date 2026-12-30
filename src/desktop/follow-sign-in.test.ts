import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createLogger } from "../runtime/log.ts";
import { followRemoteSignIn } from "./follow-sign-in.ts";
import type { RemoteMachineEnd } from "./remote-machine.ts";

const ana = "pupa_session=ana";
const bob = "pupa_session=bob";
const carol = "pupa_session=carol";

function follow(
	start: (
		cookie: string,
		signal: AbortSignal,
	) => RemoteMachineEnd | Promise<RemoteMachineEnd>,
) {
	let cookie: string | undefined = ana;
	let refresh: () => void = () => {};
	const starts: Array<{ cookie: string; confirmed: boolean | undefined }> = [];
	const offers: boolean[] = [];
	const clock = { now: 0 };
	const followed = followRemoteSignIn({
		readCookie: async () => cookie,
		watch: (onPoll) => {
			refresh = onPoll;
			return () => {};
		},
		start: async (signedIn, signal, confirmed) => {
			starts.push({ cookie: signedIn, confirmed });
			return start(signedIn, signal);
		},
		leave: async () => {},
		log: createLogger(() => {}),
		onChange: () => offers.push(followed.reconnectNeeded()),
		now: () => clock.now,
	});
	async function signInAs(next: string | undefined) {
		cookie = next;
		refresh();
		await settle();
	}
	return { followed, starts, offers, clock, signInAs };
}

function untilAborted(signal: AbortSignal) {
	return new Promise<RemoteMachineEnd>((resolve) => {
		signal.addEventListener("abort", () => resolve("stopped"));
	});
}

test("another session takes over neither the offer to reconnect nor its confirmation", async () => {
	const { followed, starts, offers, signInAs } = follow((cookie, signal) => {
		if (cookie === ana) return "token-rejected";
		return cookie === bob ? untilAborted(signal) : "revoked";
	});
	await settle();
	assert.equal(followed.reconnectNeeded(), true);

	await signInAs(bob);
	assert.equal(followed.reconnectNeeded(), false);
	assert.equal(followed.reconnect(), false);
	await signInAs(carol);
	assert.deepEqual(starts, [
		{ cookie: ana, confirmed: false },
		{ cookie: bob, confirmed: false },
		{ cookie: carol, confirmed: false },
	]);
	assert.deepEqual(offers, [true, false, true]);
	await followed.stop();
});

test("a confirmation is dropped when the session changes before the start", async () => {
	const { followed, starts, signInAs } = follow(() => "revoked");
	await settle();
	const change = signInAs(bob);
	assert.equal(followed.reconnect(), true);
	await change;
	assert.deepEqual(starts.at(-1), { cookie: bob, confirmed: false });
	assert.equal(followed.reconnectNeeded(), true);
	await followed.stop();
});

test("each failure waits longer, up to a minute, until a connection has lasted", async () => {
	let lasts = 0;
	const { followed, starts, clock, signInAs } = follow(() => {
		clock.now += lasts;
		return "stopped";
	});
	async function nextWait() {
		const before = starts.length;
		const from = clock.now;
		while (starts.length === before) {
			clock.now += 500;
			await signInAs(ana);
		}
		return clock.now - lasts - from;
	}
	await settle();
	const waits: number[] = [];
	for (let i = 0; i < 8; i += 1) {
		waits.push(await nextWait());
	}
	assert.deepEqual(
		waits,
		[1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000],
	);

	lasts = 3_600_000;
	assert.equal(await nextWait(), 60_000);
	lasts = 0;
	assert.equal(await nextWait(), 1000);
	assert.equal(await nextWait(), 2000);
	await followed.stop();
});
