// The processes a load test runs: PostgreSQL, the Pupa server (node
// src/server/main.ts, what pnpm start runs after building the page), an
// optional delay proxy between them, and the load generators.
import {
	type ChildProcess,
	execFileSync,
	fork,
	spawn,
} from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	closeSync,
	mkdtempSync,
	openSync,
	readFileSync,
	statSync,
} from "node:fs";
import { createConnection } from "node:net";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { ProbeHeap, ProbeWindow } from "./probe.ts";
import type { WorkerRequest, WorkerStats } from "./worker.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const repoRoot = here("../../");

export const now = () => performance.timeOrigin + performance.now();

// Children get no proxy settings, so no load-test request can go through a
// proxy on this computer, or crowd the connections that proxy serves.
const proxyVariable = /^(https?|all|no)_proxy$|^node_use_env_proxy$/i;
export const childEnv = (): NodeJS.ProcessEnv =>
	Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !proxyVariable.test(name)),
	);

type Pending = Map<
	number,
	{ resolve(value: unknown): void; reject(error: Error): void }
>;

const rpc = (child: ChildProcess) => {
	const pending: Pending = new Map();
	let next = 0;
	child.on(
		"message",
		(message: { id: number; value?: unknown; error?: string }) => {
			const waiter = pending.get(message.id);
			if (waiter === undefined) return;
			pending.delete(message.id);
			if (message.error !== undefined) waiter.reject(new Error(message.error));
			else waiter.resolve(message.value);
		},
	);
	child.once("exit", () => {
		for (const waiter of pending.values()) {
			waiter.reject(new Error("The process exited before it answered."));
		}
		pending.clear();
	});
	return <T>(payload: object): Promise<T> => {
		next += 1;
		const id = next;
		return new Promise<T>((resolve, reject) => {
			pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
			child.send({ id, ...payload });
		});
	};
};

export type Database = {
	url: string;
	postmasterPid: number | undefined;
	version: string;
	stop(): Promise<void>;
};

const freshDatabase = async (adminUrl: string) => {
	const name = `pupa_load_${Date.now().toString(36)}`;
	const client = new pg.Client({ connectionString: adminUrl });
	await client.connect();
	try {
		await client.query(`CREATE DATABASE ${name}`);
		const version = (
			await client.query<{ server_version: string }>("SHOW server_version")
		).rows[0]?.server_version;
		const url = new URL(adminUrl);
		url.pathname = `/${name}`;
		return { url: url.href, version: version ?? "unknown" };
	} finally {
		await client.end();
	}
};

// With no URL, an embedded cluster with PostgreSQL's default durability
// (fsync and synchronous_commit on), unlike the test cluster.
// socket: the server reaches Postgres over a Unix socket. On macOS a TCP
// connect that does not bind first needs a port that is free on every
// address, so once tens of thousands of client sockets hold the ports, the
// server's pool could no longer open a connection to the database.
export const startDatabase = async (
	adminUrl: string | undefined,
	{
		socket = false,
		flags = [],
		logFile,
	}: { socket?: boolean; flags?: readonly string[]; logFile?: string } = {},
): Promise<Database> => {
	if (adminUrl !== undefined) {
		const fresh = await freshDatabase(adminUrl);
		return { ...fresh, postmasterPid: undefined, stop: async () => {} };
	}
	const port = 20000 + Math.floor(Math.random() * 20000);
	const dir = mkdtempSync(join(tmpdir(), "pupa-load-postgres-"));
	const cluster = new EmbeddedPostgres({
		databaseDir: dir,
		user: "pupa",
		password: "pupa",
		port,
		persistent: false,
		initdbFlags: ["--locale=C", "--encoding=UTF8"],
		postgresFlags: [
			"-c",
			"max_connections=200",
			"-c",
			`unix_socket_directories=${dir}`,
			...flags.flatMap((flag) => ["-c", flag]),
		],
		onLog: (message: string) => {
			if (logFile !== undefined) appendFileSync(logFile, `${message}\n`);
		},
		onError: (message: unknown) => {
			if (logFile !== undefined)
				appendFileSync(logFile, `${String(message)}\n`);
		},
	});
	await cluster.initialise();
	await cluster.start();
	const fresh = await freshDatabase(
		socket
			? `postgres://pupa:pupa@localhost:${port}/postgres?host=${encodeURIComponent(dir)}`
			: `postgres://pupa:pupa@127.0.0.1:${port}/postgres`,
	);
	const postmasterPid = Number(
		readFileSync(join(dir, "postmaster.pid"), "utf8").split("\n")[0],
	);
	return { ...fresh, postmasterPid, stop: () => cluster.stop() };
};

