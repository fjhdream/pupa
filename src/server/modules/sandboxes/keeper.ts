import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { EventStream } from "../../event-stream.ts";
import { settledWithin } from "../../settled-within.ts";
import type { MachineRecord } from "../../store.ts";
import { hashToken, newToken } from "../accounts/index.ts";
import type { DurableRunCoordinator } from "../runs/index.ts";
import { machineBundle } from "./bundle.ts";
import {
	type LaunchEnv,
	type LiveSandbox,
	type ModelEnv,
	type RailwaySettings,
	type SandboxDriver,
	SandboxError,
} from "./driver.ts";
import type {
	SandboxFailure,
	SandboxRecord,
	SandboxState,
	SandboxStep,
} from "./rows.ts";
import type { SandboxStore } from "./store.ts";

export interface SandboxConfig {
	railway: RailwaySettings;
	serverUrl: string;
	modelEnv: ModelEnv;
}

export interface SandboxSettings {
	driver: SandboxDriver;
	serverUrl: string;
	modelEnv: ModelEnv;
	idleExitSeconds?: number;
	sweepMs?: number;
	leaseMs?: number;
	settleMs?: number;
	closeWaitMs?: number;
}

export interface SandboxKeeper {
	register(machine: MachineRecord): Promise<void>;
	kick(): void;
}

export interface RunningSandboxKeeper extends SandboxKeeper {
	sweepOnce(): Promise<number>;
	close(): Promise<void>;
}

const maxWakes = 8;
const replaceEveryAttempts = 3;

function backoffMs(attempts: number) {
	return Math.min(60_000, 2_000 * 2 ** attempts);
}

function failureOf(error: unknown, step: SandboxStep): SandboxFailure {
	return error instanceof SandboxError
		? { code: error.code, step: error.step }
		: { code: "unknown", step };
}

function attemptsWithoutConnection(row: SandboxRecord): number {
	if (row.lastError !== null || row.startedAt === null) return row.attempts;
	const seen = row.lastSeenAt === null ? 0 : Date.parse(row.lastSeenAt);
	return seen < Date.parse(row.startedAt) ? row.attempts + 1 : 0;
}

// Replaces at every third attempt, so a wake that fails at one of them leaves
// the next. Attempts that could not open the sandbox say nothing about it.
function isDueForReplacement(row: SandboxRecord, attempts: number): boolean {
	return (
		attempts > 0 &&
		attempts % replaceEveryAttempts === 0 &&
		row.lastError?.step !== "open"
	);
}

function stateOf(row: SandboxRecord): Omit<SandboxState, "retryAt"> {
	const { sandboxId, startedAt, attempts, lastError } = row;
	return { sandboxId, startedAt, attempts, lastError };
}

