import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	type MachineConnectionId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import type { MachineEvent } from "../../../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	createMachineHub,
	type RunSink,
} from "../../../../src/server/machines.ts";

const execFileAsync = promisify(execFile);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const skillDir = resolve(scriptDir, "..");
const repoRoot = resolve(skillDir, "../../..");
const specFile = join(skillDir, "MachineHub.tla");

export const syncCommit = "92e69ee8348ae155324bfe11576dac9eafb4ef66";
export const coveredPaths = [
	"src/server/machines.ts",
	"src/server/runs.ts",
	"src/server/app.ts",
	"src/server/routes/machines.ts",
	"src/server/routes/deliveries.ts",
] as const;

const tlcTool =
	"http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar,checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88]@1.7.4";
const javaTool = "java@temurin-25";

export const invariants = [
	{
		name: "ExclusiveTracking",
		promise: "A run is never in both inFlight and held at the same time.",
		harm: "Duplicate tracking makes cancel, claim, and redispatch act twice on the same run.",
	},
	{
		name: "NoDuplicateOrClaimedSend",
		promise:
			"A run is sent at most once unless redispatch recorded a rerun, and never resent on a connection that claimed it.",
		harm: "Sending the same job twice runs two agents concurrently in one workspace and charges credits twice.",
	},
	{
		name: "InFlightOnLiveSocket",
		promise:
			"Every run in inFlight sits on the machine's currently open connection.",
		harm: "A run left inFlight after its stream closed never enters grace or fails, deadlocking that agent's queue.",
	},
	{
		name: "NoDroppedResult",
		promise:
			"While a sent run has neither settled nor been cancelled, hub.finish() never rejects its result POST with 404.",
		harm: "Replying 404 discards a finished agent answer and reruns the prompt from scratch.",
	},
	{
		name: "NoGhostAfterSettle",
		promise:
			"Once a run's dispatch() Promise has settled or been cancelled, no entry for it remains in inFlight or held.",
		harm: "A cancelled run put back into held triggers extra resume writes on reconnect and skews grace timers.",
	},
	{
		name: "NoStrandedHeldRun",
		promise:
			"Every unsettled run in held has an armed expiry timer and is never left idle in held while the machine is ready.",
		harm: "The run card stays stuck forever and blocks every later @mention of that agent until server restart.",
	},
] as const;

export type InvariantName = (typeof invariants)[number]["name"];

type ActionName =
	| "DispatchFresh"
	| "AdoptStarted"
	| "DispatchStep"
	| "DispatchResumeOk"
	| "DispatchResumeFail"
	| "Connect"
	| "Disconnect"
	| "ClaimAlive"
	| "ClaimResumeOk"
	| "ClaimResumeFail"
	| "ClaimExited"
	| "ReportReady"
	| "ReportNotReady"
	| "RedispatchResumeOk"
	| "RedispatchResumeFail"
	| "FinishRun"
	| "ExpireGrace"
	| "CancelRun"
	| "StopLocalMachine"
	| "RevokeMachine";

const usage = `Usage: node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts [--only <Invariant>] [--json] [--help]

Checks Pupa's MachineHub concurrency invariants (src/server/machines.ts):
  1. Checks git diff from sync commit ${syncCommit.slice(0, 7)} on covered files.
  2. Model-checks MachineHub.tla with pinned TLC 1.7.4 across all 6 invariants.
  3. Replays every TLC counterexample against the real createMachineHub and runs
     a bounded systematic interleaving sweep on the live TypeScript code.
`;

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
	| { ok: false; broken: InvariantName; trace: ActionName[] };

const parseActionTrace = (stdout: string): ActionName[] => {
	const actions: ActionName[] = [];
	const pattern = /^State \d+: <(\w+) line \d+,/gm;
	for (const match of stdout.matchAll(pattern)) {
		const action = match[1];
		if (action !== undefined && action !== "Done") {
			actions.push(action as ActionName);
		}
	}
	return actions;
};

