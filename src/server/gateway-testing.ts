import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
	type AgentMember,
	type EventBody,
	Handle,
	type Message,
} from "../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	type MachineConnectionId,
	type MachineId,
	type MemberId,
	newId,
	type RunId,
	type UserId,
} from "../../packages/contract/src/ids.ts";
import type {
	MachineEvent,
	MachineJob,
} from "../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";
import { Email } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { createLocalEventStream } from "./event-stream.ts";
import {
	createDirectoryObjectStore,
	type ObjectStore,
} from "./modules/images/index.ts";
import { openRooms, type Rooms } from "./modules/rooms/index.ts";
import {
	type CoordinatorRole,
	createDurableRunCoordinator,
	type DurableRunCoordinator,
} from "./modules/runs/index.ts";
import { at, bringTo, type RunState } from "./run-queue-testing.ts";
import { defaultOrgId, type Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";

export async function flushAsync(turns = 16) {
	for (let i = 0; i < turns; i += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

export interface PauseGate {
	readonly reached: Promise<void>;
	readonly hook: () => Promise<void>;
	release(): void;
}

export function createGate(mode: "once" | "persistent" = "once"): PauseGate {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let fired = false;
	return {
		reached: entered.promise,
		hook: async () => {
			if (mode === "once" && fired) return;
			fired = true;
			entered.resolve();
			await released.promise;
		},
		release: () => {
			released.resolve();
		},
	};
}

export interface GateHooks {
	beforeStore?: Partial<Record<keyof Store, () => Promise<void>>>;
	afterStore?: Partial<Record<keyof Store, () => Promise<void>>>;
	beforeWithRoom?: () => Promise<void>;
	afterWithRoom?: () => Promise<void>;
}

export const gateScope = new AsyncLocalStorage<GateHooks>();

export function once(action: () => Promise<unknown>) {
	let isFirst = true;
	return async () => {
		if (!isFirst) return;
		isFirst = false;
		await action();
	};
}

export function wrapStore(rawStore: Store): Store {
	return new Proxy(rawStore, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== "function" || typeof prop !== "string") {
				return value;
			}
			const key = prop as keyof Store;
			return (...args: unknown[]) => {
				const hooks = gateScope.getStore();
				const before = hooks?.beforeStore?.[key];
				const after = hooks?.afterStore?.[key];
				if (before === undefined && after === undefined) {
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				}
				return (async () => {
					if (before !== undefined) await before();
					const result = await (value as (...a: unknown[]) => unknown).apply(
						target,
						args,
					);
					if (after !== undefined) await after();
					return result;
				})();
			};
		},
	});
}

