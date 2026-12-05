import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import {
	type ClientMessageId,
	newId,
} from "../../packages/contract/src/ids.ts";
import type { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { versionHeaders } from "../../packages/contract/src/version.ts";
import { runMachine } from "../../src/machine/run-machine.ts";
import { createLogger } from "../../src/runtime/log.ts";
import { burstWord } from "./agent.ts";
import {
	allStats,
	type Database,
	databaseCounters,
	headroom,
	machineMeter,
	now,
	roundTripMs,
	type Server,
	startDatabase,
	startDelayProxy,
	startServer,
	startWorkers,
	type Worker,
	waitUntil,
} from "./cluster.ts";
import { startFaultProxy } from "./fault-proxy.ts";
import {
	type Buckets,
	createHistogram,
	mergeBuckets,
	type Summary,
} from "./histogram.ts";
import { percentiles, type Report, table } from "./report.ts";
import {
	type Api,
	apiAt,
	inBatches,
	type RoomPlan,
	range,
	seedFeedAccounts,
	seedRooms,
} from "./seed.ts";
import { shareRate, split } from "./share.ts";
import type { WorkerStats } from "./worker.ts";

export type Common = {
	databaseUrl: string | undefined;
	dbSocket: boolean;
	pgFlags: string[];
	dbDelayMs: number;
	workers: number;
	addresses: string[];
	port: number;
	out: string;
	serverRoot: string;
	serverFlags: string[];
	browserRetryMs: number;
	openPerSecond: number;
};

type Stage = {
	db: Database;
	serverDbUrl: string;
	server: Server;
	workers: Worker[];
	api: Api;
	admin: string;
	lobby: string;
	restart(): Promise<Server>;
	close(): Promise<void>;
};

const sh = (command: string, args: string[]) => {
	try {
		return execFileSync(command, args, { encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
};

export const describeEnvironment = async (common: Common, report: Report) => {
	const commit = sh("git", [
		"-C",
		common.serverRoot,
		"rev-parse",
		"--short",
		"HEAD",
	]);
	const dirty =
		sh("git", [
			"-C",
			common.serverRoot,
			"status",
			"--porcelain",
			"--",
			"src",
			"packages",
		]) !== "";
	report.write(
		table(
			["What", "Value"],
			[
				["CPU", `${cpus()[0]?.model ?? "unknown"}, ${cpus().length} cores`],
				["Memory", `${(totalmem() / 1024 ** 3).toFixed(0)} GB`],
				["OS", `${sh("uname", ["-sr"])}`],
				["Node", process.version],
				["Server commit", `${commit}${dirty ? " (with local changes)" : ""}`],
				["ulimit -n", sh("sh", ["-c", "ulimit -n"])],
				[
					"Load average at start",
					loadavg()
						.map((value) => value.toFixed(1))
						.join(" "),
				],
				["Workers", String(common.workers)],
				["Client source addresses", common.addresses.join(", ") || "default"],
				["Extra delay to Postgres", `${common.dbDelayMs} ms each way`],
				["Server to Postgres", common.dbSocket ? "Unix socket" : "TCP"],
				[
					"Proxy variables",
					"removed from the server and generator processes; each generator confirms it has none",
				],
				[
					"Ephemeral ports",
					`${sh("sysctl", ["-n", "net.inet.ip.portrange.first"])}–${sh("sysctl", ["-n", "net.inet.ip.portrange.last"])}`,
				],
				["Open files allowed (system)", sh("sysctl", ["-n", "kern.maxfiles"])],
			],
		),
	);
};

const openStage = async (common: Common, report: Report): Promise<Stage> => {
	const db = await startDatabase(common.databaseUrl, {
		socket: common.dbSocket,
		flags: common.pgFlags,
		logFile: join(common.out, "postgres.log"),
	});
	const proxy =
		common.dbDelayMs > 0
			? await startDelayProxy(db.url, common.dbDelayMs)
			: undefined;
	const serverDbUrl = proxy?.url ?? db.url;
	const rtt = await roundTripMs(serverDbUrl, 1000);
	report.write(
		`PostgreSQL ${db.version}${common.databaseUrl === undefined ? " (embedded, default durability)" : ""}. SELECT 1 round trip from Node: p50 ${rtt.p50.toFixed(3)} ms, p99 ${rtt.p99.toFixed(3)} ms.`,
	);
	const dataDir = mkdtempSync(join(tmpdir(), "pupa-load-data-"));
	const logFile = join(common.out, "server.log");
	const launch = () =>
		startServer({
			databaseUrl: serverDbUrl,
			port: common.port,
			dataDir,
			root: common.serverRoot,
			nodeFlags: common.serverFlags,
			logFile,
		});
	let server = await launch();
	const workers = await startWorkers(common.workers, {
		kind: "init",
		host: "127.0.0.1",
		port: common.port,
		addresses: common.addresses,
		browserRetryMs: common.browserRetryMs,
	});
	const api = apiAt(server.url);
	const admin = await api.setup();
	const lobby = await api.createRoom(admin, "Lobby");
	const stage: Stage = {
		db,
		serverDbUrl,
		server,
		workers,
		api,
		admin,
		lobby,
		restart: async () => {
			server = await launch();
			stage.server = server;
			return server;
		},
		close: async () => {
			for (const worker of workers) worker.stop();
			await stage.server.kill("SIGTERM");
			proxy?.stop();
			await db.stop();
			rmSync(dataDir, { recursive: true, force: true });
		},
	};
	return stage;
};

const merged = (
	stats: readonly WorkerStats[],
	pick: (one: WorkerStats) => Buckets,
): Summary => mergeBuckets(stats.map(pick)).summary();

const sum = (
	stats: readonly WorkerStats[],
	pick: (one: WorkerStats) => number,
) => stats.reduce((total, one) => total + pick(one), 0);

const maxOf = (
	stats: readonly WorkerStats[],
	pick: (one: WorkerStats) => number,
) => stats.reduce((most, one) => Math.max(most, pick(one)), 0);

const counts = (records: readonly Record<string, number>[]) => {
	const total: Record<string, number> = {};
	for (const record of records) {
		for (const [key, value] of Object.entries(record))
			total[key] = (total[key] ?? 0) + value;
	}
	return total;
};

const describeCounts = (record: Record<string, number>) =>
	Object.entries(record)
		.map(([key, value]) => `${key}: ${value}`)
		.join(", ") || "none";

const machineStaleness = async (databaseUrl: string) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const rows = (
			await client.query<{ age: number }>(
				"SELECT extract(epoch FROM now() - last_seen_at::timestamptz)::float8 * 1000 AS age FROM machines WHERE revoked_at IS NULL AND last_seen_at IS NOT NULL",
			)
		).rows;
		const histogram = createHistogram();
		for (const row of rows) histogram.add(row.age);
		return histogram.summary();
	} finally {
		await client.end();
	}
};

type Window = {
	server: Awaited<ReturnType<Server["window"]>> & object;
	workers: WorkerStats[];
	machineBusyPercent: number;
	postgresCpuPercent: number;
	commitsPerSecond: number;
	seconds: number;
};

const measureWindow = async (
	stage: Stage,
	during: () => Promise<void>,
): Promise<Window> => {
	const meter = machineMeter(stage.db.postmasterPid);
	await Promise.all(
		stage.workers.map((worker) => worker.ask({ kind: "reset" })),
	);
	await stage.server.window("window-start");
	meter.start();
	const before = await databaseCounters(stage.db.url);
	const started = performance.now();
	await during();
	const seconds = (performance.now() - started) / 1000;
	const server = await stage.server.window("window-end");
	const machine = meter.end();
	const after = await databaseCounters(stage.db.url);
	const workers = await allStats(stage.workers);
	return {
		server,
		workers,
		...machine,
		commitsPerSecond: (after.commits - before.commits) / seconds,
		seconds,
	};
};

// 1. Idle connections at increasing counts.
export const connections = async (
	common: Common,
	report: Report,
	{
		kind,
		steps,
		holdSeconds,
		sessionsPerAccount,
		feedsPerSession,
	}: {
		kind: "feed" | "machine";
		steps: number[];
		holdSeconds: number;
		sessionsPerAccount: number;
		feedsPerSession: number;
	},
) => {
	const stage = await openStage(common, report);
	const most = Math.max(...steps);
	try {
		let targets: {
			open(from: number, to: number): Promise<Record<string, number>>;
		};
		if (kind === "feed") {
			const perAccount = sessionsPerAccount * feedsPerSession;
			const accounts = await seedFeedAccounts(
				stage.api,
				stage.admin,
				stage.lobby,
				Math.ceil(most / perAccount),
				sessionsPerAccount,
			);
			const feeds = accounts.flatMap((account) =>
				account.sessions.flatMap((cookie) =>
					range(feedsPerSession).map(() => ({
						deliveryId: account.room,
						cookie,
					})),
				),
			);
			targets = {
				open: async (from, to) => {
					const parts = split(feeds.slice(from, to), stage.workers.length);
					const answers = await Promise.all(
						stage.workers.map((worker, index) =>
							worker.ask<Record<string, number>>({
								kind: "feeds-open",
								feeds: parts[index] ?? [],
								perSecond: common.openPerSecond / stage.workers.length,
							}),
						),
					);
					return counts(answers);
				},
			};
		} else {
			const machines = await inBatches(range(most), 16, (index) =>
				stage.api.createMachine(stage.admin, `m${index}`),
			);
			targets = {
				open: async (from, to) => {
					const parts = split(machines.slice(from, to), stage.workers.length);
					const ready = await Promise.all(
						stage.workers.map((worker, index) =>
							worker.ask<number>({
								kind: "machines-start",
								tokens: (parts[index] ?? []).map((machine) => machine.token),
								perSecond: common.openPerSecond / stage.workers.length,
							}),
						),
					);
					return { ready: ready.reduce((total, one) => total + one, 0) };
				},
			};
		}
		await sleep(3000);
		const base = await stage.server.heap();
		report.write(
			`Before any ${kind} connection: RSS ${base.rssMb.toFixed(1)} MB, heap used ${base.heapUsedMb.toFixed(1)} MB after GC, ${base.sockets} sockets, ${base.fds} file descriptors.`,
		);
		const rows = report.table([
			"Connections",
			"Open",
			"Answers / events",
			"Open time (s)",
			"RSS (MB)",
			"Heap (MB)",
			"RSS per conn (KB)",
			"Heap per conn (KB)",
			"FDs",
			"Server CPU % / loop busy %",
			"Loop delay p99 (ms)",
			"Loop delay max (ms)",
			kind === "feed"
				? "Heartbeat gap p50/p99/max (s)"
				: "Last-seen age p50/p99/max (s)",
			"DB commits/s",
			"Postgres CPU %",
			"Machine busy %",
			"Worker max CPU / loop p99 (ms)",
			"Headroom: refused plain connects / open files (system)",
		]);
		let opened = 0;
		for (const step of steps) {
			const openStarted = performance.now();
			const answers = await targets.open(opened, step);
			const openSeconds = (performance.now() - openStarted) / 1000;
			const afterRamp = await headroom(common.port);
			opened = step;
			await sleep(5000);
			const heap = await stage.server.heap();
			const window = await measureWindow(stage, () =>
				sleep(holdSeconds * 1000),
			);
			const open =
				kind === "feed"
					? sum(window.workers, (one) => one.feeds.open)
					: sum(window.workers, (one) => one.machines.ready);
			const refused = counts(window.workers.map((one) => one.feeds.refused));
			const gap =
				kind === "feed"
					? merged(window.workers, (one) => one.heartbeatGap)
					: await machineStaleness(stage.db.url);
			const machineEvents = counts(
				window.workers.map((one) => one.machines.events),
			);
			const room = await headroom(common.port);
			rows.row([
				step,
				open,
				describeCounts(
					kind === "feed"
						? { ...answers, ...refused }
						: { ...answers, ...machineEvents },
				),
				openSeconds,
				heap.rssMb,
				heap.heapUsedMb,
				((heap.rssMb - base.rssMb) * 1024) / step,
				((heap.heapUsedMb - base.heapUsedMb) * 1024) / step,
				heap.fds,
				`${window.server.cpuPercent.toFixed(0)} / ${(window.server.loopBusy * 100).toFixed(0)}`,
				window.server.eventLoopP99Ms,
				window.server.eventLoopMaxMs,
				`${(gap.p50 / 1000).toFixed(1)} / ${(gap.p99 / 1000).toFixed(1)} / ${(gap.max / 1000).toFixed(1)}`,
				window.commitsPerSecond,
				window.postgresCpuPercent,
				window.machineBusyPercent,
				`${maxOf(window.workers, (one) => one.process.cpuPercent).toFixed(0)}% / ${maxOf(window.workers, (one) => one.process.eventLoopP99Ms).toFixed(0)}`,
				`${afterRamp.refused + room.refused} of ${afterRamp.attempts + room.attempts} / ${Math.max(afterRamp.openFiles, room.openFiles)} of ${room.maxFiles}`,
			]);
			const starved = afterRamp.refused + room.refused > 0;
			const broke = open < step * 0.99;
			const late = gap.max > 35_000 || window.server.eventLoopP99Ms > 100;
			if (starved || broke || late) {
				rows.end();
				report.write(
					starved
						? `Stopped after ${step}: the clients left this computer without free ephemeral ports, so other programs could not connect. This step's numbers do not count.`
						: `Stopped after ${step}: ${broke ? `only ${open} of ${step} connections are open` : "heartbeats or the event loop fell behind"}.`,
				);
				break;
			}
		}
		rows.end();
	} finally {
		await stage.close();
	}
};

type Rooms = { plans: RoomPlan[] };

const openRooms = async (
	stage: Stage,
	common: Common,
	rooms: number,
	people: number,
	agents: number,
): Promise<Rooms> => {
	const plans = await seedRooms(stage.api, stage.workers, {
		rooms,
		people,
		agents,
		admin: stage.admin,
		lobby: stage.lobby,
		machinesPerSecond: common.openPerSecond,
	});
	const seats = seatsByWorker(stage, { plans });
	await Promise.all(
		stage.workers.map((worker, index) =>
			worker.ask({
				kind: "feeds-open",
				feeds: seats[index] ?? [],
				perSecond: common.openPerSecond / stage.workers.length,
			}),
		),
	);
	return { plans };
};

// The posting seats of the rooms each generator holds.
const seatsByWorker = (stage: Stage, rooms: Rooms) =>
	split(rooms.plans, stage.workers.length).map((plans) =>
		plans.flatMap((plan) => plan.seats),
	);

// Waits until no fake agent is running and the feeds have received
// nothing new for a second.
const drain = async (stage: Stage, limitMs = 120_000) => {
	let previous = -1;
	let quietSince = performance.now();
	await waitUntil(async () => {
		const stats = await allStats(stage.workers);
		const busy = sum(stats, (one) => one.machines.active) > 0;
		const received = sum(stats, (one) => one.feeds.received);
		if (busy || received !== previous) quietSince = performance.now();
		previous = received;
		return performance.now() - quietSince >= 1000;
	}, limitMs);
};

// Posts at the given total rate. With fewer rooms than generators, the
// generators that hold no room post nothing and the others post it all.
const post = (
	stage: Stage,
	rooms: Rooms,
	options: {
		perSecond: number;
		seconds: number;
		mentionShare: number;
		steps: number;
		stepEveryMs: number;
	},
) => {
	const seats = seatsByWorker(stage, rooms);
	const rates = shareRate(
		seats.map((held) => held.length),
		options.perSecond,
	);
	return Promise.all(
		stage.workers.map((worker, index) => {
			const held = seats[index] ?? [];
			if (held.length === 0) return Promise.resolve(null);
			return worker.ask({
				kind: "post",
				seats: held,
				perSecond: rates[index] ?? 0,
				seconds: options.seconds,
				mentionShare: options.mentionShare,
				steps: options.steps,
				stepEveryMs: options.stepEveryMs,
			});
		}),
	);
};

// 2. Delivery latency in rooms of people and agents.
export const latency = async (
	common: Common,
	report: Report,
	options: {
		rooms: number;
		people: number;
		agents: number;
		rates: number[];
		seconds: number;
		mentionShare: number;
		steps: number;
		stepEveryMs: number;
		burstSteps: number;
		burstEveryMs: number;
	},
) => {
	const stage = await openStage(common, report);
	try {
		const rooms = await openRooms(
			stage,
			common,
			options.rooms,
			options.people,
			options.agents,
		);
		report.write(
			`${options.rooms} rooms of ${options.people} people and ${options.agents} agents: ${options.rooms * options.people} room feeds and ${options.rooms * Math.min(options.people, options.agents)} machine connections. ${Math.round(options.mentionShare * 100)}% of messages mention an agent, which streams ${options.steps} steps ${options.stepEveryMs} ms apart and then replies.`,
		);
		await post(stage, rooms, { ...options, perSecond: 5, seconds: 5 });
		await drain(stage);
		const rows = report.table([
			"Target msg/s",
			"Acked msg/s",
			"Events delivered/s",
			"Message p50/p95/p99/max (ms)",
			"Agent step p50/p95/p99/max (ms)",
			"Agent reply p50/p95/p99/max (ms)",
			"POST response p50/p95/p99/max (ms)",
			"Failed posts",
			"Lost+dup",
			"Server CPU % / loop busy %",
			"Loop delay p99 (ms)",
			"DB commits/s",
			"Postgres CPU %",
			"Machine busy %",
			"Worker max CPU / max lateness (ms)",
		]);
		for (const rate of options.rates) {
			const window = await measureWindow(stage, async () => {
				await post(stage, rooms, { ...options, perSecond: rate });
				await drain(stage);
			});
			const { workers } = window;
			const message = merged(workers, (one) => one.latency.message);
			const step = merged(workers, (one) => one.latency.step);
			const reply = merged(workers, (one) => one.latency.reply);
			const response = merged(workers, (one) => one.posts.response);
			const refused = counts(workers.map((one) => one.posts.refused));
			const network = sum(workers, (one) => one.posts.network);
			const failed =
				sum(workers, (one) => one.posts.sent) -
				sum(workers, (one) => one.posts.acked);
			rows.row([
				rate,
				sum(workers, (one) => one.posts.acked) / options.seconds,
				sum(workers, (one) => one.feeds.received) / window.seconds,
				percentiles(message),
				percentiles(step),
				percentiles(reply),
				percentiles(response),
				failed === 0
					? "0"
					: `${failed} (${describeCounts({ ...refused, ...(network > 0 ? { network } : {}) })})`,
				sum(workers, (one) => one.feeds.lost + one.feeds.duplicates),
				`${window.server.cpuPercent.toFixed(0)} / ${(window.server.loopBusy * 100).toFixed(0)}`,
				window.server.eventLoopP99Ms,
				window.commitsPerSecond,
				window.postgresCpuPercent,
				window.machineBusyPercent,
				`${maxOf(workers, (one) => one.process.cpuPercent).toFixed(0)}% / ${maxOf(workers, (one) => one.posts.lateMs).toFixed(0)}`,
			]);
			if (
				message.p99 > 2000 ||
				failed > sum(workers, (one) => one.posts.sent) * 0.01
			) {
				rows.end();
				report.write(
					`Stopped after ${rate} messages/s: ${failed > 0 ? "posts failed" : "message p99 passed 2 s"}.`,
				);
				break;
			}
		}
		rows.end();

		// One agent streams many small steps into one room, first alone, then
		// while the other rooms talk at the middle rate.
		const burstRows: (string | number)[][] = [];
		const middle = options.rates[Math.floor(options.rates.length / 2)] ?? 0;
		for (const background of [0, middle]) {
			const seat = rooms.plans[0]?.seats[0];
			if (seat === undefined) break;
			const owner = stage.workers[0];
			if (owner === undefined) break;
			const window = await measureWindow(stage, async () => {
				const talking =
					background > 0
						? post(stage, rooms, {
								...options,
								perSecond: background,
								seconds: (options.burstSteps * options.burstEveryMs) / 1000 + 5,
							})
						: Promise.resolve([]);
				await owner.ask({
					kind: "say",
					seat,
					body: `@agent0 steps=${options.burstSteps} every=${options.burstEveryMs} ${burstWord}`,
				});
				await talking;
				await drain(stage);
			});
			// Only the burst's own steps, at every feed of its room.
			const step = merged(window.workers, (one) => one.latency.burst);
			burstRows.push([
				background,
				`${options.burstSteps} steps, ${options.burstEveryMs} ms apart`,
				`${step.count} of ${options.burstSteps * (rooms.plans[0]?.seats.length ?? 0)}`,
				percentiles(step),
				`${window.server.cpuPercent.toFixed(0)} / ${(window.server.loopBusy * 100).toFixed(0)}`,
				window.server.eventLoopP99Ms,
				window.commitsPerSecond,
			]);
		}
		report.write(
			table(
				[
					"Background msg/s",
					"Burst",
					"Burst step receipts",
					"Step p50/p95/p99/max (ms)",
					"Server CPU % / loop busy %",
					"Loop delay p99 (ms)",
					"DB commits/s",
				],
				burstRows,
			),
		);
	} finally {
		await stage.close();
	}
};

const lastSeqs = async (databaseUrl: string) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const rows = (
			await client.query<{ delivery_id: string; last: number }>(
				"SELECT delivery_id, max(seq) AS last FROM events GROUP BY delivery_id",
			)
		).rows;
		return Object.fromEntries(
			rows.map((row) => [row.delivery_id, Number(row.last)]),
		);
	} finally {
		await client.end();
	}
};