export function createSandboxKeeper({
	store,
	coordinator,
	wakeups,
	settings,
	log,
	holder,
	now = Date.now,
}: {
	store: SandboxStore;
	coordinator: Pick<
		DurableRunCoordinator,
		"isMachineOnline" | "machineLeaseTtlMs" | "sandboxWakeMs"
	>;
	wakeups: Pick<EventStream, "onControl">;
	settings: SandboxSettings;
	log: Logger;
	holder: string;
	now?: () => number;
}): RunningSandboxKeeper {
	const {
		driver,
		idleExitSeconds = 120,
		sweepMs = 5_000,
		leaseMs = 120_000,
		settleMs = 15_000,
		closeWaitMs = 5_000,
	} = settings;
	const env: LaunchEnv = {
		...settings.modelEnv,
		PUPA_SERVER: settings.serverUrl,
	};
	const quietStillOnlineMs = coordinator.machineLeaseTtlMs;
	function at(afterMs = 0) {
		return new Date(now() + afterMs).toISOString();
	}

	async function destroyQuietly(machineId: MachineId, sandbox: LiveSandbox) {
		try {
			await sandbox.destroy();
			log.info("sandbox.destroyed", { machineId, sandboxId: sandbox.ref });
		} catch (error) {
			log.warn("sandbox.destroy_failed", {
				machineId,
				sandboxId: sandbox.ref,
				...failureOf(error, "destroy"),
			});
		}
	}

	async function provision(
		machineId: MachineId,
	): Promise<LiveSandbox | "lease-lost"> {
		const created = await driver.create();
		log.info("sandbox.created", { machineId, sandboxId: created.ref });
		try {
			const token = newToken.machine();
			await created.writeToken(token);
			const bound = await store.bindSandbox({
				machineId,
				holder,
				sandboxId: created.ref,
				tokenHash: hashToken(token),
			});
			if (bound) return created;
			log.warn("sandbox.lease_lost", { machineId, sandboxId: created.ref });
		} catch (error) {
			await destroyQuietly(machineId, created);
			throw error;
		}
		await destroyQuietly(machineId, created);
		return "lease-lost";
	}

	async function retire(row: SandboxRecord): Promise<SandboxState> {
		const { machineId, sandboxId } = row;
		if (sandboxId !== null) {
			try {
				const found = await driver.open(sandboxId);
				if (found !== "gone") await found.destroy();
				log.info("sandbox.retired", { machineId, sandboxId });
			} catch (error) {
				const failure = failureOf(error, "destroy");
				log.warn("sandbox.destroy_failed", {
					machineId,
					sandboxId,
					...failure,
				});
				const attempts = row.attempts + 1;
				return {
					...stateOf(row),
					attempts,
					retryAt: at(backoffMs(attempts)),
					lastError: failure,
				};
			}
		}
		return { ...stateOf(row), sandboxId: null, retryAt: at(), lastError: null };
	}

	async function wake(
		row: SandboxRecord,
	): Promise<SandboxState | "lease-lost"> {
		const { machineId } = row;
		if (row.revoked) return retire(row);
		if (await coordinator.isMachineOnline(machineId)) {
			return {
				...stateOf(row),
				attempts: 0,
				retryAt: at(quietStillOnlineMs),
				lastError: null,
			};
		}
		let attempts = attemptsWithoutConnection(row);
		if (attempts > row.attempts) {
			log.warn("sandbox.wake_failed", {
				machineId,
				code: "never-connected",
				step: "launch",
				attempts,
			});
		}
		let { sandboxId } = row;
		let step: SandboxStep = "open";
		try {
			let sandbox: LiveSandbox | undefined;
			if (sandboxId !== null) {
				const found = await driver.open(sandboxId);
				if (found === "gone") {
					log.warn("sandbox.gone", { machineId, sandboxId });
				} else if (isDueForReplacement(row, attempts)) {
					log.warn("sandbox.replaced", { machineId, sandboxId, attempts });
					await destroyQuietly(machineId, found);
				} else {
					sandbox = found;
				}
			}
			if (sandbox === undefined) {
				sandboxId = null;
				step = "create";
				const provisioned = await provision(machineId);
				if (provisioned === "lease-lost") return provisioned;
				sandbox = provisioned;
				sandboxId = sandbox.ref;
			}
			step = "launch";
			const outcome = await sandbox.ensureRunning({
				bundle: await machineBundle(),
				idleExitSeconds,
				env,
			});
			log.info("sandbox.launched", { machineId, sandboxId, outcome });
			return {
				sandboxId,
				startedAt: outcome === "started" ? at() : row.startedAt,
				attempts,
				retryAt: at(settleMs),
				lastError: null,
			};
		} catch (error) {
			const failure = failureOf(error, step);
			attempts += 1;
			log.warn("sandbox.wake_failed", { machineId, ...failure, attempts });
			return {
				sandboxId,
				startedAt: row.startedAt,
				attempts,
				retryAt: at(backoffMs(attempts)),
				lastError: failure,
			};
		}
	}

	async function wakeHeld(row: SandboxRecord) {
		const lease = { machineId: row.machineId, holder };
		const renewal = setInterval(() => {
			store
				.renewSandboxLease({ ...lease, leaseUntil: at(leaseMs) })
				.catch(() => {});
		}, leaseMs / 3);
		renewal.unref();
		try {
			const state = await wake(row);
			if (state === "lease-lost") return;
			if (!(await store.settleSandbox({ ...lease, state }))) {
				log.warn("sandbox.lease_lost", { machineId: row.machineId });
			}
		} catch (error) {
			log.error("sandbox.sweep_failed", { machineId: row.machineId, error });
		} finally {
			clearInterval(renewal);
		}
	}

	const waking = new Set<Promise<void>>();
	let claiming: Promise<void> | undefined;
	let isSweepOwed = false;
	let closed = false;

	async function claimAndWake(): Promise<Array<Promise<void>>> {
		const limit = maxWakes - waking.size;
		if (limit <= 0) return [];
		const rows = await store.claimDueSandboxes({
			holder,
			now: at(),
			leaseUntil: at(leaseMs),
			syncsAskedSince: at(-coordinator.sandboxWakeMs),
			limit,
		});
		return rows.map((row) => {
			const wakeOfRow = wakeHeld(row).finally(() => {
				waking.delete(wakeOfRow);
				if (isSweepOwed) sweep();
			});
			waking.add(wakeOfRow);
			return wakeOfRow;
		});
	}

	// Only the claim is single flight. A slow wake holds one of the places and
	// leaves the others to the machines that come after it.
	function sweep() {
		if (closed) return;
		if (claiming !== undefined || waking.size >= maxWakes) {
			isSweepOwed = true;
			return;
		}
		isSweepOwed = false;
		claiming = claimAndWake()
			.then(() => {})
			.catch((error: unknown) => log.error("sandbox.sweep_failed", { error }))
			.finally(() => {
				claiming = undefined;
				if (isSweepOwed) sweep();
			});
	}

	async function sweepOnce() {
		const wakes = await claimAndWake();
		await Promise.all(wakes);
		return wakes.length;
	}

	async function finishWakes() {
		await claiming;
		await Promise.all(waking);
	}

	const timer = setInterval(sweep, sweepMs);
	timer.unref();
	const unsubscribe = wakeups.onControl((signal) => {
		if (signal.kind === "run.wakeup" && signal.hostKind === "machine") sweep();
	});

	return {
		register: (machine) =>
			store.insertSandboxMachine(machine, hashToken(newToken.machine())),
		kick: sweep,
		sweepOnce,
		close: async () => {
			closed = true;
			clearInterval(timer);
			unsubscribe();
			await settledWithin(finishWakes(), closeWaitMs);
		},
	};
}
