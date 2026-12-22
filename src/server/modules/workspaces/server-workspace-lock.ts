import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";

const serverWorkspaceLocks = new Map<string, Promise<void>>();
const heldServerWorkspaceLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export async function withServerWorkspaceLock<T>(
	rootPath: string,
	work: () => Promise<T>,
): Promise<T> {
	const key = resolve(rootPath);
	const held = heldServerWorkspaceLocks.getStore();
	if (held?.has(key)) {
		return await work();
	}
	const previous = serverWorkspaceLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolveGate) => {
		release = resolveGate;
	});
	const tail = previous.then(() => gate);
	serverWorkspaceLocks.set(key, tail);
	await previous;
	const nextHeld = new Set(held);
	nextHeld.add(key);
	try {
		return await heldServerWorkspaceLocks.run(nextHeld, work);
	} finally {
		release();
		if (serverWorkspaceLocks.get(key) === tail) {
			serverWorkspaceLocks.delete(key);
		}
	}
}

export async function tryWithServerWorkspaceLock<T>(
	rootPath: string,
	work: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
	const key = resolve(rootPath);
	const held = heldServerWorkspaceLocks.getStore();
	if (held?.has(key)) {
		return { acquired: true, value: await work() };
	}
	if (serverWorkspaceLocks.has(key)) {
		return { acquired: false };
	}
	let release!: () => void;
	const gate = new Promise<void>((resolveGate) => {
		release = resolveGate;
	});
	serverWorkspaceLocks.set(key, gate);
	const nextHeld = new Set(held);
	nextHeld.add(key);
	try {
		return {
			acquired: true,
			value: await heldServerWorkspaceLocks.run(nextHeld, work),
		};
	} finally {
		release();
		if (serverWorkspaceLocks.get(key) === gate) {
			serverWorkspaceLocks.delete(key);
		}
	}
}
