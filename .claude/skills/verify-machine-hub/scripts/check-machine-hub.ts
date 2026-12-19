import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Handle } from "../../../../packages/contract/src/events.ts";
import {
	type MachineConnectionId,
	type MachineId,
	type MemberId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	MachineEvent,
	MachineJob,
	MachineProgramsReport,
} from "../../../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	contractVersion,
	version,
} from "../../../../packages/contract/src/version.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../src/runtime/log.ts";
import { createLocalEventStream } from "../../../../src/server/event-stream.ts";
import { createDirectoryObjectStore } from "../../../../src/server/modules/images/object-store.ts";
import {
	openRooms,
	type Rooms,
} from "../../../../src/server/modules/rooms/rooms.ts";
import {
	createDurableRunCoordinator,
	type DurableRunCoordinator,
} from "../../../../src/server/modules/runs/durable-runs.ts";
import { defaultOrgId, type Store } from "../../../../src/server/store.ts";
import { openPostgresStore } from "../../../../src/server/store-postgres.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../../../../src/server/test-postgres.ts";

const execFileAsync = promisify(execFile);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const skillDir = resolve(scriptDir, "..");
const repoRoot = resolve(skillDir, "../../..");
const specFile = join(skillDir, "DurableRunCoordinator.tla");

export const syncCommit = "9b0445ee6be3aa238f79de068570236583b34970";
export const coveredPaths = [
	"src/server/modules/runs/durable-runs.ts",
	"src/server/full-restart.ts",
	"src/server/store.ts",
	"src/server/modules/runs/store.ts",
	"src/server/modules/runs/rows.ts",
	"src/server/modules/rooms/room.ts",
	"src/server/modules/rooms/rooms.ts",
	"src/server/app.ts",
	"src/server/machine-auth.ts",
	"src/server/modules/runs/routes/machines.ts",
	"src/server/modules/rooms/routes/deliveries.ts",
] as const;

const tlcTool =
	"http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar,checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88]@1.7.4";
const javaTool = "java@temurin-25";

export const invariants = [
	{
		name: "ValidLeaseOwnership",
		promise:
			"Every leased run has a live holder and bounded lease, and a stale disconnect never overwrites a newer connection's active run.",
		harm: "A dead disconnect strands or kills the replacement connection's healthy run on grace expiry.",
	},
	{
		name: "NoDuplicateOrUnauthorizedDispatch",
		promise:
			"Each durable run is dispatched at most once. An omitted dispatch cannot be retried automatically. A started but undispatched run may restart once. No dispatch follows a claim by the same connection, cancellation or revocation.",
		harm: "Two agent copies run concurrently in one workspace (spending credits twice and corrupting files), a lost run loops full restarts forever, or a cancelled/revoked run executes anyway.",
	},
	{
		name: "FencedZombieWrite",
		promise:
			"A stale connection cannot settle a missing job after replacement. Old epochs cannot renew leases, record steps or settle a new attempt.",
		harm: "A zombie machine process overwrites or terminates a newer rerun with stale steps or a stale answer.",
	},
	{
		name: "NoDroppedLiveResult",
		promise:
			"While a dispatched run on the current lease_epoch has neither finished, been cancelled, been marked for rerun, nor had its machine revoked, finishMachineRun never rejects its result POST with 404.",
		harm: "Replying 404 makes the machine discard a completed agent reply and forces a rerun from scratch.",
	},
	{
		name: "TerminalAndCancelHonored",
		promise:
			"Once finished, a run never appends post-finish room recovery events; and once cancel_requested is committed before settlement, the run never settles as replied or failed (only cancelled).",
		harm: "A cancelled run lands a reply, mutates shared context, or shows a failure/recovery card instead of cancelled; or post-finish events pollute the timeline.",
	},
	{
		name: "NoStrandedRun",
		promise:
			"Every unfinished run has a bounded exit path: leased runs have lease_expires_at and are not pinned undelivered by an open pull, waiting runs have grace_deadline and are not left un-rerunnable on a ready connection, and settling runs have grace_deadline or lease_expires_at.",
		harm: "The run stays stuck forever and blocks every later @mention of that agent via per-agent FIFO ordering.",
	},
] as const;

export type InvariantName = (typeof invariants)[number]["name"];

type ActionName =
	| "EnqueueRun"
	| "OutboxDrainBegin"
	| "OutboxDrainFinish"
	| "AdoptStarted"
	| "PullRegisterBegin"
	| "PullHeartbeatBegin"
	| "HeartbeatApply"
	| "HeartbeatAppendResumed"
	| "LegacyConnect"
	| "LegacyClaimBegin"
	| "LegacyReportProgramsBegin"
	| "LegacyTouch"
	| "ClosePull"
	| "PullClaim"
	| "PullBuildStart"
	| "PullStopRepeatedRestart"
	| "PullDispatch"
	| "PullAbortBeforeDispatch"
	| "PullAbortAfterDispatch"
	| "PullNoteRestart"
	| "DisconnectBegin"
	| "DisconnectApply"
	| "JobExitsOnMachine"
	| "RecordSteps"
	| "FinishBegin"
	| "FinishApply"
	| "TickLeaseTtl"
	| "TickRunGrace"
	| "TickGrace"
	| "ReconcileBegin"
	| "ReconcileApply"
	| "CancelRunBegin"
	| "CancelRunSettle"
	| "RevokeMachine";

type TlcStateVars = {
	mMode: "pull" | "legacy";
	mWakeable: boolean;
	nextConn: number;
	mConn: number;
	mProg: "none" | "ready" | "not_ready";
	mRevoked: boolean;
	openPullConn: number;
	outboxState: string;
	rStatus: string;
	rHolder: number;
	rEpoch: number;
	rGraceSet: boolean;
	rGraceExpired: boolean;
	rStaleGrace: boolean;
	rCancelReq: boolean;
	rStarted: boolean;
	rDispatched: boolean;
	rReranPending: boolean;
	rFullRestarts: number;
	roomHasReranNote: boolean;
	pullPhase: string;
	pullConn: number;
	notePhase: string;
	noteConn: number;
	noteEpoch: number;
	hbPhase: string;
	hbConn: number;
	hbRepEpoch: number;
	discPhase: string;
	discConn: number;
	finPhase: string;
	finConn: number;
	finEpoch: number;
	cancelPhase: string;
	sweepPhase: string;
	connHasJob: readonly ("none" | "alive" | "exited")[];
	connJobEpoch: readonly number[];
	fullRestarts: number;
	violation: string;
};

type TraceStep = {
	action: ActionName;
	from: TlcStateVars;
	to: TlcStateVars;
};

const usage = `Usage: node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts [--only <Invariant>] [--json] [--help]

Checks Pupa's DurableRunCoordinator remote-machine concurrency invariants
(src/server/modules/runs/durable-runs.ts + src/server/modules/runs/store.ts):
  1. Checks git diff from sync commit ${syncCommit.slice(0, 7)} on covered files.
  2. Model-checks DurableRunCoordinator.tla with pinned TLC 1.7.4 across all 6 invariants.
  3. Replays every TLC counterexample and curated regression traces directly against
     the real createDurableRunCoordinator + openPostgresStore + openRooms.
`;

const silentLog: Logger = {
	info: () => {},
	warn: () => {},
	error: () => {},
};