export function wrapRooms(rawRooms: Rooms): Rooms {
	return new Proxy(rawRooms, {
		get(target, prop, receiver) {
			if (prop === "withRoom") {
				return (...args: unknown[]) => {
					const hooks = gateScope.getStore();
					const before = hooks?.beforeWithRoom;
					const after = hooks?.afterWithRoom;
					if (before === undefined && after === undefined) {
						return (target.withRoom as (...a: unknown[]) => unknown)(...args);
					}
					return (async () => {
						if (before !== undefined) await before();
						const result = await (
							target.withRoom as (...a: unknown[]) => Promise<unknown>
						)(...args);
						if (after !== undefined) await after();
						return result;
					})();
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function following<T extends object>(
	target: T,
	calls: Set<Promise<unknown>>,
): T {
	return new Proxy(target, {
		get(of, prop, receiver) {
			const value = Reflect.get(of, prop, receiver);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const result = Reflect.apply(value, of, args);
				if (result instanceof Promise) {
					calls.add(result);
					result
						.catch(() => {})
						.finally(() => {
							calls.delete(result);
						});
				}
				return result;
			};
		},
	});
}

export interface LegacyStreamSpy {
	connection: Parameters<DurableRunCoordinator["connectLegacyStream"]>[3];
	events: MachineEvent[];
	nextJob: Promise<MachineJob>;
	ends: Array<"closed" | "aborted">;
}

export function createLegacyStreamSpy(): LegacyStreamSpy {
	const events: MachineEvent[] = [];
	const ends: LegacyStreamSpy["ends"] = [];
	const jobDeferred = Promise.withResolvers<MachineJob>();
	let gotJob = false;
	return {
		events,
		ends,
		nextJob: jobDeferred.promise,
		connection: {
			send: (event) => {
				events.push(event);
				if (event.kind === "job" && !gotJob) {
					gotJob = true;
					jobDeferred.resolve(event.job);
				}
			},
			close: () => {
				ends.push("closed");
			},
			abort: () => {
				ends.push("aborted");
			},
		},
	};
}

// The first session claimed the run, unless its epoch is 0: then this database
// only adopted it. Times are seconds from now.
export interface Scene extends RunState {
	host: "machine" | "server";
	epoch: 0 | 1;
	holder: Session;
	connected: Session | "none" | "revoked";
	contract: string;
	reported: boolean;
	seen: number;
	machineGrace: number | null;
}

export type Session = "first" | "second";

export const pullContract = String(contractVersion.machine);
export const streamContract = "1.9.0";

export const running: Scene = {
	host: "machine",
	status: "leased",
	cancelled: false,
	dispatched: true,
	rerun: false,
	started: true,
	grace: null,
	lease: 5,
	epoch: 1,
	holder: "first",
	connected: "first",
	contract: pullContract,
	reported: true,
	seen: 0,
	machineGrace: null,
};

type Sessions = Record<Session, MachineConnectionId>;

// Times are seconds from now.
type Changes = () => Promise<{ run: Record<string, unknown>; story: string[] }>;

export interface Staged {
	runId: RunId;
	machineId: MachineId;
	sessions: Sessions;
	changes: Changes;
}

export interface ServerOptions {
	// With a runner the server runs agents, too.
	serverRunner?: AgentRunner;
	role?: CoordinatorRole;
	maxServerConcurrency?: number;
	// Look for runs that no durable row tracks, as a starting server does.
	adoptsRuns?: boolean;
}

export interface GatewayOptions extends ServerOptions {
	// Then only `pass` ends a timeout of the server, too.
	mocksTimeouts?: boolean;
}

export interface Server {
	rooms: Rooms;
	coordinator: DurableRunCoordinator;
	nodeId: string;
}

type RunQueued = Extract<EventBody, { kind: "run.queued" }>["run"];

export interface Mention {
	hasTrigger?: boolean;
	// Without it only the room knows of the run.
	isDelivered?: boolean;
	// A member that is not in the room yet joins it first.
	agentId?: MemberId;
	agent?: Partial<AgentMember["agent"]>;
	run?: Pick<RunQueued, "thinking" | "sync">;
	message?: Partial<Message>;
}

export interface Gateway extends Server {
	store: Store;
	objectStore: ObjectStore;
	dataDir: string;
	ownerId: UserId;
	deliveryId: DeliveryId;
	// The names of the errors that every server of this gateway logged.
	errors: string[];
	stage(scene: Scene): Promise<Staged>;
	queueRun(host: "server" | MachineId, mention?: Mention): Promise<RunId>;
	storyOf(runId: RunId, since?: number): Promise<string[]>;
	// Waits for the run to finish.
	ending(runId: RunId): Promise<string[]>;
	// A second server with the same database, which hears no signal of the first.
	startAnother(options?: ServerOptions): Promise<Server>;
	until(isTrue: () => Promise<boolean> | boolean): Promise<void>;
	// Settles once no server has a call to the store, a room or the object store
	// under way, except for those that the test itself holds. It does not wait for
	// an agent, or for a server that takes a pause between two calls.
	quiet(held?: number): Promise<void>;
	// Moves the clock and lets the timers of every server run.
	pass(seconds: number, held?: number): Promise<void>;
	// `waits` settles once the pull has nothing to return and listens for a wakeup.
	startPull(
		machineId: MachineId,
		connectionId: MachineConnectionId,
		signal: AbortSignal,
		freeSlots?: number,
	): {
		waits: Promise<void>;
		answer: ReturnType<DurableRunCoordinator["pullMachineJobs"]>;
	};
}

export const machineName = "Box";
export const graceSeconds = 10;

export async function whereabouts(
	{ store }: Pick<Gateway, "store">,
	machineId: MachineId,
) {
	const machine = await store.machineState(machineId);
	if (machine === undefined) return "revoked";
	if (machine.connectionId !== null) return "connected";
	return machine.graceUntil === null
		? "gone"
		: `gone until ${secondsFromNow(machine.graceUntil)}`;
}

function secondsFromNow(iso: string) {
	return (Date.parse(iso) - Date.parse(at(0))) / 1000;
}

export async function openGateway(
	t: TestContext,
	{ mocksTimeouts = false, ...options }: GatewayOptions = {},
): Promise<Gateway> {
	// A promise that never settles would let the process end with code 0, and
	// the test would be gone without a word.
	let isOverdue = false;
	const overdue = setTimeout(() => {
		isOverdue = true;
		throw new Error("The test waits for something that does not come.");
	}, 30_000);
	// Taken here, because the timers of a test may be mocked by then.
	const stopWaiting = clearTimeout.bind(undefined, overdue);
	t.mock.timers.enable({
		apis: mocksTimeouts ? ["setInterval", "setTimeout"] : ["setInterval"],
	});
	const dir = mkdtempSync(join(tmpdir(), "pupa-gateway-"));
	const errors: string[] = [];
	const quietLog = createLogger(() => {});
	const log = {
		...quietLog,
		error: (event: string) => {
			errors.push(event);
		},
	};
	const store = await openPostgresStore(await createTestDatabase());
	const listening = new Map<AbortSignal, () => void>();
	const objectStore = createDirectoryObjectStore({
		dataDir: dir,
		sweepIntervalMs: 0,
	});
	let clock = 0;
	function now() {
		return Date.parse(at(clock));
	}
	const graceMs = graceSeconds * 1000;
	const calls = new Set<Promise<unknown>>();
	const closing: Array<() => Promise<void>> = [];

	async function startAnother({
		serverRunner,
		role = serverRunner === undefined ? "control" : "all",
		maxServerConcurrency,
		adoptsRuns = false,
	}: ServerOptions = {}): Promise<Server> {
		const local = createLocalEventStream({ store: following(store, calls) });
		const eventStream: typeof local = {
			...local,
			waitForSignal: (matches, timeoutMs, signal) => {
				const woke = local.waitForSignal(matches, timeoutMs, signal);
				if (signal !== undefined) listening.get(signal)?.();
				return woke;
			},
		};
		const rooms = await openRooms({
			dataDir: dir,
			store: following(store, calls),
			log,
			eventStream,
			graceMs,
			idleEvictMs: 0,
			evictSweepMs: 0,
			reconcileStartup: adoptsRuns ? "untracked" : false,
			now,
		});
		const coordinator = createDurableRunCoordinator({
			store: following(wrapStore(store), calls),
			rooms: following(wrapRooms(rooms), calls),
			eventStream,
			objectStore: following(objectStore, calls),
			runners: { "claude-code": serverRunner ?? (async () => ({ reply: "" })) },
			log,
			dataDir: dir,
			role,
			graceMs,
			maxServerConcurrency,
			now,
		});
		closing.push(async () => {
			await coordinator.shutdown();
			await rooms.close();
			await eventStream.close();
		});
		await coordinator.ready();
		return { rooms, coordinator, nodeId: eventStream.nodeId };
	}

	const { rooms, coordinator, nodeId } = await startAnother(options);
	t.after(async () => {
		await Promise.all(closing.map((close) => close()));
		await objectStore.close();
		await store.close();
		t.mock.timers.reset();
		rmSync(dir, { recursive: true, force: true });
		stopWaiting();
	});

	async function until(isTrue: () => Promise<boolean> | boolean) {
		while (!(await isTrue())) {
			assert.ok(!isOverdue);
			await flushAsync();
		}
	}

	async function quiet(held = 0) {
		let turns = 0;
		await until(() => {
			turns = calls.size <= held ? turns + 1 : 0;
			return turns > 1;
		});
	}

	async function pass(seconds: number, held = 0) {
		clock += seconds;
		t.mock.timers.tick(seconds * 1000);
		await quiet(held);
	}

	const ownerId = newId.user();
	const owner = {
		id: ownerId,
		email: Email.parse("gateway@example.com"),
		displayName: "Owner",
	};
	await store.insertUser({ user: owner, passwordHash: "unused" }, at(-60));
	const created = await rooms.create(
		owner,
		{ title: "Reconnects", brief: "" },
		{ id: defaultOrgId },
	);
	assert.ok(created.ok);
	const deliveryId = created.delivery.id;

	async function queueRun(
		host: "server" | MachineId,
		{
			hasTrigger = true,
			isDelivered = true,
			agentId = newId.member(),
			agent,
			run,
			message,
		}: Mention = {},
	) {
		const runId = newId.run();
		const triggerMessageId = newId.message();
		await rooms.withRoom(deliveryId, async (room) => {
			const { members } = room.state();
			const author = members.find(({ kind }) => kind === "human");
			assert.ok(author);
			const joins: EventBody = {
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse(`agent-${members.length}`),
					displayName: "Claude",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host:
							host === "server"
								? { kind: "server" }
								: { kind: "machine", machineId: host, machineName },
						...agent,
					} as AgentMember["agent"],
				},
			};
			await room.append([
				...(members.some(({ id }) => id === agentId) ? [] : [joins]),
				{
					kind: "message.posted",
					message: {
						id: hasTrigger ? triggerMessageId : newId.message(),
						authorId: author.id,
						body: "Please look",
						mentions: [agentId],
						...message,
					},
				},
				{
					kind: "run.queued",
					run: { id: runId, agentId, triggerMessageId, ...run },
				},
			]);
		});
		if (isDelivered) await coordinator.drainOutboxOnce();
		return runId;
	}

	async function connect(
		id: MachineId,
		connectionId: MachineConnectionId,
		{ contract, reported }: Pick<Scene, "contract" | "reported">,
	) {
		await store.connectMachineSession({
			id,
			connectionId,
			contractVersion: contract,
			at: at(0),
		});
		if (!reported) return;
		const programs = readyReport();
		await store.recordMachinePrograms({
			id,
			connectionId,
			programs,
			at: at(0),
		});
	}

	async function setMachine(id: MachineId, sessions: Sessions, scene: Scene) {
		const { connected, machineGrace, seen } = scene;
		if (connected !== "first" || machineGrace !== null) {
			await store.disconnectMachineSession({
				id,
				connectionId: sessions.first,
				at: at(0),
				graceMs: 0,
			});
			await store.clearMachineGrace(id);
			if (machineGrace !== null) {
				await store.noteMachineGrace(id, at(machineGrace), at(-60));
			}
		}
		if (connected === "revoked") {
			await store.revokeMachine(id, ownerId, at(0));
		} else {
			if (connected !== "none") await connect(id, sessions[connected], scene);
			await store.touchMachine(id, at(seen));
		}
	}

	async function tellRoom(runId: RunId, scene: Scene) {
		await rooms.withRoom(deliveryId, async (room) => {
			if (scene.started) await room.append([{ kind: "run.started", runId }]);
			if (scene.status === "waiting") {
				const deadline = at(scene.grace ?? graceSeconds);
				await room.append([
					{ kind: "run.waiting", runId, since: at(-51), deadline },
				]);
			}
			if (scene.status === "finished") {
				const outcome = { kind: "cancelled" as const };
				await room.append([{ kind: "run.finished", runId, outcome }]);
			}
		});
	}

	async function storyOf(runId: RunId, since = 0) {
		// A failure card is written right after the run settles.
		await flushAsync();
		await rooms.withRoom(deliveryId, (room) =>
			room.transaction(async () => {}),
		);
		const events = await store.eventsAfter(deliveryId, 0);
		return events.slice(since).flatMap((event) => tell(event, runId));
	}

	async function ending(runId: RunId) {
		await until(
			async () => (await store.durableRun(runId))?.status === "finished",
		);
		return storyOf(runId);
	}

	async function follow(runId: RunId, sessions: Sessions): Promise<Changes> {
		const staged = await store.durableRun(runId);
		assert.ok(staged);
		const before = new Map(Object.entries(staged));
		const seen = (await store.eventsAfter(deliveryId, 0)).length;
		function named(value: unknown) {
			if (value === sessions.first) return "first";
			if (value === sessions.second) return "second";
			return typeof value === "string" && !Number.isNaN(Date.parse(value))
				? secondsFromNow(value)
				: value;
		}
		return async () => {
			const story = await storyOf(runId, seen);
			const after = new Map(
				Object.entries((await store.durableRun(runId)) ?? {}),
			);
			// A row that is gone has lost every field.
			const fields = new Set(before.keys()).union(after);
			fields.delete("updatedAt");
			const run = Object.fromEntries(
				[...fields]
					.filter(
						(field) => !isDeepStrictEqual(after.get(field), before.get(field)),
					)
					.map((field) => [field, named(after.get(field))]),
			);
			return { run, story };
		};
	}

	async function stage(scene: Scene): Promise<Staged> {
		const machineId = newId.machine();
		const sessions = {
			first: newId.machineConnection(),
			second: newId.machineConnection(),
		};
		await store.insertMachine(
			{ id: machineId, ownerId, name: machineName, createdAt: at(-60) },
			`hash_${machineId}`,
		);
		await connect(machineId, sessions.first, { ...scene, reported: true });
		const runId = await queueRun(
			scene.host === "server" ? "server" : machineId,
		);
		assert.equal((await store.durableRun(runId))?.status, "queued");
		const isServerRun = scene.host === "server";
		if (scene.epoch === 1) {
			const lease = { nowIso: at(0), leaseExpiresAtIso: at(5) };
			const claimed = isServerRun
				? [await store.claimServerRun("worker-1", at(0), at(5))]
				: await store.claimMachineRuns({
						...lease,
						machineId,
						connectionId: sessions.first,
						readyRunners: ["claude-code"],
						limit: 1,
						onlyRunId: runId,
					});
			assert.deepEqual(
				claimed.map((run) => run?.id),
				[runId],
			);
		}
		const claimer = isServerRun ? "worker-1" : sessions[scene.holder];
		const adopter = scene.started ? "adopted" : undefined;
		const holder = scene.epoch === 1 ? claimer : adopter;
		await bringTo(store, runId, scene, { epoch: scene.epoch, holder });
		await tellRoom(runId, scene);
		await setMachine(machineId, sessions, scene);

		return {
			runId,
			machineId,
			sessions,
			changes: await follow(runId, sessions),
		};
	}

	function startPull(
		machineId: MachineId,
		connectionId: MachineConnectionId,
		signal: AbortSignal,
		freeSlots = 0,
	) {
		const waits = Promise.withResolvers<void>();
		listening.set(signal, waits.resolve);
		const answer = coordinator.pullMachineJobs(
			machineId,
			machineName,
			{ connectionId, freeSlots, waitMs: 60_000 },
			{ signal },
		);
		return { waits: waits.promise, answer };
	}

	// Work left from the start would take a run before the hooks of a test apply.
	await quiet();
	return {
		store,
		objectStore,
		dataDir: dir,
		rooms,
		coordinator,
		nodeId,
		ownerId,
		deliveryId,
		errors,
		stage,
		queueRun,
		storyOf,
		ending,
		startAnother,
		until,
		quiet,
		pass,
		startPull,
	};
}

export interface Outcome<Answer> {
	answer: Answer;
	run?: Record<string, unknown>;
	story?: string[];
}

// All rows are staged before the first call, one by one, because a worker takes
// whichever server run is oldest.
export async function checkRows<Answer>(
	{ stage }: Pick<Gateway, "stage">,
	base: Scene,
	rows: Array<[Partial<Scene>, Outcome<Answer>]>,
	call: (staged: Staged) => Promise<Answer>,
) {
	const scenes: Staged[] = [];
	for (const [differs] of rows) {
		scenes.push(await stage({ ...base, ...differs }));
	}
	const answers = await Promise.all(scenes.map(call));
	const outcomes = await Promise.all(
		rows.map(async ([differs], index) => ({
			differs,
			answer: answers[index],
			...(await scenes[index]?.changes()),
		})),
	);
	assert.deepEqual(
		outcomes,
		rows.map(([differs, expected]) => ({
			differs,
			run: {},
			story: [],
			...expected,
		})),
	);
}

export type Moment = "in the room" | keyof Store;

export function interrupted<T>(
	where: Moment,
	meanwhile: () => Promise<unknown>,
	call: () => Promise<T>,
) {
	const hook = once(meanwhile);
	return gateScope.run(
		where === "in the room"
			? { beforeWithRoom: hook }
			: { beforeStore: { [where]: hook } },
		call,
	);
}

type RoomEvent = Awaited<ReturnType<Store["eventsAfter"]>>[number];

function tell(event: RoomEvent, runId: RunId): string[] {
	if (event.kind === "recovery.failed") {
		return event.runIds.includes(runId) ? [`card: ${event.cause}`] : [];
	}
	if (!("runId" in event) || event.runId !== runId) return [];
	switch (event.kind) {
		case "run.waiting": {
			const [since, until] = [event.since, event.deadline].map(secondsFromNow);
			return [`waits from ${since} to ${until}`];
		}
		case "run.resumed":
			return [
				`resumes after ${event.interruptedMs / 1000}${event.reran ? ", from the start" : ""}`,
			];
		case "run.finished":
			return [
				event.outcome.kind === "failed"
					? `failed: ${event.outcome.failure.reason}`
					: event.outcome.kind,
			];
		case "run.progress":
			return [`step: ${event.step.kind}`];
		default:
			return [event.kind];
	}
}