// How many times each posted message is stored.
const storedTokens = async (databaseUrl: string) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const rows = (
			await client.query<{ payload: string }>(
				"SELECT payload FROM events WHERE payload LIKE '%\"kind\":\"message.posted\"%' AND payload LIKE '% n=%'",
			)
		).rows;
		const stored = new Map<string, number>();
		for (const row of rows) {
			const token = /\bn=(w\d+-\d+)/.exec(row.payload)?.[1];
			if (token !== undefined) stored.set(token, (stored.get(token) ?? 0) + 1);
		}
		return stored;
	} finally {
		await client.end();
	}
};

// What became of every run the rooms queued, and how many steps each one
// shows in its room against the steps its agent was asked for.
const runOutcomes = async (databaseUrl: string, asked: number) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const rows = (
			await client.query<{ payload: string }>(
				'SELECT payload FROM events WHERE payload LIKE \'{"kind":"run.%\' ORDER BY delivery_id, seq',
			)
		).rows;
		const last = new Map<string, string>();
		const steps = new Map<string, number>();
		for (const row of rows) {
			const event = JSON.parse(row.payload) as {
				kind: string;
				run?: { id: string };
				runId?: string;
				outcome?: { kind: string; failure?: { reason: string } };
			};
			const runId = event.run?.id ?? event.runId;
			if (runId === undefined) continue;
			if (event.kind === "run.progress") {
				steps.set(runId, (steps.get(runId) ?? 0) + 1);
				continue;
			}
			const outcome = event.outcome;
			last.set(
				runId,
				event.kind !== "run.finished"
					? `unfinished (last ${event.kind})`
					: outcome?.kind === "failed"
						? `failed: ${outcome.failure?.reason}`
						: (outcome?.kind ?? "unknown"),
			);
		}
		const outcomes: Record<string, number> = {};
		for (const outcome of last.values()) {
			outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
		}
		const shown = { asked: 0, fewer: 0, more: 0 };
		for (const runId of last.keys()) {
			const count = steps.get(runId) ?? 0;
			if (count === asked) shown.asked += 1;
			else if (count < asked) shown.fewer += 1;
			else shown.more += 1;
		}
		return { outcomes, shown };
	} finally {
		await client.end();
	}
};