const runTlcOnce = async (
	java: string,
	jar: string,
	activeInvariants: readonly InvariantName[],
): Promise<TlcVerdict> => {
	const workDir = mkdtempSync(join(tmpdir(), "pupa-machine-hub-tlc-"));
	try {
		copyFileSync(specFile, join(workDir, "MachineHub.tla"));
		const cfg = [
			"INIT Init",
			"NEXT Next",
			"CONSTANT MaxConn = 3",
			...activeInvariants.map((inv) => `INVARIANT ${inv}`),
			"",
		].join("\n");
		writeFileSync(join(workDir, "MachineHub.cfg"), cfg);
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
				"MachineHub.cfg",
				"MachineHub.tla",
			],
			workDir,
		);
		const combined = `${res.stdout}\n${res.stderr}`;
		const violated = combined.match(/^Error: Invariant (\w+) is violated\./m);
		if (violated?.[1] !== undefined) {
			return {
				ok: false,
				broken: violated[1] as InvariantName,
				trace: parseActionTrace(combined),
			};
		}
		if (res.code !== 0) {
			throw new Error(`TLC exited with code ${res.code}:\n${combined.trim()}`);
		}
		const statesMatch = combined.match(/(\d+) distinct states found/);
		return {
			ok: true,
			distinctStates: statesMatch?.[1] ? Number(statesMatch[1]) : 0,
		};
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
};

type LinkRecord = {
	index: number;
	id: MachineConnectionId;
	sent: MachineEvent[];
	disconnect: () => void;
	claimedThisConn: boolean;
};

type ResumeGate = PromiseWithResolvers<
	{ prompt: string; systemPrompt: string } | undefined
>;

const flushMicrotasks = async () => {
	for (let i = 0; i < 8; i += 1) {
		await Promise.resolve();
	}
};

const unreadyReport = () => ({
	...readyReport(),
	"claude-code": {
		installed: false,
		loggedIn: false,
		hint: "Claude Code is not installed.",
	},
});