// Adds a fixed delay to every chunk each way, so the server sees a
// database that is farther away, as a managed one in the cloud is.
export const startDelayProxy = async (target: string, delayMs: number) => {
	const url = new URL(target);
	const child = fork(
		here("./delay-proxy.ts"),
		[url.hostname, url.port || "5432", String(delayMs)],
		{
			stdio: ["ignore", "pipe", "inherit", "ipc"],
			env: childEnv(),
		},
	);
	const [port] = (await once(child, "message")) as [number];
	url.hostname = "127.0.0.1";
	url.port = String(port);
	return { url: url.href, stop: () => child.kill("SIGTERM") };
};

export const roundTripMs = async (databaseUrl: string, times = 2000) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	const samples: number[] = [];
	try {
		for (let index = 0; index < times; index += 1) {
			const started = performance.now();
			await client.query("SELECT 1");
			samples.push(performance.now() - started);
		}
	} finally {
		await client.end();
	}
	samples.sort((a, b) => a - b);
	return {
		p50: samples[Math.floor(samples.length * 0.5)] ?? Number.NaN,
		p99: samples[Math.floor(samples.length * 0.99)] ?? Number.NaN,
	};
};

export type Server = {
	pid: number;
	url: string;
	startedMs: number;
	window(kind: "window-start"): Promise<null>;
	window(kind: "window-end"): Promise<ProbeWindow>;
	heap(): Promise<ProbeHeap>;
	kill(signal: NodeJS.Signals): Promise<void>;
	exited: Promise<number | null>;
};

export type ServerOptions = {
	databaseUrl: string;
	port: number;
	dataDir: string;
	root: string;
	nodeFlags: readonly string[];
	logFile: string;
};

export const startServer = async (options: ServerOptions): Promise<Server> => {
	const startedAt = now();
	// The server logs to a file, as a deployed one does, so a slow reader
	// never holds it up.
	const logged = openSync(options.logFile, "a");
	const from = statSync(options.logFile).size;
	const child = spawn(
		process.execPath,
		[
			"--expose-gc",
			"--import",
			here("./probe.ts"),
			...options.nodeFlags,
			join(options.root, "src/server/main.ts"),
		],
		{
			cwd: options.root,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? "",
				DATABASE_URL: options.databaseUrl,
				PORT: String(options.port),
				PUPA_HOST: "127.0.0.1",
				PUPA_DATA_DIR: options.dataDir,
			},
			stdio: ["ignore", logged, logged, "ipc"],
		},
	);
	closeSync(logged);
	const listened = await waitUntil(() => {
		if (child.exitCode !== null) return true;
		const text = readFileSync(options.logFile, "utf8").slice(from);
		return text.includes('"event":"server.listening"');
	}, 600_000);
	if (!listened || child.exitCode !== null) {
		throw new Error(`The server did not start. See ${options.logFile}.`);
	}
	const ask = rpc(child);
	const exited = new Promise<number | null>((resolve) => {
		if (child.exitCode !== null) resolve(child.exitCode);
		else child.once("exit", (code) => resolve(code));
	});
	return {
		pid: child.pid ?? -1,
		url: `http://127.0.0.1:${options.port}`,
		startedMs: now() - startedAt,
		window: ((kind: "window-start" | "window-end") =>
			ask({ kind })) as Server["window"],
		heap: () => ask<ProbeHeap>({ kind: "heap" }),
		kill: async (signal) => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			child.kill(signal);
			await exited;
		},
		exited,
	};
};

export type Worker = {
	ask<T>(request: WorkerRequest): Promise<T>;
	stop(): void;
};

export const startWorkers = async (
	count: number,
	init: Extract<WorkerRequest, { kind: "init" }>,
): Promise<Worker[]> => {
	const workers: Worker[] = [];
	for (let index = 0; index < count; index += 1) {
		const child = fork(here("./worker.ts"), [], {
			stdio: ["ignore", "inherit", "inherit", "ipc"],
			execArgv: ["--max-old-space-size=4096"],
			env: childEnv(),
		});
		const call = rpc(child);
		const worker: Worker = {
			ask: <T>(request: WorkerRequest) => call<T>({ request }),
			stop: () => child.kill("SIGTERM"),
		};
		const proxies = await worker.ask<string[]>(init);
		if (proxies.length > 0) {
			throw new Error(`A load generator still has ${proxies.join(", ")}.`);
		}
		workers.push(worker);
	}
	return workers;
};