// 3a and 3b. Kill the server, or drop client connections, while rooms talk.
export const recovery = async (
	common: Common,
	report: Report,
	options: {
		mode: "restart" | "drop";
		rooms: number;
		people: number;
		agents: number;
		rate: number;
		seconds: number;
		mentionShare: number;
		steps: number;
		stepEveryMs: number;
		downSeconds: number;
		dropShare: number;
		dropEverySeconds: number;
	},
) => {
	const stage = await openStage(common, report);
	try {
		const rooms = await openRooms(
			stage,
			common,
			options.rooms,
			options.people,
			options.agents,
		);
		await Promise.all(
			stage.workers.map((worker) => worker.ask({ kind: "reset" })),
		);
		const talking = post(stage, rooms, { ...options, perSecond: options.rate });
		const timeline: string[] = [];
		let killedAt = 0;
		let readyAt = 0;
		let startupMs = 0;
		if (options.mode === "restart") {
			await sleep((options.seconds * 1000) / 3);
			killedAt = now();
			await stage.server.kill("SIGKILL");
			timeline.push(
				`killed the server with SIGKILL at ${(options.seconds / 3).toFixed(0)} s`,
			);
			await sleep(options.downSeconds * 1000);
			const restartedAt = now();
			const server = await stage.restart();
			readyAt = now();
			startupMs = readyAt - restartedAt;
			timeline.push(
				`started it again after ${options.downSeconds} s; it listened ${(startupMs / 1000).toFixed(2)} s later (${server.startedMs.toFixed(0)} ms from spawn)`,
			);
		} else {
			const end = performance.now() + options.seconds * 1000;
			let drops = 0;
			while (performance.now() + options.dropEverySeconds * 1000 < end) {
				await sleep(options.dropEverySeconds * 1000);
				const cut = await Promise.all(
					stage.workers.map((worker) =>
						worker.ask<{ feedsDropped: number; socketsDropped: number }>({
							kind: "drop",
							share: options.dropShare,
							machines: true,
						}),
					),
				);
				drops += 1;
				timeline.push(
					`drop ${drops}: cut ${cut.reduce((total, one) => total + one.feedsDropped, 0)} feeds and ${cut.reduce((total, one) => total + one.socketsDropped, 0)} machine sockets`,
				);
			}
		}
		await talking;
		await drain(stage, 180_000);
		const targets = await lastSeqs(stage.db.url);
		const caught = await Promise.all(
			stage.workers.map((worker) =>
				worker.ask<{
					caughtUp: Buckets;
					behind: {
						deliveryId: string;
						lastSeq: number;
						open: boolean;
						target: number;
					}[];
				}>({ kind: "catch-up", targets, timeoutMs: 60_000 }),
			),
		);
		const reconnected =
			options.mode === "restart"
				? await Promise.all(
						stage.workers.map((worker) =>
							worker.ask<{
								feedsBack: Buckets;
								feedsDown: number;
								machinesBack: Buckets;
							}>({ kind: "reconnected-since", since: readyAt }),
						),
					)
				: [];
		const stats = await allStats(stage.workers, true);
		const stored = await storedTokens(stage.db.url);
		const { outcomes, shown } = await runOutcomes(stage.db.url, options.steps);
		const perClient = stats.flatMap((one) => one.feeds.perClient);
		const tokens = stats.flatMap((one) =>
			Object.entries(one.posts.tokens ?? {}),
		);
		const ackedStored = { once: 0, missing: 0, twice: 0 };
		const ambiguous = { stored: 0, missing: 0 };
		for (const [token, outcome] of tokens) {
			const copies = stored.get(token) ?? 0;
			if (outcome === "acked") {
				if (copies === 1) ackedStored.once += 1;
				else if (copies === 0) ackedStored.missing += 1;
				else ackedStored.twice += 1;
			} else if (outcome === "network") {
				if (copies > 0) ambiguous.stored += 1;
				else ambiguous.missing += 1;
			}
		}
		const behind = caught.flatMap((one) => one.behind);
		const feedsBack = mergeBuckets(
			reconnected.map((one) => one.feedsBack),
		).summary();
		const machinesBack = mergeBuckets(
			reconnected.map((one) => one.machinesBack),
		).summary();
		report.write(timeline.map((line) => `- ${line}`).join("\n"));
		report.write(
			table(
				["Measure", "Value"],
				[
					["Room feeds (clients)", perClient.length],
					[
						"Clients that lost at least one event",
						perClient.filter((client) => client.lost > 0).length,
					],
					[
						"Events lost, all clients",
						perClient.reduce((total, client) => total + client.lost, 0),
					],
					[
						"Clients that got a duplicate",
						perClient.filter((client) => client.duplicates > 0).length,
					],
					[
						"Duplicate events, all clients",
						perClient.reduce((total, client) => total + client.duplicates, 0),
					],
					["Clients still behind 60 s after the last post", behind.length],
					["Feed reconnects", sum(stats, (one) => one.feeds.reconnects)],
					[
						"Feed answers other than 200",
						describeCounts(counts(stats.map((one) => one.feeds.refused))),
					],
					["Posts acked (201)", sum(stats, (one) => one.posts.acked)],
					[
						"Acked posts stored once / missing / more than once",
						`${ackedStored.once} / ${ackedStored.missing} / ${ackedStored.twice}`,
					],
					[
						"Posts with a network error: stored anyway / not stored",
						`${ambiguous.stored} / ${ambiguous.missing}`,
					],
					[
						"Posts refused",
						describeCounts(counts(stats.map((one) => one.posts.refused))),
					],
					[
						"Agent runs: jobs started / results sent",
						`${sum(stats, (one) => one.machines.jobs)} / ${sum(stats, (one) => one.machines.results)}`,
					],
					["Runs by last stored state", describeCounts(outcomes)],
					[
						`Runs whose room shows exactly / fewer than / more than ${options.steps} steps`,
						`${shown.asked} / ${shown.fewer} / ${shown.more}`,
					],
					[
						"Machine program events",
						describeCounts(counts(stats.map((one) => one.machines.events))),
					],
					...(options.mode === "restart"
						? ([
								["Server start to listening (ms)", startupMs],
								["Kill to listening (ms)", readyAt - killedAt],
								[
									"Feeds reconnected after listening p50/p95/p99/max (ms)",
									percentiles(feedsBack),
								],
								[
									"Feeds not reconnected",
									reconnected.reduce((total, one) => total + one.feedsDown, 0),
								],
								[
									"Machines reported programs after listening p50/p95/p99/max (ms)",
									percentiles(machinesBack),
								],
								[
									"Kill to every feed back (ms)",
									readyAt - killedAt + feedsBack.max,
								],
								[
									"Kill to every machine back (ms)",
									readyAt - killedAt + machinesBack.max,
								],
							] as [string, string | number][])
						: []),
				],
			),
		);
		if (behind.length > 0) {
			report.write(
				`Clients still behind (first 10): ${JSON.stringify(behind.slice(0, 10))}`,
			);
		}
	} finally {
		await stage.close();
	}
};