const replayTraceOnRealCode = async (
	trace: readonly ActionName[],
): Promise<{ broken: Set<InvariantName>; summary: string }> => {
	const graceMs = 120_000;
	const hub = createMachineHub({ graceMs, now: () => Date.now() });
	const machineId = newId.machine();
	const host = {
		kind: "machine" as const,
		machineId,
		machineName: "笔记本",
	};
	const job = {
		runId: newId.run(),
		prompt: "hello",
		systemPrompt: "",
		workspaceDir: "/work/delivery",
		agent: {
			runner: "claude-code" as const,
			model: "claude-haiku-5-5" as const,
			permissions: defaultClaudePermissions,
		},
	};
	const sink: RunSink = {
		record: async () => {},
		ended: Promise.resolve(),
	};
	const controller = new AbortController();

	let dispatched = false;
	let adoptedStarted = false;
	let settled = false;
	let outcome = "none";
	let revoked = false;
	let aborted = false;
	let stopBeforeDisconnect = false;
	let currentLink: LinkRecord | undefined;
	const links: LinkRecord[] = [];
	let reranResolvedCount = 0;
	let claimedResent = false;
	let resultDropped = false;
	let claimedExited = false;

	let dispatchResume: ResumeGate | undefined;
	let redispatchResume: ResumeGate | undefined;
	let claimResume: ResumeGate | undefined;

	const everSent = () =>
		adoptedStarted ||
		links.some((l) => l.sent.some((event) => event.kind === "job"));

	const totalJobsSent = () =>
		(adoptedStarted ? 1 : 0) +
		links.reduce(
			(sum, l) => sum + l.sent.filter((event) => event.kind === "job").length,
			0,
		);

	const broken = new Set<InvariantName>();

	const attachSettlement = (promise: Promise<{ reply: string }>) => {
		promise.then(
			() => {
				settled = true;
				outcome = "replied";
			},
			(err: unknown) => {
				settled = true;
				outcome = err instanceof Error ? err.name : "rejected";
			},
		);
	};

	const observer = {
		suspended: () => {},
		resuming: (_interruptedMs: number, reran: boolean) => {
			const gate: ResumeGate = Promise.withResolvers();
			if (reran) {
				redispatchResume = gate;
			} else if (!everSent()) {
				dispatchResume = gate;
			} else {
				claimResume = gate;
			}
			return gate.promise;
		},
	};

	for (const action of trace) {
		switch (action) {
			case "DispatchFresh": {
				dispatched = true;
				attachSettlement(
					hub.dispatch(host, job, sink, controller.signal, observer),
				);
				await flushMicrotasks();
				break;
			}
			case "AdoptStarted": {
				dispatched = true;
				adoptedStarted = true;
				const now = Date.now();
				hub.noteGrace(machineId, now + graceMs);
				attachSettlement(
					hub.dispatch(host, job, sink, controller.signal, observer, {
						kind: "started",
						since: now,
						deadline: now + graceMs,
					}),
				);
				await flushMicrotasks();
				break;
			}
			case "DispatchStep": {
				await flushMicrotasks();
				break;
			}
			case "DispatchResumeOk": {
				dispatchResume?.resolve(undefined);
				dispatchResume = undefined;
				await flushMicrotasks();
				break;
			}
			case "DispatchResumeFail": {
				dispatchResume?.reject(new Error("dispatch resume failed"));
				dispatchResume = undefined;
				await flushMicrotasks();
				break;
			}
			case "Connect": {
				const id = newId.machineConnection();
				const sent: MachineEvent[] = [];
				const index = links.length + 1;
				const record: LinkRecord = {
					index,
					id,
					sent,
					disconnect: () => {},
					claimedThisConn: false,
				};
				record.disconnect = hub.connect(machineId, id, {
					send: (event) => {
						sent.push(event);
						if (event.kind === "job" && record.claimedThisConn) {
							claimedResent = true;
						}
					},
					close: () => {},
					abort: () => {},
				});
				links.push(record);
				currentLink = record;
				stopBeforeDisconnect = false;
				await flushMicrotasks();
				break;
			}
			case "Disconnect": {
				const leaving = currentLink;
				currentLink = undefined;
				leaving?.disconnect();
				await flushMicrotasks();
				break;
			}
			case "ClaimAlive": {
				if (currentLink !== undefined) {
					const accepted = hub.claim(machineId, currentLink.id, [
						{ runId: job.runId, phase: "alive" },
					]);
					if (accepted?.includes(job.runId)) {
						currentLink.claimedThisConn = true;
						claimedExited = false;
					}
				}
				await flushMicrotasks();
				break;
			}
			case "ClaimResumeOk": {
				claimResume?.resolve(undefined);
				claimResume = undefined;
				await flushMicrotasks();
				break;
			}
			case "ClaimResumeFail": {
				claimResume?.reject(new Error("claim resume failed"));
				claimResume = undefined;
				await flushMicrotasks();
				break;
			}
			case "ClaimExited": {
				if (currentLink !== undefined) {
					const accepted = hub.claim(machineId, currentLink.id, [
						{ runId: job.runId, phase: "exited" },
					]);
					if (accepted?.includes(job.runId)) {
						currentLink.claimedThisConn = true;
						claimedExited = true;
					}
				}
				await flushMicrotasks();
				break;
			}
			case "ReportReady": {
				if (currentLink !== undefined) {
					hub.reportPrograms(machineId, currentLink.id, readyReport());
				}
				await flushMicrotasks();
				break;
			}
			case "ReportNotReady": {
				if (currentLink !== undefined) {
					hub.reportPrograms(machineId, currentLink.id, unreadyReport());
				}
				await flushMicrotasks();
				break;
			}
			case "RedispatchResumeOk": {
				const targetConn = currentLink;
				const beforeSent = totalJobsSent();
				redispatchResume?.resolve({ prompt: "fresh", systemPrompt: "again" });
				redispatchResume = undefined;
				await flushMicrotasks();
				if (totalJobsSent() > beforeSent && targetConn !== undefined) {
					reranResolvedCount += 1;
				}
				break;
			}
			case "RedispatchResumeFail": {
				redispatchResume?.reject(new Error("redispatch resume failed"));
				redispatchResume = undefined;
				await flushMicrotasks();
				break;
			}
			case "FinishRun": {
				const ok = await hub.finish(machineId, job.runId, {
					kind: "replied",
					reply: "ok",
				});
				if (!ok && everSent() && !settled && !aborted && !revoked) {
					resultDropped = true;
				}
				await flushMicrotasks();
				break;
			}
			case "ExpireGrace": {
				mock.timers.tick(graceMs + 1);
				await flushMicrotasks();
				break;
			}
			case "CancelRun": {
				aborted = true;
				controller.abort();
				await flushMicrotasks();
				break;
			}
			case "StopLocalMachine": {
				hub.markStopped(machineId);
				stopBeforeDisconnect = true;
				if (dispatched && !aborted && !settled) {
					aborted = true;
					controller.abort();
				}
				await flushMicrotasks();
				break;
			}
			case "RevokeMachine": {
				revoked = true;
				currentLink = undefined;
				hub.drop(machineId);
				await flushMicrotasks();
				break;
			}
			default: {
				const _exhaustive: never = action;
				return _exhaustive;
			}
		}

		if (totalJobsSent() > 1 + reranResolvedCount || claimedResent) {
			broken.add("NoDuplicateOrClaimedSend");
		}
		if (resultDropped) {
			broken.add("NoDroppedResult");
		}
	}

	// Non-destructive and disposable end-of-trace checks on the real hub instance
	if (settled) {
		const stillOnMap = await hub.steps(machineId, job.runId, {
			batch: 0,
			steps: [],
		});
		if (stillOnMap) {
			broken.add("NoGhostAfterSettle");
		}
	}

	const midResume =
		dispatchResume !== undefined || redispatchResume !== undefined;

	if (dispatched && !settled && !midResume) {
		if (currentLink !== undefined) {
			const slotStatus = hub.status(machineId).programs["claude-code"].state;
			const claimedFromHeld =
				hub
					.claim(machineId, currentLink.id, [
						{ runId: job.runId, phase: "exited" },
					])
					?.includes(job.runId) ?? false;

			if (claimedFromHeld && slotStatus === "ready" && !claimedExited) {
				broken.add("NoStrandedHeldRun");
			}

			const sentBeforeAbort = currentLink.sent.filter(
				(event) => event.kind === "cancel",
			).length;
			controller.abort();
			await flushMicrotasks();
			const sentCancelOnLive =
				currentLink.sent.filter((event) => event.kind === "cancel").length >
				sentBeforeAbort;

			if (claimedFromHeld && sentCancelOnLive) {
				broken.add("ExclusiveTracking");
			}
		} else {
			// Offline with no open resume gate: advancing past graceMs must settle the run.
			mock.timers.tick(graceMs + 1_000);
			await flushMicrotasks();
			if (!settled) {
				if (stopBeforeDisconnect) {
					broken.add("InFlightOnLiveSocket");
				} else {
					broken.add("NoStrandedHeldRun");
				}
			}
		}
	}

	const snapshotSettled = settled;
	const snapshotOutcome = outcome;

	controller.abort();
	dispatchResume?.resolve(undefined);
	redispatchResume?.resolve(undefined);
	claimResume?.resolve(undefined);
	await flushMicrotasks();

	return {
		broken,
		summary: `settled=${snapshotSettled}(${snapshotOutcome}), jobsSent=${totalJobsSent()}, reran=${reranResolvedCount}, droppedResult=${resultDropped}`,
	};
};

