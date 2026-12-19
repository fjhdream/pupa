import type { MachineToken } from "../../../../packages/contract/src/machine-api.ts";
import {
	failureAt,
	type LaunchOutcome,
	type LiveSandbox,
	type MachineLaunch,
	type SandboxDriver,
	SandboxError,
} from "./driver.ts";
import { SandboxRef, type SandboxStep } from "./rows.ts";

export interface FakeSandbox {
	readonly ref: SandboxRef;
	readonly token: MachineToken | undefined;
	readonly destroyed: boolean;
	readonly running: boolean;
	readonly launches: readonly LaunchOutcome[];
}

export interface FakeProgram {
	token: MachineToken;
	launch: MachineLaunch;
	signal: AbortSignal;
}

export interface FakeSandboxDriver extends SandboxDriver {
	readonly sandboxes: ReadonlyMap<SandboxRef, FakeSandbox>;
	failNext(step: SandboxStep, times?: number): void;
	hold(step: SandboxStep): { reached: Promise<void>; release(): void };
	vanish(ref: SandboxRef): void;
}

interface Kept {
	ref: SandboxRef;
	token: MachineToken | undefined;
	destroyed: boolean;
	running: boolean;
	launches: LaunchOutcome[];
	stop: AbortController | undefined;
}

export function createFakeSandboxDriver({
	startMachine,
}: {
	startMachine(program: FakeProgram): Promise<void>;
}): FakeSandboxDriver {
	const sandboxes = new Map<SandboxRef, Kept>();
	const failures = new Map<SandboxStep, number>();
	const holds = new Map<SandboxStep, Array<() => Promise<void>>>();
	let made = 0;

	async function enter(step: SandboxStep) {
		await holds.get(step)?.shift()?.();
		const left = failures.get(step) ?? 0;
		if (left > 0) {
			failures.set(step, left - 1);
			throw new SandboxError(failureAt[step], step);
		}
	}

	function end(kept: Kept) {
		kept.destroyed = true;
		kept.stop?.abort();
	}

	function run(kept: Kept, token: MachineToken, launch: MachineLaunch) {
		const stop = new AbortController();
		kept.stop = stop;
		kept.running = true;
		void startMachine({ token, launch, signal: stop.signal })
			.catch(() => {})
			.finally(() => {
				if (kept.stop !== stop) return;
				kept.stop = undefined;
				kept.running = false;
			});
	}

	function live(kept: Kept): LiveSandbox {
		return {
			ref: kept.ref,
			writeToken: async (token) => {
				await enter("token");
				kept.token = token;
			},
			ensureRunning: async (launch) => {
				await enter("launch");
				if (kept.destroyed) throw new SandboxError("gone", "launch");
				if (kept.token === undefined) {
					throw new SandboxError("token-failed", "launch");
				}
				const outcome = kept.running ? "already-running" : "started";
				if (outcome === "started") run(kept, kept.token, launch);
				kept.launches.push(outcome);
				return outcome;
			},
			destroy: async () => {
				await enter("destroy");
				end(kept);
			},
		};
	}

	return {
		sandboxes,
		create: async () => {
			await enter("create");
			made += 1;
			const kept: Kept = {
				ref: SandboxRef.parse(`fake-sandbox-${made}`),
				token: undefined,
				destroyed: false,
				running: false,
				launches: [],
				stop: undefined,
			};
			sandboxes.set(kept.ref, kept);
			return live(kept);
		},
		open: async (ref) => {
			await enter("open");
			const kept = sandboxes.get(ref);
			return kept === undefined || kept.destroyed ? "gone" : live(kept);
		},
		failNext: (step, times = 1) => {
			failures.set(step, (failures.get(step) ?? 0) + times);
		},
		hold: (step) => {
			const reached = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			holds.set(step, [
				...(holds.get(step) ?? []),
				() => {
					reached.resolve();
					return released.promise;
				},
			]);
			return { reached: reached.promise, release: () => released.resolve() };
		},
		vanish: (ref) => {
			const kept = sandboxes.get(ref);
			if (kept !== undefined) end(kept);
		},
	};
}