const countIn = async (databaseUrl: string, like: string) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		return Number(
			(
				await client.query<{ count: string }>(
					"SELECT count(*) AS count FROM events WHERE payload LIKE $1",
					[like],
				)
			).rows[0]?.count ?? 0,
		);
	} finally {
		await client.end();
	}
};

// 3c. A post whose first attempt was stored but whose answer never came
// back, sent again.
export const retry = async (common: Common, report: Report) => {
	const stage = await openStage(common, report);
	const proxy = await startFaultProxy(stage.server.url);
	const rows: (string | number)[][] = [];
	try {
		const person = stage.admin;
		const room = await stage.api.createRoom(person, "Retry room");
		const machine = await stage.api.createMachine(person, "retry-machine");
		const stop = new AbortController();
		const events: string[] = [];
		const running = runMachine({
			serverUrl: proxy.url,
			token: machine.token as MachineToken,
			workspacesRoot: mkdtempSync(join(tmpdir(), "pupa-load-retry-")),
			runners: {
				"claude-code": async (job, emit) => {
					const asked = job.prompt.slice(
						job.prompt.lastIndexOf("Request to act on:"),
					);
					const steps = Number(/steps=(\d+)/.exec(asked)?.[1] ?? 3);
					for (let step = 0; step < steps; step += 1) {
						emit({ kind: "note", text: `retry-step ${step}` });
						await sleep(20);
					}
					return { reply: "retry-reply" };
				},
			},
			log: createLogger((line) =>
				events.push((JSON.parse(line) as { event: string }).event),
			),
			signal: stop.signal,
			probe: async () => readyReport(),
			childrenDir: mkdtempSync(join(tmpdir(), "pupa-load-retry-children-")),
		});
		await waitUntil(() => events.includes("machine.programs_reported"), 30_000);
		await stage.api.addAgent(person, room, "agent0", machine.id);

		const send = async (
			body: string,
			clientMessageId: ClientMessageId,
			timeoutMs?: number,
		) => {
			try {
				const response = await fetch(
					`${proxy.url}/api/deliveries/${room}/messages`,
					{
						method: "POST",
						headers: {
							cookie: person,
							"content-type": "application/json",
							...versionHeaders("web"),
						},
						body: JSON.stringify({ body, clientMessageId }),
						...(timeoutMs === undefined
							? {}
							: { signal: AbortSignal.timeout(timeoutMs) }),
					},
				);
				await response.body?.cancel();
				return String(response.status);
			} catch (error) {
				return error instanceof Error ? error.name : "error";
			}
		};

		// The page: fetch has no timeout, so a lost answer is a network error
		// and the composer keeps the text; the person sends it again, with the
		// same client ID.
		for (const [label, fault, timeoutMs] of [
			[
				"page: answer lost after the server stored the message",
				{ action: "lose" as const },
				undefined,
			],
			[
				"page: answer held 3 s, client gives up after 1 s",
				{ action: "hold" as const, holdMs: 3000 },
				1000,
			],
		] as const) {
			const body = `retry check ${label.length}-${Date.now()}`;
			const clientMessageId = newId.clientMessage();
			proxy.add({ method: "POST", path: /\/messages$/, times: 1, ...fault });
			const first = await send(body, clientMessageId, timeoutMs);
			const second = await send(body, clientMessageId);
			await sleep(500);
			rows.push([
				label,
				`${first}, then ${second}`,
				await countIn(stage.db.url, `%"body":"${body}"%`),
				"1",
			]);
		}
		// The same with a mention: each stored copy starts its own run.
		{
			const body = `@agent0 steps=3 retry mention ${Date.now()}`;
			const clientMessageId = newId.clientMessage();
			proxy.add({
				method: "POST",
				path: /\/messages$/,
				times: 1,
				action: "lose",
			});
			const first = await send(body, clientMessageId);
			const second = await send(body, clientMessageId);
			await waitUntil(
				async () =>
					(await countIn(stage.db.url, '%"kind":"run.finished"%')) >= 1,
				30_000,
			);
			// A second run, if one was queued, ends before the machine cases
			// count theirs.
			await sleep(2000);
			rows.push([
				"page: lost answer for a message that mentions an agent",
				`${first}, then ${second}`,
				`${await countIn(stage.db.url, `%"body":"${body}"%`)} messages, ${await countIn(stage.db.url, '%"kind":"run.queued"%')} runs`,
				"1 message, 1 run",
			]);
		}
		// The machine: run-machine.ts retries a step batch or a result with
		// the same body after a network error or its 30 s timeout.
		for (const [label, path, fault] of [
			["machine: steps answer lost", /\/steps$/, { action: "lose" as const }],
			["machine: result answer lost", /\/result$/, { action: "lose" as const }],
			[
				"machine: steps answer held 31 s (past the 30 s timeout)",
				/\/steps$/,
				{ action: "hold" as const, holdMs: 31_000 },
			],
		] as const) {
			const runsBefore = await countIn(stage.db.url, '%"kind":"run.finished"%');
			const stepsBefore = await countIn(stage.db.url, "%retry-step%");
			const repliesBefore = await countIn(stage.db.url, "%retry-reply%");
			const failedBefore = events.filter(
				(event) => event === "machine.post_failed",
			).length;
			proxy.add({ method: "POST", path, times: 1, ...fault });
			await send(`@agent0 steps=3 ${label}`, newId.clientMessage());
			await waitUntil(
				async () =>
					(await countIn(stage.db.url, '%"kind":"run.finished"%')) > runsBefore,
				90_000,
			);
			await sleep(1000);
			const steps = (await countIn(stage.db.url, "%retry-step%")) - stepsBefore;
			const replies =
				(await countIn(stage.db.url, "%retry-reply%")) - repliesBefore;
			rows.push([
				label,
				`${events.filter((event) => event === "machine.post_failed").length - failedBefore} failed attempt, then sent again`,
				`${steps} steps, ${replies} replies`,
				"3 steps, 1 reply",
			]);
		}
		stop.abort();
		await running.catch(() => {});
		report.write(
			table(["Case", "Client saw", "Stored", "Expected if idempotent"], rows),
		);
		report.write(
			`Proxy log: ${proxy.hits
				.filter((hit) => hit.action !== "pass")
				.map(
					(hit) =>
						`${hit.action} ${hit.method} ${hit.path.replace(/[A-Za-z0-9_-]{20,}/g, "…")} ${hit.status}`,
				)
				.join("; ")}`,
		);
	} finally {
		await proxy.close();
		await stage.close();
	}
};