export const allStats = (workers: readonly Worker[], tokens = false) =>
	Promise.all(
		workers.map((worker) => worker.ask<WorkerStats>({ kind: "stats", tokens })),
	);

const cpuSeconds = (time: string) => {
	const [clock, days] = time.includes("-")
		? [time.split("-")[1] ?? "", Number(time.split("-")[0])]
		: [time, 0];
	let total = 0;
	for (const part of clock.split(":").map(Number)) total = total * 60 + part;
	return total + days * 86400;
};

// CPU seconds of a process and each of its children, by pid, from ps.
const cpuByPid = (rootPid: number): Map<number, number> => {
	const rows = execFileSync("ps", ["-axo", "pid=,ppid=,time="], {
		encoding: "utf8",
	})
		.trim()
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.map(([pid, ppid, time]) => ({
			pid: Number(pid),
			ppid: Number(ppid),
			seconds: cpuSeconds(time ?? "0:0"),
		}));
	const tree = new Set([rootPid]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const row of rows) {
			if (!tree.has(row.pid) && tree.has(row.ppid)) {
				tree.add(row.pid);
				grew = true;
			}
		}
	}
	return new Map(
		rows
			.filter((row) => tree.has(row.pid))
			.map((row) => [row.pid, row.seconds]),
	);
};

// Whole-machine CPU over a window, from os.cpus(), and Postgres's share.
// Postgres backends come and go with the server's pool, so ps is read every
// second and each backend counts from when it was first seen.
export const machineMeter = (postmasterPid: number | undefined) => {
	const machine = () => {
		let busy = 0;
		let total = 0;
		for (const cpu of cpus()) {
			const { user, nice, sys, idle, irq } = cpu.times;
			busy += user + nice + sys + irq;
			total += user + nice + sys + idle + irq;
		}
		return { busy, total, at: performance.now() };
	};
	let from = machine();
	const first = new Map<number, number>();
	const last = new Map<number, number>();
	const sample = (initial = false) => {
		if (postmasterPid === undefined) return;
		for (const [pid, seconds] of cpuByPid(postmasterPid)) {
			if (!first.has(pid)) first.set(pid, initial ? seconds : 0);
			last.set(pid, seconds);
		}
	};
	let timer: ReturnType<typeof setInterval> | undefined;
	return {
		start: () => {
			from = machine();
			first.clear();
			last.clear();
			sample(true);
			timer = setInterval(() => sample(), 1000);
		},
		end: () => {
			clearInterval(timer);
			sample();
			const to = machine();
			const seconds = (to.at - from.at) / 1000;
			let postgres = 0;
			for (const [pid, seconds] of last)
				postgres += seconds - (first.get(pid) ?? 0);
			return {
				machineBusyPercent:
					((to.busy - from.busy) / (to.total - from.total)) * 100,
				postgresCpuPercent:
					postmasterPid === undefined ? Number.NaN : (postgres / seconds) * 100,
			};
		},
	};
};

export const databaseCounters = async (databaseUrl: string) => {
	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const row = (
			await client.query<{ xact_commit: string; tup_inserted: string }>(
				"SELECT xact_commit, tup_inserted FROM pg_stat_database WHERE datname = current_database()",
			)
		).rows[0];
		return {
			commits: Number(row?.xact_commit ?? 0),
			inserted: Number(row?.tup_inserted ?? 0),
		};
	} finally {
		await client.end();
	}
};

// Whether this computer can still open an ordinary connection: a connect
// that does not bind first, as every other program here (and the server's
// pool) makes. A step whose clients leave no free ephemeral port fails it,
// and its numbers do not count.
export const headroom = async (port: number, attempts = 20) => {
	let refused = 0;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		const ok = await new Promise<boolean>((resolve) => {
			const socket = createConnection({ host: "127.0.0.1", port });
			socket.once("connect", () => {
				socket.destroy();
				resolve(true);
			});
			socket.once("error", () => resolve(false));
		});
		if (!ok) refused += 1;
	}
	const sysctl = (name: string) => {
		try {
			return Number(
				execFileSync("sysctl", ["-n", name], { encoding: "utf8" }).trim(),
			);
		} catch {
			return Number.NaN;
		}
	};
	return {
		refused,
		attempts,
		openFiles: sysctl("kern.num_files"),
		maxFiles: sysctl("kern.maxfiles"),
	};
};

export const waitUntil = async (
	check: () => boolean | Promise<boolean>,
	timeoutMs: number,
) => {
	const deadline = performance.now() + timeoutMs;
	while (!(await check())) {
		if (performance.now() > deadline) return false;
		await sleep(50);
	}
	return true;
};

export { repoRoot };