const runCmd = async (
	file: string,
	args: readonly string[],
	cwd = repoRoot,
): Promise<{ code: number; stdout: string; stderr: string }> => {
	try {
		const { stdout, stderr } = await execFileAsync(file, [...args], {
			cwd,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		return { code: 0, stdout, stderr };
	} catch (error) {
		const failed = error as {
			code?: number | string;
			stdout?: string;
			stderr?: string;
			message?: string;
		};
		return {
			code: typeof failed.code === "number" ? failed.code : 1,
			stdout: failed.stdout ?? "",
			stderr: failed.stderr ?? failed.message ?? "",
		};
	}
};

const resolveTlc = async (): Promise<{ java: string; jar: string }> => {
	if (process.env.TLA2TOOLS) {
		return {
			java: process.env.JAVA || "java",
			jar: process.env.TLA2TOOLS,
		};
	}
	const query = async () =>
		Promise.all([
			runCmd("mise", ["where", tlcTool]),
			runCmd("mise", ["which", "java", "--tool", javaTool]),
		]);
	let [tlcWhere, javaWhich] = await query();
	if (tlcWhere.code !== 0 || javaWhich.code !== 0) {
		const install = await runCmd("mise", ["install", javaTool, tlcTool]);
		if (install.code !== 0) {
			throw new Error(
				`Failed to resolve TLC 1.7.4 via mise: ${install.stderr.trim()}\nInstall mise (brew install mise) or set JAVA and TLA2TOOLS.`,
			);
		}
		[tlcWhere, javaWhich] = await query();
	}
	return {
		java: process.env.JAVA || javaWhich.stdout.trim(),
		jar: join(tlcWhere.stdout.trim(), "tla2tools.jar"),
	};
};

type TlcVerdict =
	| { ok: true; distinctStates: number }
	| {
			ok: false;
			broken: InvariantName;
			steps: TraceStep[];
			distinctStates: number;
	  };

const parseStringVar = (block: string, name: string, fallback = "none") =>
	block.match(new RegExp(`/\\\\ ${name} = "([^"]*)"`))?.[1] ?? fallback;

const parseBoolVar = (block: string, name: string) =>
	block.match(new RegExp(`/\\\\ ${name} = (TRUE|FALSE)`))?.[1] === "TRUE";

const parseIntVar = (block: string, name: string) => {
	const raw = block.match(new RegExp(`/\\\\ ${name} = (-?\\d+)`))?.[1];
	return raw === undefined ? 0 : Number(raw);
};

const parseTupleStrings = (block: string, name: string) => {
	const raw = block.match(new RegExp(`/\\\\ ${name} = <<([^>]*)>>`))?.[1];
	if (raw === undefined) return ["none", "none"] as const;
	return [...raw.matchAll(/"([^"]*)"/g)].map(
		(m) => (m[1] ?? "none") as "none" | "alive" | "exited",
	);
};

const parseTupleInts = (block: string, name: string) => {
	const raw = block.match(new RegExp(`/\\\\ ${name} = <<([^>]*)>>`))?.[1];
	if (raw === undefined) return [0, 0];
	return raw
		.split(",")
		.map((part) => Number(part.trim()))
		.filter((n) => !Number.isNaN(n));
};

const parseStateBlock = (block: string): TlcStateVars => ({
	mMode: parseStringVar(block, "mMode", "pull") as "pull" | "legacy",
	mWakeable: parseBoolVar(block, "mWakeable"),
	nextConn: parseIntVar(block, "nextConn"),
	mConn: parseIntVar(block, "mConn"),
	mProg: parseStringVar(block, "mProg", "none") as
		| "none"
		| "ready"
		| "not_ready",
	mRevoked: parseBoolVar(block, "mRevoked"),
	openPullConn: parseIntVar(block, "openPullConn"),
	outboxState: parseStringVar(block, "outboxState"),
	rStatus: parseStringVar(block, "rStatus"),
	rHolder: parseIntVar(block, "rHolder"),
	rEpoch: parseIntVar(block, "rEpoch"),
	rGraceSet: parseBoolVar(block, "rGraceSet"),
	rGraceExpired: parseBoolVar(block, "rGraceExpired"),
	rStaleGrace: parseBoolVar(block, "rStaleGrace"),
	rCancelReq: parseBoolVar(block, "rCancelReq"),
	rStarted: parseBoolVar(block, "rStarted"),
	rDispatched: parseBoolVar(block, "rDispatched"),
	rReranPending: parseBoolVar(block, "rReranPending"),
	rFullRestarts: parseIntVar(block, "rFullRestarts"),
	roomHasReranNote: parseBoolVar(block, "roomHasReranNote"),
	pullPhase: parseStringVar(block, "pullPhase"),
	pullConn: parseIntVar(block, "pullConn"),
	notePhase: parseStringVar(block, "notePhase"),
	noteConn: parseIntVar(block, "noteConn"),
	noteEpoch: parseIntVar(block, "noteEpoch"),
	hbPhase: parseStringVar(block, "hbPhase"),
	hbConn: parseIntVar(block, "hbConn"),
	hbRepEpoch: parseIntVar(block, "hbRepEpoch"),
	discPhase: parseStringVar(block, "discPhase"),
	discConn: parseIntVar(block, "discConn"),
	finPhase: parseStringVar(block, "finPhase"),
	finConn: parseIntVar(block, "finConn"),
	finEpoch: parseIntVar(block, "finEpoch"),
	cancelPhase: parseStringVar(block, "cancelPhase"),
	sweepPhase: parseStringVar(block, "sweepPhase"),
	connHasJob: parseTupleStrings(block, "connHasJob"),
	connJobEpoch: parseTupleInts(block, "connJobEpoch"),
	fullRestarts: parseIntVar(block, "fullRestarts"),
	violation: parseStringVar(block, "violation"),
});

const parseTlcTrace = (stdout: string): TraceStep[] => {
	const chunks = stdout.split(/^State \d+: /m).slice(1);
	const states: { action: string; vars: TlcStateVars }[] = [];
	for (const chunk of chunks) {
		const headerEnd = chunk.indexOf("\n");
		const header = headerEnd === -1 ? chunk : chunk.slice(0, headerEnd);
		const body = headerEnd === -1 ? "" : chunk.slice(headerEnd + 1);
		const actionMatch = header.match(/^<(\w+)/);
		const action = actionMatch?.[1] ?? "Initial";
		states.push({ action, vars: parseStateBlock(body) });
	}
	const steps: TraceStep[] = [];
	for (let i = 1; i < states.length; i += 1) {
		const prev = states[i - 1];
		const curr = states[i];
		if (prev === undefined || curr === undefined || curr.action === "Done") {
			continue;
		}
		steps.push({
			action: curr.action as ActionName,
			from: prev.vars,
			to: curr.vars,
		});
	}
	return steps;
};

const runTlcOnce = async (
	java: string,
	jar: string,
	activeInvariants: readonly InvariantName[],
): Promise<TlcVerdict> => {
	const workDir = mkdtempSync(join(tmpdir(), "pupa-durable-coord-tlc-"));
	try {
		copyFileSync(specFile, join(workDir, "DurableRunCoordinator.tla"));
		const cfg = [
			"INIT Init",
			"NEXT Next",
			"CONSTANT MaxConn = 2",
			"CONSTANT MaxEpoch = 2",
			"CONSTANT MaxInflight = 2",
			...activeInvariants.map((inv) => `INVARIANT ${inv}`),
			"",
		].join("\n");
		writeFileSync(join(workDir, "DurableRunCoordinator.cfg"), cfg);
		const res = await runCmd(
			java,
			[
				"-XX:+UseParallelGC",
				"-cp",
				jar,
				"tlc2.TLC",
				"-workers",
				"1",
				"-fp",
				"0",
				"-cleanup",
				"-config",
				"DurableRunCoordinator.cfg",
				"DurableRunCoordinator.tla",
			],
			workDir,
		);
		const combined = `${res.stdout}\n${res.stderr}`;
		const stateMatches = [
			...combined.matchAll(/([\d,]+) distinct states found/g),
		];
		const lastStatesRaw = stateMatches.at(-1)?.[1]?.replaceAll(",", "");
		const distinctStates = lastStatesRaw ? Number(lastStatesRaw) : 0;
		const violated = combined.match(/^Error: Invariant (\w+) is violated\./m);
		if (violated?.[1] !== undefined) {
			return {
				ok: false,
				broken: violated[1] as InvariantName,
				steps: parseTlcTrace(combined),
				distinctStates,
			};
		}
		if (res.code !== 0) {
			throw new Error(`TLC exited with code ${res.code}:\n${combined.trim()}`);
		}
		return {
			ok: true,
			distinctStates,
		};
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
};

const unreadyReport = (): MachineProgramsReport["programs"] => ({
	...readyReport(),
	"claude-code": {
		installed: false,
		loggedIn: false,
		hint: "Claude Code is not installed.",
	},
});

const programsFor = (
	prog: "none" | "ready" | "not_ready",
): MachineProgramsReport["programs"] | undefined =>
	prog === "ready"
		? readyReport()
		: prog === "not_ready"
			? unreadyReport()
			: undefined;

const flushAsync = async (turns = 16) => {
	for (let i = 0; i < turns; i += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
};

type PauseGate = {
	reached: Promise<void>;
	markReached: () => void;
	release: () => void;
	wait: Promise<void>;
	hit: boolean;
	released: boolean;
};

const newGate = (): PauseGate => {
	const r = Promise.withResolvers<void>();
	const w = Promise.withResolvers<void>();
	const gate: PauseGate = {
		reached: r.promise,
		markReached: () => {
			gate.hit = true;
			r.resolve();
		},
		release: () => {
			gate.released = true;
			w.resolve();
		},
		wait: w.promise,
		hit: false,
		released: false,
	};
	return gate;
};

type ScopeKind = "outbox" | "hb" | "pull" | "disc" | "fin" | "cancel" | "sweep";

type ScopeContext = {
	kind: ScopeKind;
	preGate?: PauseGate;
	postGate?: PauseGate;
	noteGate?: PauseGate;
	legacyPumpClaimGate?: PauseGate;
};

const gateScope = new AsyncLocalStorage<ScopeContext>();

const wrapStoreWithGates = (rawStore: Store): Store =>
	new Proxy(rawStore, {
		get(target, prop, receiver) {
			if (
				prop === "renewDurableRunLease" ||
				prop === "releaseDroppedMachineRun" ||
				prop === "settleDurableRun"
			) {
				return async (...args: unknown[]) => {
					const ctx = gateScope.getStore();
					if (
						ctx !== undefined &&
						ctx.preGate !== undefined &&
						!ctx.preGate.hit &&
						(ctx.kind === "hb" ||
							ctx.kind === "disc" ||
							ctx.kind === "outbox" ||
							ctx.kind === "sweep")
					) {
						ctx.preGate.markReached();
						await ctx.preGate.wait;
					}
					const fn = target[prop] as (...a: unknown[]) => Promise<unknown>;
					return fn.apply(target, args);
				};
			}
			if (prop === "claimMachineRuns") {
				return async (...args: unknown[]) => {
					const ctx = gateScope.getStore();
					if (
						ctx !== undefined &&
						ctx.legacyPumpClaimGate !== undefined &&
						!ctx.legacyPumpClaimGate.released
					) {
						ctx.legacyPumpClaimGate.markReached();
						await ctx.legacyPumpClaimGate.wait;
					}
					const fn = target[prop] as (...a: unknown[]) => Promise<unknown>;
					return fn.apply(target, args);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

const wrapRoomsWithGates = (rawRooms: Rooms): Rooms =>
	new Proxy(rawRooms, {
		get(target, prop, receiver) {
			if (prop === "withRoom") {
				return async (...args: unknown[]) => {
					const ctx = gateScope.getStore();
					const stack = ctx?.kind === "pull" ? (new Error().stack ?? "") : "";
					const isBuildStart = stack.includes("buildMachineJobForRun");
					const isNoteRestart = stack.includes("noteDispatchedRestart");
					if (
						ctx !== undefined &&
						ctx.preGate !== undefined &&
						!ctx.preGate.hit
					) {
						if (
							(ctx.kind === "pull" && isBuildStart) ||
							ctx.kind === "fin" ||
							ctx.kind === "cancel" ||
							ctx.kind === "outbox" ||
							ctx.kind === "sweep" ||
							ctx.kind === "hb" ||
							ctx.kind === "disc"
						) {
							ctx.preGate.markReached();
							await ctx.preGate.wait;
						}
					} else if (
						ctx !== undefined &&
						ctx.noteGate !== undefined &&
						!ctx.noteGate.hit &&
						ctx.kind === "pull" &&
						isNoteRestart
					) {
						ctx.noteGate.markReached();
						await ctx.noteGate.wait;
					}
					const result = await (
						target.withRoom as (...a: unknown[]) => Promise<unknown>
					)(...args);
					if (
						ctx !== undefined &&
						ctx.postGate !== undefined &&
						!ctx.postGate.hit &&
						ctx.kind === "pull" &&
						isBuildStart
					) {
						ctx.postGate.markReached();
						await ctx.postGate.wait;
					}
					return result;
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

type ConnRecord = {
	index: number;
	id: MachineConnectionId;
	claimed: boolean;
	legacyDisconnect?: () => Promise<void>;
	legacyEvents: MachineEvent[];
	openPullAbort?: AbortController;
	openPullPromise?: Promise<unknown>;
};

const replayTraceOnRealCode = async (
	steps: readonly TraceStep[],
): Promise<{ broken: Set<InvariantName>; summary: string }> => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-durable-replay-"));
	const graceMs = 10_000;
	const wakeable = steps[0]?.from.mWakeable === true;
	let clock = Date.parse("2026-12-03T00:00:00.000Z");

	const rawStore = await openPostgresStore(await createTestDatabase());
	const store = wrapStoreWithGates(rawStore);
	const eventStream = createLocalEventStream({ store: rawStore });
	const objectStore = createDirectoryObjectStore({ dataDir: dir });

	const makeRoomsAndCoord = async (reconcileStartup: boolean) => {
		const rawRooms = await openRooms({
			dataDir: dir,
			store: rawStore,
			log: silentLog,
			eventStream,
			holderId: "replay_gateway",
			graceMs,
			idleEvictMs: 0,
			evictSweepMs: 0,
			reconcileStartup,
			now: () => clock,
		});
		const rooms = wrapRoomsWithGates(rawRooms);
		const coordinator = createDurableRunCoordinator({
			store,
			rooms,
			eventStream,
			objectStore,
			runners: { "claude-code": async () => ({ reply: "unused" }) },
			log: silentLog,
			role: "control",
			graceMs,
			sandboxWakeMs: wakeable ? graceMs : 0,
			heartbeatMs: 25_000,
			now: () => clock,
		});
		await coordinator.ready();
		return { rawRooms, rooms, coordinator };
	};

	const user: User = {
		id: newId.user(),
		email: Email.parse("verify@example.com"),
		displayName: "Verifier",
	};
	await rawStore.insertUser(
		{ user, passwordHash: "unused" },
		new Date(clock).toISOString(),
	);
	const machineId: MachineId = newId.machine();
	const machineName = wakeable ? "云端沙箱" : "Verify-Box";
	const machine = {
		id: machineId,
		ownerId: user.id,
		name: machineName,
		createdAt: new Date(clock).toISOString(),
	};
	if (wakeable) {
		await rawStore.insertSandboxMachine(machine, `hash_${machineId}`);
	} else {
		await rawStore.insertMachine(machine, `hash_${machineId}`);
	}

	let { rawRooms, coordinator } = await makeRoomsAndCoord(false);
	const created = await rawRooms.create(
		user,
		{
			title: "Verification delivery",
			brief: "",
		},
		{ id: defaultOrgId },
	);
	if (!created.ok) throw new Error("Failed to create verification delivery");
	const deliveryId = created.delivery.id;
	const agentId: MemberId = newId.member();
	const msgId = newId.message();
	const runId: RunId = newId.run();
	await rawRooms.withRoom(deliveryId, async (room) => {
		await room.append([
			{
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse("claude"),
					displayName: "Claude",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: {
							kind: "machine",
							machineId,
							machineName,
							...(wakeable ? { sandbox: true as const } : {}),
						},
					},
				},
			},
		]);
	});

	const broken = new Set<InvariantName>();
	const conns = new Map<number, ConnRecord>();
	const connJobState = new Map<
		number,
		{ phase: "alive" | "exited"; epoch: number }
	>();

	let dispatchCount = 0;
	let fullRestartDispatchCount = 0;
	let sawCancelRequested = false;
	let sawFinished = false;
	let dispatchedRestartWithGrace = false;
	let lastDispatchedRunEpoch = 0;

	const inflight: {
		outbox?: { gate: PauseGate; promise: Promise<unknown> };
		hb?: {
			ctx: ScopeContext;
			preGate: PauseGate;
			resumedGate?: PauseGate;
			connIndex: number;
			phase: string;
			promise: Promise<unknown>;
		};
		pull?: {
			ctx: ScopeContext;
			preGate: PauseGate;
			postGate: PauseGate;
			connIndex: number;
			wasStarted: boolean;
			abort: AbortController;
			promise: Promise<unknown>;
		};
		note?: {
			gate: PauseGate;
			connIndex: number;
			mode: "pull" | "legacy";
			abort: AbortController;
			promise: Promise<unknown>;
		};
		legacyPump?: {
			ctx: ScopeContext;
			claimGate: PauseGate;
			connIndex: number;
		};
		disc?: {
			gate: PauseGate;
			connIndex: number;
			promise: Promise<unknown>;
		};
		fin?: {
			gate: PauseGate;
			connIndex: number;
			origEpoch: number;
			sentEpoch: number | undefined;
			promise: Promise<boolean>;
		};
		cancel?: { gate: PauseGate; promise: Promise<unknown> };
		sweep?: { gate: PauseGate; promise: Promise<unknown> };
	} = {};

	const allBackground = new Set<Promise<unknown>>();
	const track = <T>(p: Promise<T>): Promise<T> => {
		const wrapped = p.catch(() => undefined);
		allBackground.add(wrapped);
		return p;
	};

	const ensureConn = (idx: number): ConnRecord => {
		let rec = conns.get(idx);
		if (rec === undefined) {
			rec = {
				index: idx,
				id: newId.machineConnection(),
				claimed: false,
				legacyEvents: [],
			};
			conns.set(idx, rec);
		}
		return rec;
	};

	const openBackgroundPull = (rec: ConnRecord) => {
		rec.openPullAbort?.abort();
		const abort = new AbortController();
		rec.openPullAbort = abort;
		rec.openPullPromise = track(
			coordinator.pullMachineJobs(
				machineId,
				machineName,
				{ connectionId: rec.id, freeSlots: 0, waitMs: 60_000 },
				{ signal: abort.signal },
			),
		);
	};

	const checkDbInvariants = async (mMode: "pull" | "legacy") => {
		const run = await rawStore.durableRun(runId);
		const mState = await rawStore.machineState(machineId);
		if (run !== undefined) {
			if (run.reranPending && run.dispatchedAt !== null) {
				broken.add("NoDuplicateOrUnauthorizedDispatch");
			}
			if (run.cancelRequested && run.status !== "finished") {
				sawCancelRequested = true;
			}
			if (run.status === "finished") {
				sawFinished = true;
			} else if (sawFinished) {
				broken.add("TerminalAndCancelHonored");
			}
			if (run.status === "leased") {
				const validHolder =
					run.leaseHolder !== null &&
					run.leaseHolder !== "adopted" &&
					run.leaseExpiresAt !== null;
				if (!validHolder) broken.add("ValidLeaseOwnership");
				if (run.leaseExpiresAt === null) broken.add("NoStrandedRun");
			}
			if (run.status === "waiting" && run.graceDeadline === null) {
				broken.add("NoStrandedRun");
			}
			if (
				run.status === "settling" &&
				run.graceDeadline === null &&
				run.leaseExpiresAt === null
			) {
				broken.add("NoStrandedRun");
			}
			if (
				mMode === "pull" &&
				run.status === "leased" &&
				inflight.pull === undefined &&
				inflight.note === undefined &&
				run.startedAt !== null &&
				run.dispatchedAt === null &&
				mState?.connectionId === run.leaseHolder
			) {
				const holderRec = [...conns.values()].find(
					(c) => c.id === run.leaseHolder,
				);
				if (
					holderRec !== undefined &&
					!connJobState.has(holderRec.index) &&
					holderRec.openPullAbort !== undefined &&
					!holderRec.openPullAbort.signal.aborted
				) {
					broken.add("NoStrandedRun");
				}
			}
			if (
				run.status === "waiting" &&
				run.startedAt !== null &&
				!run.reranPending &&
				mState !== undefined &&
				mState.connectionId !== null &&
				mState.programs?.["claude-code"].installed &&
				mState.programs["claude-code"].loggedIn &&
				mState.connectionId === run.leaseHolder &&
				inflight.hb === undefined &&
				inflight.disc === undefined
			) {
				const holderRec = [...conns.values()].find(
					(c) => c.id === mState.connectionId,
				);
				if (
					mMode === "legacy" ||
					(holderRec !== undefined && !connJobState.has(holderRec.index))
				) {
					broken.add("NoStrandedRun");
				}
			}
		}

		const events = await rawStore.eventsAfter(deliveryId, 0);
		let finishedIndex = -1;
		let reranResumedCount = 0;
		for (let i = 0; i < events.length; i += 1) {
			const ev = events[i];
			if (ev === undefined) continue;
			if (ev.kind === "run.resumed" && ev.runId === runId && ev.reran) {
				reranResumedCount += 1;
			}
			if (ev.kind === "run.finished" && ev.runId === runId) {
				if (finishedIndex === -1) {
					finishedIndex = i;
					if (sawCancelRequested && ev.outcome.kind !== "cancelled") {
						broken.add("TerminalAndCancelHonored");
					}
				} else {
					broken.add("TerminalAndCancelHonored");
				}
			} else if (
				finishedIndex !== -1 &&
				"runId" in ev &&
				ev.runId === runId &&
				(ev.kind === "run.recovering" ||
					ev.kind === "run.resumed" ||
					ev.kind === "run.started" ||
					ev.kind === "run.waiting")
			) {
				broken.add("TerminalAndCancelHonored");
			}
		}

		if (
			dispatchCount > 1 ||
			fullRestartDispatchCount > 1 ||
			reranResumedCount > 1
		) {
			broken.add("NoDuplicateOrUnauthorizedDispatch");
		}
	};

	const mode: "pull" | "legacy" = steps[0]?.from.mMode ?? "pull";
	const hasTickRunGrace = steps.some((s) => s.action === "TickRunGrace");

	try {
		for (const step of steps) {
			const { action, from, to } = step;
			switch (action) {
				case "EnqueueRun": {
					await rawRooms.withRoom(deliveryId, async (room) => {
						const owner = room.state().members.find((m) => m.kind === "human");
						if (owner === undefined) throw new Error("missing owner");
						await room.append([
							{
								kind: "message.posted",
								message: {
									id: msgId,
									authorId: owner.id,
									body: "@claude do task",
									mentions: [agentId],
								},
							},
							{
								kind: "run.queued",
								run: { id: runId, agentId, triggerMessageId: msgId },
							},
						]);
					});
					break;
				}
				case "AdoptStarted": {
					const startedIso = new Date(clock).toISOString();
					await rawStore.touchMachine(machineId, startedIso);
					await rawRooms.withRoom(deliveryId, async (room) => {
						const owner = room.state().members.find((m) => m.kind === "human");
						if (owner === undefined) throw new Error("missing owner");
						await room.append([
							{
								kind: "message.posted",
								message: {
									id: msgId,
									authorId: owner.id,
									body: "@claude adopted task",
									mentions: [agentId],
								},
							},
							{
								kind: "run.queued",
								run: { id: runId, agentId, triggerMessageId: msgId },
							},
							{ kind: "run.started", runId },
						]);
					});
					await coordinator.shutdown();
					await rawRooms.close();
					({ rawRooms, coordinator } = await makeRoomsAndCoord(true));
					break;
				}
				case "OutboxDrainBegin": {
					const gate = newGate();
					const ctx: ScopeContext = { kind: "outbox", preGate: gate };
					const promise = track(
						gateScope.run(ctx, () => coordinator.drainOutboxOnce()),
					);
					await flushAsync();
					if (
						to.outboxState === "processing_revoked" ||
						to.outboxState === "processing_waiting" ||
						to.outboxState === "processing_offline"
					) {
						inflight.outbox = { gate, promise };
					} else {
						gate.release();
						await promise;
					}
					break;
				}
				case "OutboxDrainFinish": {
					const item = inflight.outbox;
					inflight.outbox = undefined;
					if (item !== undefined) {
						item.gate.release();
						await item.promise;
					}
					break;
				}
				case "PullRegisterBegin": {
					const cIdx = to.nextConn;
					const rec = ensureConn(cIdx);
					if (hasTickRunGrace && from.rGraceSet && !from.rGraceExpired) {
						const curRun = await rawStore.durableRun(runId);
						if (
							curRun?.graceDeadline !== null &&
							curRun?.graceDeadline !== undefined
						) {
							const targetMs =
								Date.parse(curRun.graceDeadline) -
								Math.floor(coordinator.machineLeaseTtlMs / 2);
							if (targetMs > clock) clock = targetMs;
						}
					}
					const prog = programsFor(to.mProg);
					const carried = to.connHasJob[cIdx - 1];
					const repEpoch = to.connJobEpoch[cIdx - 1] ?? 0;
					const runs =
						carried === "alive" || carried === "exited"
							? [{ runId, epoch: repEpoch, phase: carried }]
							: [];
					if (carried === "alive" || carried === "exited") {
						connJobState.clear();
						connJobState.set(cIdx, { phase: carried, epoch: repEpoch });
					}
					const preGate = newGate();
					const ctx: ScopeContext = { kind: "hb", preGate };
					const promise = track(
						gateScope.run(ctx, () =>
							coordinator.heartbeatMachine(machineId, {
								connectionId: rec.id,
								register: true,
								contractVersion: String(contractVersion.machine),
								...(prog === undefined ? {} : { programs: prog }),
								runs,
							}),
						),
					);
					await flushAsync();
					if (to.hbPhase !== "none") {
						inflight.hb = {
							ctx,
							preGate,
							connIndex: cIdx,
							phase: to.hbPhase,
							promise,
						};
					} else {
						preGate.release();
						await promise;
					}
					if (to.openPullConn === cIdx) {
						openBackgroundPull(rec);
						await flushAsync();
					}
					break;
				}
				case "PullHeartbeatBegin": {
					const cIdx = to.mConn;
					const rec = ensureConn(cIdx);
					const prog =
						from.mProg === "none" && to.mProg !== "none"
							? programsFor(to.mProg)
							: undefined;
					const jobOnConn = connJobState.get(cIdx);
					const runs =
						jobOnConn !== undefined && to.hbPhase !== "omit_drop"
							? [{ runId, epoch: jobOnConn.epoch, phase: jobOnConn.phase }]
							: [];
					if (to.hbPhase === "omit_drop") {
						clock += Math.floor((coordinator.machineLeaseTtlMs * 2) / 3) + 10;
					}
					const preGate = newGate();
					const ctx: ScopeContext = { kind: "hb", preGate };
					const promise = track(
						gateScope.run(ctx, () =>
							coordinator.heartbeatMachine(machineId, {
								connectionId: rec.id,
								register: false,
								...(prog === undefined ? {} : { programs: prog }),
								runs,
							}),
						),
					);
					await flushAsync();
					if (to.hbPhase !== "none") {
						inflight.hb = {
							ctx,
							preGate,
							connIndex: cIdx,
							phase: to.hbPhase,
							promise,
						};
					} else {
						preGate.release();
						await promise;
					}
					break;
				}
				case "HeartbeatApply": {
					const item = inflight.hb;
					if (item !== undefined) {
						const runBefore = await rawStore.durableRun(runId);
						if (to.hbPhase === "alive_append_resumed") {
							const resumedGate = newGate();
							item.resumedGate = resumedGate;
							item.ctx.preGate = resumedGate;
							item.preGate.release();
							await flushAsync();
							if (
								item.phase === "alive" ||
								item.phase === "legacy_alive" ||
								item.phase === "exited" ||
								item.phase === "legacy_exited"
							) {
								const runAfter = await rawStore.durableRun(runId);
								if (
									runAfter !== undefined &&
									(runAfter.status === "leased" ||
										runAfter.status === "settling") &&
									runAfter.leaseHolder === ensureConn(item.connIndex).id
								) {
									ensureConn(item.connIndex).claimed = true;
								}
							}
						} else {
							item.preGate.release();
							await item.promise;
							inflight.hb = undefined;
							const runAfter = await rawStore.durableRun(runId);
							if (
								(item.phase === "alive" ||
									item.phase === "legacy_alive" ||
									item.phase === "exited" ||
									item.phase === "legacy_exited") &&
								runAfter !== undefined &&
								(runAfter.status === "leased" ||
									runAfter.status === "settling") &&
								runAfter.leaseHolder === ensureConn(item.connIndex).id
							) {
								ensureConn(item.connIndex).claimed = true;
							}
							if (
								item.phase === "omit_drop" &&
								runBefore?.dispatchedAt != null &&
								runAfter?.status !== "finished" &&
								(runAfter?.status === "queued" ||
									runAfter?.dispatchedAt === null)
							) {
								broken.add("NoDuplicateOrUnauthorizedDispatch");
							}
						}
					}
					break;
				}
				case "HeartbeatAppendResumed": {
					const item = inflight.hb;
					if (item !== undefined) {
						item.resumedGate?.release();
						await item.promise;
						inflight.hb = undefined;
					}
					break;
				}
				case "LegacyConnect": {
					const cIdx = to.nextConn;
					const rec = ensureConn(cIdx);
					if (hasTickRunGrace && from.rGraceSet && !from.rGraceExpired) {
						const curRun = await rawStore.durableRun(runId);
						if (
							curRun?.graceDeadline !== null &&
							curRun?.graceDeadline !== undefined
						) {
							const targetMs =
								Date.parse(curRun.graceDeadline) -
								Math.floor(coordinator.machineLeaseTtlMs / 2);
							if (targetMs > clock) clock = targetMs;
						}
					}
					rec.legacyDisconnect = await coordinator.connectLegacyStream(
						machineId,
						machineName,
						rec.id,
						{
							send: (event) => {
								rec.legacyEvents.push(event);
								if (event.kind === "job") {
									dispatchCount += 1;
									if (sawCancelRequested) {
										broken.add("NoDuplicateOrUnauthorizedDispatch");
									}
									lastDispatchedRunEpoch = event.job.epoch ?? 0;
									connJobState.set(cIdx, {
										phase: "alive",
										epoch: event.job.epoch ?? 0,
									});
									if (rec.claimed) {
										broken.add("NoDuplicateOrUnauthorizedDispatch");
									}
								}
							},
							close: () => {},
							abort: () => {},
						},
						version("1.9.0"),
					);
					await flushAsync();
					break;
				}
				case "LegacyClaimBegin": {
					const cIdx = to.hbConn;
					const rec = ensureConn(cIdx);
					const phase: "alive" | "exited" =
						to.hbPhase === "legacy_exited" ? "exited" : "alive";
					const ep = to.connJobEpoch[cIdx - 1] ?? 0;
					connJobState.clear();
					connJobState.set(cIdx, { phase, epoch: ep });
					const preGate = newGate();
					const ctx: ScopeContext = { kind: "hb", preGate };
					const promise = track(
						gateScope.run(ctx, () =>
							coordinator.claimLegacyHeld(machineId, rec.id, [
								{ runId, phase },
							]),
						),
					);
					await flushAsync();
					inflight.hb = {
						ctx,
						preGate,
						connIndex: cIdx,
						phase: to.hbPhase,
						promise,
					};
					break;
				}
				case "LegacyReportProgramsBegin": {
					const cIdx = to.mConn;
					const rec = ensureConn(cIdx);
					const prog = programsFor(to.mProg) ?? readyReport();
					const preGate = newGate();
					const claimGate = newGate();
					const ctx: ScopeContext = {
						kind: "hb",
						preGate,
						legacyPumpClaimGate: claimGate,
					};
					inflight.legacyPump?.claimGate.release();
					inflight.legacyPump = { ctx, claimGate, connIndex: cIdx };
					const promise = track(
						gateScope.run(ctx, () =>
							coordinator.reportLegacyPrograms(machineId, rec.id, prog),
						),
					);
					await flushAsync();
					if (to.hbPhase !== "none") {
						inflight.hb = {
							ctx,
							preGate,
							connIndex: cIdx,
							phase: to.hbPhase,
							promise,
						};
					} else {
						preGate.release();
						await promise;
					}
					break;
				}
				case "LegacyTouch": {
					const rec = ensureConn(to.mConn);
					await coordinator.touchLegacyStream(machineId, rec.id);
					break;
				}
				case "ClosePull": {
					const rec = ensureConn(from.openPullConn);
					rec.openPullAbort?.abort();
					rec.openPullAbort = undefined;
					await flushAsync();
					break;
				}
				case "PullClaim": {
					const cIdx = to.pullConn !== 0 ? to.pullConn : to.mConn;
					const rec = ensureConn(cIdx);
					const wasStarted = from.rStarted;
					if (
						mode === "legacy" &&
						inflight.legacyPump !== undefined &&
						inflight.legacyPump.connIndex === cIdx &&
						!inflight.legacyPump.claimGate.hit
					) {
						await flushAsync(40);
					}
					if (
						mode === "legacy" &&
						inflight.legacyPump !== undefined &&
						inflight.legacyPump.connIndex === cIdx &&
						inflight.legacyPump.claimGate.hit
					) {
						const pump = inflight.legacyPump;
						inflight.legacyPump = undefined;
						const preGate = newGate();
						const postGate = newGate();
						pump.ctx.kind = "pull";
						pump.ctx.preGate = preGate;
						pump.ctx.postGate = postGate;
						pump.claimGate.release();
						await flushAsync();
						if (to.pullPhase === "claimed") {
							inflight.pull = {
								ctx: pump.ctx,
								preGate,
								postGate,
								connIndex: cIdx,
								wasStarted,
								abort: new AbortController(),
								promise: Promise.resolve(undefined),
							};
						} else {
							preGate.release();
							postGate.release();
							await flushAsync();
						}
					} else {
						const preGate = newGate();
						const postGate = newGate();
						const abort = new AbortController();
						const ctx: ScopeContext = { kind: "pull", preGate, postGate };
						const promise = track(
							gateScope.run(ctx, () =>
								coordinator.pullMachineJobs(
									machineId,
									machineName,
									{ connectionId: rec.id, freeSlots: 1, waitMs: 0 },
									{ signal: abort.signal },
								),
							),
						);
						// Read the lease after the claim commits, before job preparation.
						await Promise.race([preGate.reached, promise]);
						if (to.pullPhase === "claimed") {
							inflight.pull = {
								ctx,
								preGate,
								postGate,
								connIndex: cIdx,
								wasStarted,
								abort,
								promise,
							};
						} else {
							preGate.release();
							postGate.release();
							await promise;
						}
					}
					break;
				}
				case "PullBuildStart": {
					const item = inflight.pull;
					if (item !== undefined) {
						item.preGate.release();
						await flushAsync();
						if (to.pullPhase === "none") {
							item.postGate.release();
							await item.promise;
							inflight.pull = undefined;
						}
					}
					break;
				}
				case "PullStopRepeatedRestart": {
					const item = inflight.pull;
					if (item !== undefined) {
						item.postGate.release();
						await item.promise;
						inflight.pull = undefined;
					}
					break;
				}
				case "PullDispatch": {
					const item = inflight.pull;
					if (item !== undefined) {
						if (to.notePhase !== "none" && from.notePhase === "none") {
							const noteGate = newGate();
							item.ctx.noteGate = noteGate;
							item.postGate.release();
							await flushAsync();
							inflight.pull = undefined;
							inflight.note = {
								gate: noteGate,
								connIndex: item.connIndex,
								mode: to.notePhase === "legacy" ? "legacy" : "pull",
								abort: item.abort,
								promise: item.promise,
							};
						} else {
							item.postGate.release();
							const res = (await item.promise) as
								| { jobs: MachineJob[] }
								| undefined;
							await flushAsync();
							inflight.pull = undefined;
							if (mode === "pull" && res !== undefined && res.jobs.length > 0) {
								const job = res.jobs[0];
								if (job !== undefined) {
									const rec = ensureConn(item.connIndex);
									dispatchCount += 1;
									if (item.wasStarted) {
										fullRestartDispatchCount += 1;
										const curRun = await rawStore.durableRun(runId);
										if (curRun?.graceDeadline !== null) {
											dispatchedRestartWithGrace = true;
										}
									}
									lastDispatchedRunEpoch = job.epoch ?? 0;
									connJobState.set(item.connIndex, {
										phase: "alive",
										epoch: job.epoch ?? 0,
									});
									if (rec.claimed) {
										broken.add("NoDuplicateOrUnauthorizedDispatch");
									}
								}
							}
						}
					}
					break;
				}
				case "PullAbortBeforeDispatch": {
					const item = inflight.pull;
					if (item !== undefined) {
						item.abort.abort();
						item.postGate.release();
						await item.promise;
						inflight.pull = undefined;
					}
					break;
				}
				case "PullAbortAfterDispatch": {
					const item = inflight.note;
					if (item !== undefined) {
						item.abort.abort();
						item.gate.release();
						await item.promise;
						inflight.note = undefined;
					}
					break;
				}
				case "PullNoteRestart": {
					const item = inflight.note;
					if (item !== undefined) {
						item.gate.release();
						const res = (await item.promise) as
							| { jobs: MachineJob[] }
							| undefined;
						await flushAsync();
						inflight.note = undefined;
						if (
							item.mode === "pull" &&
							res !== undefined &&
							res.jobs.length > 0
						) {
							const job = res.jobs[0];
							if (job !== undefined) {
								const rec = ensureConn(item.connIndex);
								dispatchCount += 1;
								fullRestartDispatchCount += 1;
								const curRun = await rawStore.durableRun(runId);
								if (curRun?.graceDeadline !== null) {
									dispatchedRestartWithGrace = true;
								}
								lastDispatchedRunEpoch = job.epoch ?? 0;
								connJobState.set(item.connIndex, {
									phase: "alive",
									epoch: job.epoch ?? 0,
								});
								if (rec.claimed) {
									broken.add("NoDuplicateOrUnauthorizedDispatch");
								}
							}
						}
					}
					break;
				}
				case "DisconnectBegin": {
					const cIdx = from.mConn;
					const rec = ensureConn(cIdx);
					const gate = newGate();
					const ctx: ScopeContext = { kind: "disc", preGate: gate };
					let promise: Promise<unknown>;
					if (mode === "legacy" && rec.legacyDisconnect !== undefined) {
						const disc = rec.legacyDisconnect;
						rec.legacyDisconnect = undefined;
						promise = track(gateScope.run(ctx, () => disc()));
					} else {
						// Abort a long-poll pull inside the disc gate scope so disconnectOnClientAbort pauses at renewDurableRunLease
						const abort = new AbortController();
						rec.openPullAbort?.abort();
						rec.openPullAbort = undefined;
						promise = track(
							gateScope.run(ctx, () =>
								coordinator.pullMachineJobs(
									machineId,
									machineName,
									{ connectionId: rec.id, freeSlots: 0, waitMs: 60_000 },
									{ signal: abort.signal },
								),
							),
						);
						await flushAsync();
						abort.abort();
					}
					await flushAsync();
					if (to.discPhase !== "none") {
						inflight.disc = { gate, connIndex: cIdx, promise };
					} else {
						gate.release();
						await promise;
					}
					break;
				}
				case "DisconnectApply": {
					const item = inflight.disc;
					if (item !== undefined) {
						const before = await rawStore.durableRun(runId);
						const discConnId = ensureConn(item.connIndex).id;
						const newerHolderActive =
							before !== undefined &&
							before.leaseHolder !== null &&
							before.leaseHolder !== discConnId &&
							(before.status === "leased" || before.status === "settling");
						item.gate.release();
						await item.promise;
						inflight.disc = undefined;
						const after = await rawStore.durableRun(runId);
						if (
							newerHolderActive &&
							after !== undefined &&
							after.status === "waiting"
						) {
							broken.add("ValidLeaseOwnership");
						}
					}
					break;
				}
				case "JobExitsOnMachine": {
					for (let idx = 1; idx <= 2; idx += 1) {
						if (
							from.connHasJob[idx - 1] === "alive" &&
							to.connHasJob[idx - 1] === "exited"
						) {
							const prev = connJobState.get(idx);
							connJobState.set(idx, {
								phase: "exited",
								epoch: prev?.epoch ?? to.connJobEpoch[idx - 1] ?? 0,
							});
						}
					}
					break;
				}
				case "RecordSteps": {
					for (let idx = 1; idx <= 2; idx += 1) {
						const job = connJobState.get(idx);
						if (job?.phase === "alive") {
							const before = await rawStore.durableRun(runId);
							const ok = await coordinator.recordMachineSteps(
								machineId,
								runId,
								{
									batch: 0,
									steps: [{ kind: "note", text: "step" }],
									...(mode === "pull" ? { epoch: job.epoch } : {}),
								},
								mode === "pull"
									? version(contractVersion.machine)
									: version("1.9.0"),
							);
							if (
								ok &&
								before !== undefined &&
								((mode === "pull" &&
									job.epoch > 0 &&
									job.epoch < before.leaseEpoch) ||
									(mode === "legacy" && before.reranPending))
							) {
								broken.add("FencedZombieWrite");
							}
							break;
						}
					}
					break;
				}
				case "FinishBegin": {
					let cIdx = to.finConn;
					if (cIdx === 0) {
						cIdx =
							[...connJobState.entries()].find(
								([, v]) => v.phase === "exited",
							)?.[0] ?? 1;
					}
					const job = connJobState.get(cIdx) ?? {
						phase: "exited" as const,
						epoch: lastDispatchedRunEpoch,
					};
					const before = await rawStore.durableRun(runId);
					const mBefore = await rawStore.machineState(machineId);
					const liveEligible =
						before !== undefined &&
						(before.status === "leased" ||
							before.status === "waiting" ||
							before.status === "settling") &&
						!before.cancelRequested &&
						!before.reranPending &&
						mBefore !== undefined &&
						(mode === "legacy" ||
							before.leaseEpoch === 0 ||
							before.leaseEpoch === job.epoch) &&
						(mode === "pull" ||
							mBefore.connectionId === null ||
							mBefore.connectionId === ensureConn(cIdx).id);
					const gate = newGate();
					const ctx: ScopeContext = { kind: "fin", preGate: gate };
					const sentEpoch = mode === "pull" ? job.epoch : undefined;
					const promise = track(
						gateScope.run(ctx, () =>
							coordinator.finishMachineRun(
								machineId,
								runId,
								{
									kind: "replied",
									reply: "ok",
									...(sentEpoch === undefined ? {} : { epoch: sentEpoch }),
								},
								mode === "pull"
									? version(contractVersion.machine)
									: version("1.9.0"),
							),
						),
					);
					await flushAsync();
					if (to.finPhase === "settling" && gate.hit) {
						inflight.fin = {
							gate,
							connIndex: cIdx,
							origEpoch: before?.leaseEpoch ?? 0,
							sentEpoch,
							promise,
						};
					} else {
						gate.release();
						const ok = await promise;
						if (!ok && liveEligible) {
							broken.add("NoDroppedLiveResult");
						}
						if (ok) connJobState.delete(cIdx);
					}
					break;
				}
				case "FinishApply": {
					const item = inflight.fin;
					if (item !== undefined) {
						const before = await rawStore.durableRun(runId);
						const mBefore = await rawStore.machineState(machineId);
						const liveEligible =
							before !== undefined &&
							(before.status === "leased" ||
								before.status === "waiting" ||
								before.status === "settling") &&
							!before.cancelRequested &&
							!before.reranPending &&
							mBefore !== undefined &&
							(item.sentEpoch === undefined ||
								before.leaseEpoch === 0 ||
								before.leaseEpoch === item.sentEpoch) &&
							(mode === "pull" ||
								mBefore.connectionId === null ||
								mBefore.connectionId === ensureConn(item.connIndex).id);
						const isZombie =
							before !== undefined &&
							((mode === "pull" &&
								item.sentEpoch !== undefined &&
								item.sentEpoch > 0 &&
								item.sentEpoch < before.leaseEpoch) ||
								(mode === "legacy" &&
									(before.leaseEpoch > item.origEpoch || before.reranPending)));
						item.gate.release();
						const ok = await item.promise;
						inflight.fin = undefined;
						if (ok) {
							connJobState.delete(item.connIndex);
							if (isZombie) broken.add("FencedZombieWrite");
						} else if (liveEligible) {
							broken.add("NoDroppedLiveResult");
						}
					}
					break;
				}
				case "TickLeaseTtl": {
					clock +=
						(mode === "pull" ? coordinator.machineLeaseTtlMs : 75_000) + 50;
					break;
				}
				case "TickRunGrace": {
					const curRun = await rawStore.durableRun(runId);
					if (
						curRun?.graceDeadline !== null &&
						curRun?.graceDeadline !== undefined
					) {
						clock = Math.max(clock, Date.parse(curRun.graceDeadline) + 50);
					}
					break;
				}
				case "TickGrace": {
					clock += Math.max(graceMs, mode === "legacy" ? 75_000 : graceMs) + 50;
					break;
				}
				case "ReconcileBegin": {
					const gate = newGate();
					const ctx: ScopeContext = { kind: "sweep", preGate: gate };
					const promise = track(
						gateScope.run(ctx, () => coordinator.reconcileOnce()),
					);
					await flushAsync();
					if (to.sweepPhase !== "none" && gate.hit) {
						inflight.sweep = { gate, promise };
					} else {
						gate.release();
						await promise;
					}
					break;
				}
				case "ReconcileApply": {
					const item = inflight.sweep;
					if (item !== undefined) {
						const before = await rawStore.durableRun(runId);
						const mBefore = await rawStore.machineState(machineId);
						const liveFreshSettling =
							dispatchedRestartWithGrace &&
							before !== undefined &&
							before.status === "settling" &&
							!before.cancelRequested &&
							before.leaseExpiresAt !== null &&
							Date.parse(before.leaseExpiresAt) > clock &&
							mBefore !== undefined &&
							mBefore.connectionId !== null &&
							mBefore.connectionId === before.leaseHolder;
						item.gate.release();
						await item.promise;
						inflight.sweep = undefined;
						const after = await rawStore.durableRun(runId);
						if (liveFreshSettling && after?.status === "finished") {
							broken.add("ValidLeaseOwnership");
						}
					}
					break;
				}
				case "CancelRunBegin": {
					const gate = newGate();
					const ctx: ScopeContext = { kind: "cancel", preGate: gate };
					const promise = track(
						gateScope.run(ctx, () => coordinator.cancelRun(deliveryId, runId)),
					);
					await Promise.race([gate.reached, promise]);
					if (gate.hit) {
						inflight.cancel = { gate, promise };
					} else {
						gate.release();
						await promise;
					}
					break;
				}
				case "CancelRunSettle": {
					const item = inflight.cancel;
					if (item !== undefined) {
						item.gate.release();
						await item.promise;
						inflight.cancel = undefined;
					}
					break;
				}
				case "RevokeMachine": {
					for (const rec of conns.values()) {
						rec.openPullAbort?.abort();
						rec.openPullAbort = undefined;
					}
					await rawStore.revokeMachine(
						machineId,
						user.id,
						new Date(clock).toISOString(),
					);
					await coordinator.revokeMachine(machineId);
					break;
				}
				default: {
					const _exhaustive: never = action;
					return _exhaustive;
				}
			}
			await checkDbInvariants(mode);
		}

		// Capture snapshot before releasing cleanup gates
		const finalRun = await rawStore.durableRun(runId);
		const finalMachine = await rawStore.machineState(machineId);
		const summary = `mode=${mode}, run=${finalRun?.status ?? "none"}(ep=${finalRun?.leaseEpoch ?? 0},cancel=${finalRun?.cancelRequested ?? false},dispatched=${finalRun?.dispatchedAt !== null && finalRun?.dispatchedAt !== undefined}), machineConn=${finalMachine?.connectionId === null || finalMachine === undefined ? "null" : "live"}`;

		return { broken, summary };
	} finally {
		for (const rec of conns.values()) {
			rec.openPullAbort?.abort();
		}
		inflight.outbox?.gate.release();
		inflight.hb?.preGate.release();
		inflight.hb?.resumedGate?.release();
		inflight.pull?.abort.abort();
		inflight.pull?.preGate.release();
		inflight.pull?.postGate.release();
		inflight.pull?.ctx.noteGate?.release();
		inflight.note?.gate.release();
		inflight.legacyPump?.claimGate.release();
		inflight.disc?.gate.release();
		inflight.fin?.gate.release();
		inflight.cancel?.gate.release();
		inflight.sweep?.gate.release();
		await Promise.allSettled([...allBackground]);
		await coordinator.shutdown();
		await rawRooms.close();
		await eventStream.close();
		await objectStore.close();
		await rawStore.close();
		rmSync(dir, { recursive: true, force: true });
	}
};

// Direct live-code scenarios exercising real createDurableRunCoordinator + openPostgresStore
// independently of TLC counterexamples (catches regressions & multi-bug paths).
type CuratedScenario = {
	label: string;
	run: () => Promise<{ broken: Set<InvariantName>; summary: string }>;
};

const runDirectLiveScenario = async (
	fn: (env: {
		rawStore: Store;
		store: Store;
		rawRooms: Rooms;
		coordinator: DurableRunCoordinator;
		user: User;
		machineId: MachineId;
		deliveryId: ReturnType<typeof newId.delivery>;
		agentId: MemberId;
		msgId: ReturnType<typeof newId.message>;
		runId: RunId;
		getClock: () => number;
		advanceClock: (ms: number) => void;
		graceMs: number;
		queueRun: () => Promise<void>;
	}) => Promise<{ broken: Set<InvariantName>; summary: string }>,
): Promise<{ broken: Set<InvariantName>; summary: string }> => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-durable-curated-"));
	const graceMs = 10_000;
	let clock = Date.parse("2026-12-03T00:00:00.000Z");
	const rawStore = await openPostgresStore(await createTestDatabase());
	const store = wrapStoreWithGates(rawStore);
	const eventStream = createLocalEventStream({ store: rawStore });
	const objectStore = createDirectoryObjectStore({ dataDir: dir });
	const rawRooms = await openRooms({
		dataDir: dir,
		store: rawStore,
		log: silentLog,
		eventStream,
		holderId: "curated_gw",
		graceMs,
		idleEvictMs: 0,
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clock,
	});
	const rooms = wrapRoomsWithGates(rawRooms);
	const coordinator = createDurableRunCoordinator({
		store,
		rooms,
		eventStream,
		objectStore,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silentLog,
		role: "control",
		graceMs,
		heartbeatMs: 25_000,
		now: () => clock,
	});
	await coordinator.ready();
	const user: User = {
		id: newId.user(),
		email: Email.parse("curated@example.com"),
		displayName: "Curated",
	};
	await rawStore.insertUser(
		{ user, passwordHash: "unused" },
		new Date(clock).toISOString(),
	);
	const machineId = newId.machine();
	await rawStore.insertMachine(
		{
			id: machineId,
			ownerId: user.id,
			name: "Curated-Box",
			createdAt: new Date(clock).toISOString(),
		},
		`hash_${machineId}`,
	);
	const created = await rawRooms.create(
		user,
		{
			title: "Curated delivery",
			brief: "",
		},
		{ id: defaultOrgId },
	);
	if (!created.ok) throw new Error("failed to create curated delivery");
	const deliveryId = created.delivery.id;
	const agentId = newId.member();
	const msgId = newId.message();
	const runId = newId.run();
	await rawRooms.withRoom(deliveryId, async (room) => {
		await room.append([
			{
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse("claude"),
					displayName: "Claude",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: { kind: "machine", machineId, machineName: "Curated-Box" },
					},
				},
			},
		]);
	});
	const queueRun = async () => {
		await rawRooms.withRoom(deliveryId, async (room) => {
			const owner = room.state().members.find((m) => m.kind === "human");
			if (owner === undefined) throw new Error("missing owner");
			await room.append([
				{
					kind: "message.posted",
					message: {
						id: msgId,
						authorId: owner.id,
						body: "@claude run",
						mentions: [agentId],
					},
				},
				{
					kind: "run.queued",
					run: { id: runId, agentId, triggerMessageId: msgId },
				},
			]);
		});
		await coordinator.drainOutboxOnce();
	};
	try {
		return await fn({
			rawStore,
			store,
			rawRooms,
			coordinator,
			user,
			machineId,
			deliveryId,
			agentId,
			msgId,
			runId,
			getClock: () => clock,
			advanceClock: (ms) => {
				clock += ms;
			},
			graceMs,
			queueRun,
		});
	} finally {
		await coordinator.shutdown();
		await rawRooms.close();
		await eventStream.close();
		await objectStore.close();
		await rawStore.close();
		rmSync(dir, { recursive: true, force: true });
	}
};

const curatedRealCodeScenarios: readonly CuratedScenario[] = [
	{
		label:
			"stale disconnect overwrites newer connection's reattached leased run",
		run: () =>
			runDirectLiveScenario(
				async ({ rawStore, coordinator, machineId, runId, queueRun }) => {
					const broken = new Set<InvariantName>();
					const conn1 = newId.machineConnection();
					const conn2 = newId.machineConnection();
					await coordinator.heartbeatMachine(machineId, {
						connectionId: conn1,
						register: true,
						contractVersion: String(contractVersion.machine),
						programs: readyReport(),
						runs: [],
					});
					await queueRun();
					const pulled = await coordinator.pullMachineJobs(
						machineId,
						"Curated-Box",
						{
							connectionId: conn1,
							freeSlots: 1,
							waitMs: 0,
						},
					);
					const epoch1 = pulled?.jobs[0]?.epoch ?? 1;

					// Start conn1 pull and abort it so disconnectOnClientAbort pauses right before renewDurableRunLease
					const discGate = newGate();
					const abort1 = new AbortController();
					const discPromise = gateScope.run(
						{ kind: "disc", preGate: discGate },
						() =>
							coordinator.pullMachineJobs(
								machineId,
								"Curated-Box",
								{ connectionId: conn1, freeSlots: 0, waitMs: 60_000 },
								{ signal: abort1.signal },
							),
					);
					await flushAsync();
					abort1.abort();
					await Promise.race([discGate.reached, discPromise]);
					if (!discGate.hit) {
						throw new Error("aborted pull did not reach the disconnect update");
					}

					// conn2 reconnects and claims surviving run at epoch1 -> status="leased", leaseHolder=conn2
					await coordinator.heartbeatMachine(machineId, {
						connectionId: conn2,
						register: true,
						contractVersion: String(contractVersion.machine),
						programs: readyReport(),
						runs: [{ runId, epoch: epoch1, phase: "alive" }],
					});
					const beforeApply = await rawStore.durableRun(runId);

					discGate.release();
					await discPromise;
					const afterApply = await rawStore.durableRun(runId);
					if (
						beforeApply?.status === "leased" &&
						beforeApply.leaseHolder === conn2 &&
						afterApply?.status === "waiting"
					) {
						broken.add("ValidLeaseOwnership");
					}
					return {
						broken,
						summary: `before=${beforeApply?.status}(holder=conn2) -> after=${afterApply?.status}(holder=${afterApply?.leaseHolder === conn2 ? "conn2" : "other"})`,
					};
				},
			),
	},
	{
		label:
			"reconcileOnce overrides committed cancel_requested with failed_disconnected",
		run: () =>
			runDirectLiveScenario(
				async ({
					rawStore,
					coordinator,
					machineId,
					deliveryId,
					runId,
					graceMs,
					advanceClock,
					queueRun,
				}) => {
					const broken = new Set<InvariantName>();
					const conn1 = newId.machineConnection();
					await coordinator.heartbeatMachine(machineId, {
						connectionId: conn1,
						register: true,
						contractVersion: String(contractVersion.machine),
						programs: readyReport(),
						runs: [],
					});
					await queueRun();
					await coordinator.pullMachineJobs(machineId, "Curated-Box", {
						connectionId: conn1,
						freeSlots: 1,
						waitMs: 0,
					});
					advanceClock(graceMs + 50);

					// Start reconcileOnce and pause right before settleRunOutcome
					const sweepGate = newGate();
					const sweepPromise = gateScope.run(
						{ kind: "sweep", preGate: sweepGate },
						() => coordinator.reconcileOnce(),
					);
					await Promise.race([sweepGate.reached, sweepPromise]);
					if (!sweepGate.hit) {
						throw new Error("reconcileOnce did not reach settlement");
					}

					// Concurrently commit cancel_requested = true
					await coordinator.cancelRun(deliveryId, runId);

					sweepGate.release();
					await sweepPromise;

					const events = await rawStore.eventsAfter(deliveryId, 0);
					const finished = events.find(
						(e) => e.kind === "run.finished" && e.runId === runId,
					);
					if (
						finished?.kind === "run.finished" &&
						finished.outcome.kind !== "cancelled"
					) {
						broken.add("TerminalAndCancelHonored");
					}
					return {
						broken,
						summary: `finishedOutcome=${finished?.kind === "run.finished" ? finished.outcome.kind : "none"}`,
					};
				},
			),
	},
	{
		label:
			"heartbeat alive appends run.recovering/run.resumed after run.finished",
		run: () =>
			runDirectLiveScenario(
				async ({
					rawStore,
					coordinator,
					user,
					machineId,
					deliveryId,
					runId,
					getClock,
					advanceClock,
					queueRun,
				}) => {
					const broken = new Set<InvariantName>();
					const conn1 = newId.machineConnection();
					await coordinator.heartbeatMachine(machineId, {
						connectionId: conn1,
						register: true,
						contractVersion: String(contractVersion.machine),
						programs: readyReport(),
						runs: [],
					});
					await queueRun();
					const pulled = await coordinator.pullMachineJobs(
						machineId,
						"Curated-Box",
						{
							connectionId: conn1,
							freeSlots: 1,
							waitMs: 0,
						},
					);
					const epoch1 = pulled?.jobs[0]?.epoch ?? 1;
					advanceClock(coordinator.machineLeaseTtlMs + 50);
					await coordinator.reconcileOnce();

					// Reconnect alive: let renewDurableRunLease run, pause before room.append([run.recovering, run.resumed])
					const conn2 = newId.machineConnection();
					const appendGate = newGate();
					// Pause ONLY rooms.withRoom inside hb scope (by running without store gate)
					const hbPromise = gateScope.run(
						{ kind: "cancel", preGate: appendGate },
						() =>
							coordinator.heartbeatMachine(machineId, {
								connectionId: conn2,
								register: true,
								contractVersion: String(contractVersion.machine),
								programs: readyReport(),
								runs: [{ runId, epoch: epoch1, phase: "alive" }],
							}),
					);
					await Promise.race([appendGate.reached, hbPromise]);
					if (!appendGate.hit) {
						throw new Error("heartbeat did not reach the run.resumed append");
					}

					// Revoke machine while heartbeat waits to append run.resumed
					await rawStore.revokeMachine(
						machineId,
						user.id,
						new Date(getClock()).toISOString(),
					);
					await coordinator.revokeMachine(machineId);

					appendGate.release();
					await hbPromise;

					const events = await rawStore.eventsAfter(deliveryId, 0);
					const finIdx = events.findIndex(
						(e) => e.kind === "run.finished" && e.runId === runId,
					);
					const postResumed = events
						.slice(finIdx + 1)
						.some(
							(e) =>
								(e.kind === "run.recovering" || e.kind === "run.resumed") &&
								e.runId === runId,
						);
					if (finIdx !== -1 && postResumed) {
						broken.add("TerminalAndCancelHonored");
					}
					return {
						broken,
						summary: `finishedAtSeq=${finIdx}, postFinishResumed=${postResumed}`,
					};
				},
			),
	},
	{
		label:
			"healthy pull-consumer dispatch -> finish settles cleanly with no violations",
		run: () =>
			runDirectLiveScenario(
				async ({
					rawStore,
					coordinator,
					machineId,
					deliveryId,
					runId,
					queueRun,
				}) => {
					const broken = new Set<InvariantName>();
					const conn1 = newId.machineConnection();
					await coordinator.heartbeatMachine(machineId, {
						connectionId: conn1,
						register: true,
						contractVersion: String(contractVersion.machine),
						programs: readyReport(),
						runs: [],
					});
					await queueRun();
					const pulled = await coordinator.pullMachineJobs(
						machineId,
						"Curated-Box",
						{
							connectionId: conn1,
							freeSlots: 1,
							waitMs: 0,
						},
					);
					const epoch = pulled?.jobs[0]?.epoch;
					const finishedOk = await coordinator.finishMachineRun(
						machineId,
						runId,
						{ kind: "replied", reply: "done", epoch },
						version(contractVersion.machine),
					);
					if (!finishedOk) broken.add("NoDroppedLiveResult");
					const staleOk = await coordinator.finishMachineRun(
						machineId,
						runId,
						{ kind: "replied", reply: "stale", epoch },
						version(contractVersion.machine),
					);
					if (staleOk) broken.add("FencedZombieWrite");
					const events = await rawStore.eventsAfter(deliveryId, 0);
					const finCount = events.filter(
						(e) => e.kind === "run.finished" && e.runId === runId,
					).length;
					if (finCount !== 1) broken.add("TerminalAndCancelHonored");
					return {
						broken,
						summary: `finishedOk=${finishedOk}, staleRejected=${!staleOk}, finishedEvents=${finCount}`,
					};
				},
			),
	},
	...(["heartbeat", "reconnect", "stale heartbeat"] as const).map((source) => ({
		label: `a ${source} that omits a dispatched job cannot authorize another delivery`,
		run: () =>
			runDirectLiveScenario(
				async ({
					coordinator,
					machineId,
					queueRun,
					rawStore,
					runId,
					advanceClock,
				}) => {
					const broken = new Set<InvariantName>();
					function register(connectionId: MachineConnectionId, epoch?: number) {
						return coordinator.heartbeatMachine(machineId, {
							connectionId,
							register: true,
							contractVersion: String(contractVersion.machine),
							programs: readyReport(),
							runs:
								epoch === undefined ? [] : [{ runId, epoch, phase: "alive" }],
						});
					}
					function pull(connectionId: MachineConnectionId) {
						return coordinator.pullMachineJobs(machineId, "Curated-Box", {
							connectionId,
							freeSlots: 1,
							waitMs: 0,
						});
					}
					const first = newId.machineConnection();
					await register(first);
					await queueRun();
					const initial = await pull(first);
					const job = initial?.jobs[0];
					if (job === undefined) throw new Error("missing initial dispatch");
					const current =
						source === "heartbeat" ? first : newId.machineConnection();
					if (source === "reconnect") {
						await register(current);
					} else {
						advanceClock(
							Math.floor((coordinator.machineLeaseTtlMs * 2) / 3) + 10,
						);
						function omit() {
							return coordinator.heartbeatMachine(machineId, {
								connectionId: first,
								runs: [],
							});
						}
						if (source === "stale heartbeat") {
							const preGate = newGate();
							const pending = gateScope.run({ kind: "hb", preGate }, omit);
							await Promise.race([preGate.reached, pending]);
							try {
								if (!preGate.hit) {
									throw new Error("omission did not reach settlement");
								}
								await register(current, job.epoch);
							} finally {
								preGate.release();
								await pending;
							}
						} else {
							await omit();
						}
					}
					const after = await pull(current);
					const run = await rawStore.durableRun(runId);
					if (after?.jobs.length !== 0) {
						broken.add("NoDuplicateOrUnauthorizedDispatch");
					}
					if (source === "stale heartbeat") {
						if (run?.status !== "leased" || run.leaseHolder !== current) {
							broken.add("FencedZombieWrite");
						}
					} else if (run?.status !== "finished") {
						broken.add("NoDuplicateOrUnauthorizedDispatch");
					}
					return {
						broken,
						summary: `run=${run?.status}, repeatedJobs=${after?.jobs.length}`,
					};
				},
			),
	})),
	{
		label: "concurrent pulls of an interrupted job permit at most one restart",
		run: () =>
			runDirectLiveScenario(
				async ({
					rawStore,
					coordinator,
					machineId,
					deliveryId,
					runId,
					queueRun,
				}) => {
					const broken = new Set<InvariantName>();
					const conn1 = newId.machineConnection();
					const conn2 = newId.machineConnection();
					const conn3 = newId.machineConnection();
					await coordinator.heartbeatMachine(machineId, {
						connectionId: conn1,
						register: true,
						contractVersion: String(contractVersion.machine),
						programs: readyReport(),
						runs: [],
					});
					await queueRun();
					const abort = new AbortController();
					const postGate = newGate();
					const first = gateScope.run({ kind: "pull", postGate }, () =>
						coordinator.pullMachineJobs(
							machineId,
							"Curated-Box",
							{
								connectionId: conn1,
								freeSlots: 1,
								waitMs: 0,
							},
							{ signal: abort.signal },
						),
					);
					await Promise.race([postGate.reached, first]);
					abort.abort();
					postGate.release();
					if (!postGate.hit || (await first)?.jobs.length !== 0) {
						throw new Error("first pull did not abort before dispatch");
					}
					await coordinator.heartbeatMachine(machineId, {
						connectionId: conn2,
						register: true,
						contractVersion: String(contractVersion.machine),
						programs: readyReport(),
						runs: [],
					});
					const noteGate = newGate();
					const pull2 = gateScope.run({ kind: "pull", noteGate }, () =>
						coordinator.pullMachineJobs(machineId, "Curated-Box", {
							connectionId: conn2,
							freeSlots: 1,
							waitMs: 0,
						}),
					);
					await Promise.race([noteGate.reached, pull2]);
					if (!noteGate.hit) throw new Error("restart did not reach note gate");
					let res2: Awaited<typeof pull2> | undefined;
					let res3: Awaited<typeof pull2> | undefined;
					try {
						await coordinator.heartbeatMachine(machineId, {
							connectionId: conn3,
							register: true,
							contractVersion: String(contractVersion.machine),
							programs: readyReport(),
							runs: [],
						});
						res3 = await coordinator.pullMachineJobs(machineId, "Curated-Box", {
							connectionId: conn3,
							freeSlots: 1,
							waitMs: 0,
						});
					} finally {
						noteGate.release();
						res2 = await pull2;
					}
					const events = await rawStore.eventsAfter(deliveryId, 0);
					const reranNotes = events.filter(
						(e) => e.kind === "run.resumed" && e.runId === runId && e.reran,
					).length;
					const dispatchedRestarts =
						(res2?.jobs.length ?? 0) + (res3?.jobs.length ?? 0);
					if (dispatchedRestarts > 1 || reranNotes > 1) {
						broken.add("NoDuplicateOrUnauthorizedDispatch");
					}
					return {
						broken,
						summary: `restart2Jobs=${res2?.jobs.length ?? 0}, restart3Jobs=${res3?.jobs.length ?? 0}, reranNotes=${reranNotes}`,
					};
				},
			),
	},
];

type InvariantReport = {
	name: InvariantName;
	promise: string;
	harm: string;
	tlc: "pass" | "fail";
	realCode: "pass" | "fail";
	classification: "pass" | "real_bug" | "model_drift" | "code_regression";
	trace?: readonly ActionName[];
	realSummary?: string;
};

const main = async () => {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(usage);
		return;
	}
	const jsonOutput = args.includes("--json");
	const onlyIdx = args.indexOf("--only");
	const onlyName = onlyIdx !== -1 ? args[onlyIdx + 1] : undefined;
	const selected =
		onlyName === undefined
			? invariants
			: invariants.filter((item) => item.name === onlyName);
	if (selected.length === 0) {
		process.stderr.write(
			`Unknown invariant "${onlyName}". Valid names: ${invariants.map((i) => i.name).join(", ")}\n`,
		);
		process.exit(2);
	}

	const headRes = await runCmd("git", ["rev-parse", "HEAD"]);
	const headSha = headRes.stdout.trim();
	const diffSinceSync = await runCmd("git", [
		"diff",
		"--name-only",
		syncCommit,
		"--",
		...coveredPaths,
	]);
	if (diffSinceSync.code !== 0) {
		process.stderr.write(
			`Cannot diff the covered files against sync commit ${syncCommit}: ${diffSinceSync.stderr.trim()}\n` +
				"Fetch that commit, or re-sync this skill to a commit on main, before trusting a pass.\n",
		);
		process.exit(2);
	}
	const uncommittedDiff = await runCmd("git", [
		"diff",
		"--name-only",
		"--",
		...coveredPaths,
	]);
	const touchedFiles = [
		...new Set(
			`${diffSinceSync.stdout}\n${uncommittedDiff.stdout}`
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean),
		),
	];

	const { java, jar } = await resolveTlc();
	const tlcFailures = new Map<InvariantName, TraceStep[]>();
	let remaining: InvariantName[] = selected.map((item) => item.name);
	let distinctStates = 0;

	while (remaining.length > 0) {
		const verdict = await runTlcOnce(java, jar, remaining);
		distinctStates = Math.max(distinctStates, verdict.distinctStates);
		if (verdict.ok) {
			break;
		}
		tlcFailures.set(verdict.broken, verdict.steps);
		remaining = remaining.filter((name) => name !== verdict.broken);
	}

	const realFailures = new Map<
		InvariantName,
		{ trace: readonly ActionName[]; summary: string }
	>();

	// Freeze periodic setInterval sweepers/renewers so replay follows trace steps deterministically.
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		for (const [brokenName, steps] of tlcFailures) {
			const replayed = await replayTraceOnRealCode(steps);
			if (replayed.broken.has(brokenName)) {
				realFailures.set(brokenName, {
					trace: steps.map((s) => s.action),
					summary: replayed.summary,
				});
			}
		}
		for (const scenario of curatedRealCodeScenarios) {
			const result = await scenario.run();
			for (const brokenName of result.broken) {
				if (!realFailures.has(brokenName)) {
					realFailures.set(brokenName, {
						trace: [],
						summary: `${scenario.label} (${result.summary})`,
					});
				}
			}
		}
	} finally {
		mock.timers.reset();
	}

	const reports: InvariantReport[] = selected.map((item) => {
		const tlcSteps = tlcFailures.get(item.name);
		const realHit = realFailures.get(item.name);
		const tlc: "pass" | "fail" = tlcSteps === undefined ? "pass" : "fail";
		const realCode: "pass" | "fail" = realHit === undefined ? "pass" : "fail";
		const classification =
			tlc === "pass" && realCode === "pass"
				? "pass"
				: tlc === "fail" && realCode === "fail"
					? "real_bug"
					: tlc === "fail" && realCode === "pass"
						? "model_drift"
						: "code_regression";
		return {
			name: item.name,
			promise: item.promise,
			harm: item.harm,
			tlc,
			realCode,
			classification,
			...(tlcSteps !== undefined
				? { trace: tlcSteps.map((s) => s.action) }
				: realHit !== undefined
					? { trace: realHit.trace }
					: {}),
			...(realHit !== undefined ? { realSummary: realHit.summary } : {}),
		};
	});

	const hasFailure = reports.some((r) => r.classification !== "pass");

	if (jsonOutput) {
		process.stdout.write(
			`${JSON.stringify(
				{
					syncCommit,
					headSha,
					touchedCoveredFiles: touchedFiles,
					tlcDistinctStates: distinctStates,
					results: reports,
				},
				null,
				2,
			)}\n`,
		);
		await stopTestPostgres();
		process.exit(hasFailure ? 1 : 0);
	}

	process.stdout.write(
		`DurableRunCoordinator formal check (sync ${syncCommit.slice(0, 7)}, HEAD ${headSha.slice(0, 7)}, TLC ${distinctStates} states)\n`,
	);
	if (touchedFiles.length > 0) {
		process.stdout.write(
			`Covered files modified since sync: ${touchedFiles.join(", ")}\n` +
				`Ensure DurableRunCoordinator.tla reflects any intended code change before trusting a pass.\n`,
		);
	} else {
		process.stdout.write("Covered files match sync commit.\n");
	}
	process.stdout.write("\n");

	for (const report of reports) {
		const badge =
			report.classification === "pass"
				? "PASS"
				: report.classification === "real_bug"
					? "FAIL [REAL BUG - reproduced on src/server/modules/runs/durable-runs.ts + src/server/modules/runs/store.ts]"
					: report.classification === "model_drift"
						? "FAIL [MODEL DRIFT - TLC failed, real code passed; update DurableRunCoordinator.tla]"
						: "FAIL [CODE REGRESSION - real code failed, DurableRunCoordinator.tla not yet updated]";
		process.stdout.write(`${badge} ${report.name}\n`);
		process.stdout.write(`  Promise: ${report.promise}\n`);
		if (report.classification !== "pass") {
			process.stdout.write(`  Harm:    ${report.harm}\n`);
			if (report.trace !== undefined && report.trace.length > 0) {
				process.stdout.write(`  Steps:   ${report.trace.join(" -> ")}\n`);
			}
			if (report.realSummary !== undefined) {
				process.stdout.write(`  Live:    ${report.realSummary}\n`);
			}
		}
	}

	await stopTestPostgres();
	process.exit(hasFailure ? 1 : 0);
};

try {
	await main();
} finally {
	await stopTestPostgres();
}