// How long the server takes to start, and how much memory it holds, as
// stored history grows. It reads every event of every room at start.
export const startup = async (
	common: Common,
	report: Report,
	options: { events: number[]; rooms: number; bodyBytes: number },
) => {
	const stage = await openStage(common, report);
	try {
		const rooms = await inBatches(range(options.rooms), 8, async (index) => {
			const id = await stage.api.createRoom(stage.admin, `History ${index}`);
			return id;
		});
		const client = new pg.Client({ connectionString: stage.db.url });
		await client.connect();
		const author = (
			await client.query<{ payload: string }>(
				'SELECT payload FROM events WHERE payload LIKE \'{"kind":"member.joined"%\' LIMIT 1',
			)
		).rows[0];
		const authorId = (
			JSON.parse(author?.payload ?? "{}") as { member?: { id: string } }
		).member?.id;
		if (authorId === undefined)
			throw new Error("No member to write history as.");
		const rows: (string | number)[][] = [];
		let stored = 0;
		let base: { events: number; heapMb: number } | undefined;
		for (const target of options.events) {
			await stage.server.kill("SIGTERM");
			const adding = Math.max(0, target - stored);
			const perRoom = Math.ceil(adding / rooms.length);
			const insertStarted = performance.now();
			for (const room of rooms) {
				if (perRoom === 0) break;
				// Messages with ids msg_<16 digits>, from the room's next seq on.
				await client.query(
					`INSERT INTO events (delivery_id, seq, at, payload)
					 SELECT $1, base.last + n, $2,
					   json_build_object('kind', 'message.posted', 'message', json_build_object(
					     'id', 'msg_' || lpad((base.last + n)::text || lpad(base.room::text, 6, '0'), 16, '0'),
					     'authorId', $3::text, 'body', 'history ' || repeat('x', $4::int), 'mentions', json_build_array()))::text
					 FROM (SELECT coalesce(max(seq), 0) AS last, (SELECT row_id FROM deliveries WHERE id = $1) AS room FROM events WHERE delivery_id = $1) AS base,
					      generate_series(1, $5::int) AS n`,
					[
						room,
						new Date().toISOString(),
						authorId,
						options.bodyBytes,
						perRoom,
					],
				);
			}
			const total = Number(
				(
					await client.query<{ count: string }>(
						"SELECT count(*) AS count FROM events",
					)
				).rows[0]?.count ?? 0,
			);
			stored = total;
			const insertSeconds = (performance.now() - insertStarted) / 1000;
			const started = performance.now();
			const server = await stage.restart();
			const startSeconds = (performance.now() - started) / 1000;
			const heap = await server.heap();
			base ??= { events: total, heapMb: heap.heapUsedMb };
			rows.push([
				total,
				insertSeconds,
				startSeconds,
				heap.rssMb,
				heap.heapUsedMb,
				total === base.events
					? Number.NaN
					: ((heap.heapUsedMb - base.heapMb) * 1024 * 1024) /
						(total - base.events),
			]);
		}
		await client.end();
		report.write(
			`${options.rooms} rooms; each stored event is a message of about ${options.bodyBytes} bytes.`,
		);
		report.write(
			table(
				[
					"Stored events",
					"Insert time (s)",
					"Start to listening (s)",
					"RSS (MB)",
					"Heap after GC (MB)",
					"Heap per added event (bytes)",
				],
				rows,
			),
		);
	} finally {
		await stage.close();
	}
};