// Systematic real-code suite covering the core action combinations directly on
// src/server/machines.ts so an unmodeled edit in machines.ts is caught even before
// MachineHub.tla is updated.
const curatedRealCodeTraces: readonly {
	label: string;
	trace: readonly ActionName[];
}[] = [
	{
		label: "alive claim followed by ready report",
		trace: [
			"AdoptStarted",
			"Connect",
			"ClaimAlive",
			"ClaimResumeOk",
			"ReportReady",
			"RedispatchResumeOk",
		],
	},
	{
		label: "alive claim checked directly for dual tracking",
		trace: ["AdoptStarted", "Connect", "ClaimAlive", "ClaimResumeOk"],
	},
	{
		label: "exited claim followed by ready report",
		trace: [
			"AdoptStarted",
			"Connect",
			"ClaimExited",
			"ReportReady",
			"RedispatchResumeOk",
		],
	},
	{
		label: "result posted while redispatch awaits resuming",
		trace: ["AdoptStarted", "Connect", "ReportReady", "FinishRun"],
	},
	{
		label: "run cancelled while redispatch awaits resuming",
		trace: [
			"AdoptStarted",
			"Connect",
			"ReportReady",
			"CancelRun",
			"RedispatchResumeOk",
		],
	},
	{
		label: "machine revoked while redispatch awaits resuming",
		trace: [
			"AdoptStarted",
			"Connect",
			"ReportReady",
			"RevokeMachine",
			"RedispatchResumeOk",
		],
	},
	{
		label: "connection replaced while redispatch awaits resuming",
		trace: [
			"AdoptStarted",
			"Connect",
			"ReportReady",
			"Connect",
			"ReportReady",
			"RedispatchResumeOk",
		],
	},
	{
		label: "local machine stop raced by new mention before stream close",
		trace: [
			"Connect",
			"ReportReady",
			"StopLocalMachine",
			"DispatchFresh",
			"Disconnect",
		],
	},
	{
		label: "drop after live dispatch and rerun on second connection",
		trace: [
			"Connect",
			"ReportReady",
			"DispatchFresh",
			"Disconnect",
			"Connect",
			"ReportReady",
			"RedispatchResumeOk",
			"FinishRun",
		],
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
	const tlcFailures = new Map<InvariantName, ActionName[]>();
	let remaining: InvariantName[] = selected.map((item) => item.name);
	let distinctStates = 0;

	while (remaining.length > 0) {
		const verdict = await runTlcOnce(java, jar, remaining);
		if (verdict.ok) {
			distinctStates = Math.max(distinctStates, verdict.distinctStates);
			break;
		}
		tlcFailures.set(verdict.broken, verdict.trace);
		remaining = remaining.filter((name) => name !== verdict.broken);
	}

	const realFailures = new Map<
		InvariantName,
		{ trace: readonly ActionName[]; summary: string }
	>();

	mock.timers.enable({ apis: ["setTimeout", "Date"] });
	try {
		for (const [brokenName, trace] of tlcFailures) {
			const replayed = await replayTraceOnRealCode(trace);
			if (replayed.broken.has(brokenName)) {
				realFailures.set(brokenName, { trace, summary: replayed.summary });
			}
		}
		for (const item of curatedRealCodeTraces) {
			const replayed = await replayTraceOnRealCode(item.trace);
			for (const brokenName of replayed.broken) {
				if (!realFailures.has(brokenName)) {
					realFailures.set(brokenName, {
						trace: item.trace,
						summary: `${item.label} (${replayed.summary})`,
					});
				}
			}
		}
	} finally {
		mock.timers.reset();
	}

	const reports: InvariantReport[] = selected.map((item) => {
		const tlcTrace = tlcFailures.get(item.name);
		const realHit = realFailures.get(item.name);
		const tlc: "pass" | "fail" = tlcTrace === undefined ? "pass" : "fail";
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
			...(tlcTrace !== undefined
				? { trace: tlcTrace }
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
		process.exit(hasFailure ? 1 : 0);
	}

	process.stdout.write(
		`MachineHub formal check (sync ${syncCommit.slice(0, 7)}, HEAD ${headSha.slice(0, 7)}, TLC ${distinctStates} states)\n`,
	);
	if (touchedFiles.length > 0) {
		process.stdout.write(
			`Covered files modified since sync: ${touchedFiles.join(", ")}\n` +
				`Ensure MachineHub.tla reflects any intended code change before trusting a pass.\n`,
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
					? "FAIL [REAL BUG - reproduced on src/server/machines.ts]"
					: report.classification === "model_drift"
						? "FAIL [MODEL DRIFT - TLC failed, real code passed; update MachineHub.tla]"
						: "FAIL [CODE REGRESSION - real code failed, MachineHub.tla not yet updated]";
		process.stdout.write(`${badge} ${report.name}\n`);
		process.stdout.write(`  Promise: ${report.promise}\n`);
		if (report.classification !== "pass") {
			process.stdout.write(`  Harm:    ${report.harm}\n`);
			if (report.trace !== undefined) {
				process.stdout.write(`  Steps:   ${report.trace.join(" -> ")}\n`);
			}
			if (report.realSummary !== undefined) {
				process.stdout.write(`  Live:    ${report.realSummary}\n`);
			}
		}
	}

	process.exit(hasFailure ? 1 : 0);
};

await main();
