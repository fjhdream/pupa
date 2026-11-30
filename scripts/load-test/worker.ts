// A load generator process. The orchestrator forks several, so clients
// never share an event loop with the server or with each other. It opens
// room feeds the way a page does, runs real machine programs
// (src/machine/run-machine.ts) with a fake agent, and posts messages on an
// open-loop schedule.
import { mkdtempSync } from "node:fs";
import { Agent, request } from "node:http";
import { createRequire } from "node:module";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunStep } from "../../packages/contract/src/events.ts";
import type { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { runMachine } from "../../src/machine/run-machine.ts";
import { createLogger } from "../../src/runtime/log.ts";
import type { AgentRunner } from "../../src/runtime/runner.ts";
import { createFeed, type Feed, type Stamp } from "./feed.ts";
import { type Buckets, createHistogram } from "./histogram.ts";

export type Seat = {
	deliveryId: string;
	cookie: string;
	agents: readonly string[];
};

export type WorkerRequest =
	| {
			kind: "init";
			host: string;
			port: number;
			addresses: readonly string[];
			browserRetryMs: number;
	  }
	| {
			kind: "feeds-open";
			feeds: readonly { deliveryId: string; cookie: string }[];
			perSecond: number;
	  }
	| { kind: "feeds-close" }
	| {
			kind: "machines-start";
			tokens: readonly string[];
			perSecond: number;
	  }
	| { kind: "machines-stop" }
	| {
			kind: "post";
			seats: readonly Seat[];
			perSecond: number;
			seconds: number;
			mentionShare: number;
			steps: number;
			stepEveryMs: number;
	  }
	| { kind: "say"; seat: Seat; body: string }
	| { kind: "drop"; share: number; machines: boolean }
	| { kind: "reconnected-since"; since: number }
	| {
			kind: "catch-up";
			targets: Record<string, number>;
			timeoutMs: number;
	  }
	| { kind: "reset" }
	| { kind: "stats"; tokens?: boolean };

export type PostOutcome = "acked" | "refused" | "network";

export type WorkerStats = {
	feeds: {
		total: number;
		open: number;
		opened: number;
		received: number;
		duplicates: number;
		lost: number;
		reconnects: number;
		networkErrors: number;
		heartbeats: number;
		refused: Record<string, number>;
		// Per client, for loss and duplicate distributions.
		perClient: {
			lost: number;
			duplicates: number;
			lastSeq: number;
			deliveryId: string;
		}[];
	};
	latency: Record<Stamp, Buckets>;
	heartbeatGap: Buckets;
	posts: {
		sent: number;
		acked: number;
		refused: Record<string, number>;
		network: number;
		response: Buckets;
		lateMs: number;
		tokens?: Record<string, PostOutcome>;
	};
	machines: {
		total: number;
		ready: number;
		jobs: number;
		active: number;
		stepsEmitted: number;
		results: number;
		events: Record<string, number>;
	};
	process: {
		cpuPercent: number;
		eventLoopP99Ms: number;
		eventLoopMaxMs: number;
		rssMb: number;
	};
};

const now = () => performance.timeOrigin + performance.now();
const net = createRequire(import.meta.url)("node:net") as typeof Net;

let host = "127.0.0.1";
let port = 8787;
let addresses: readonly string[] = [];
let browserRetryMs = 3000;
let nextAddress = 0;
const pickAddress = () => {
	if (addresses.length === 0) return undefined;
	const address = addresses[nextAddress % addresses.length];
	nextAddress += 1;
	return address;
};

// runMachine uses fetch, which cannot choose a source address. Its
// sockets come through net.connect, so this spreads them over the loopback
// addresses (one address has about 16k ephemeral ports) and keeps them so
// a drop can cut them. Feeds and posts pass their own createConnection.
const connect = net.connect;
const machineSockets = new Set<Net.Socket>();
const spread = ((...args: Parameters<typeof net.connect>) => {
	const [options] = args;
	if (
		addresses.length > 0 &&
		typeof options === "object" &&
		options !== null &&
		(options as Net.TcpNetConnectOpts).localAddress === undefined
	) {
		(options as Net.TcpNetConnectOpts).localAddress = pickAddress();
	}
	const socket = connect(...args);
	machineSockets.add(socket);
	socket.once("close", () => machineSockets.delete(socket));
	return socket;
}) as typeof net.connect;
net.connect = spread;
net.createConnection = spread;
const directConnection = ((...args: Parameters<typeof net.connect>) =>
	connect(...args)) as typeof net.connect;

const measures = {
	latency: {
		message: createHistogram(),
		step: createHistogram(),
		reply: createHistogram(),
	} satisfies Record<Stamp, ReturnType<typeof createHistogram>>,
	heartbeatGap: createHistogram(),
	postResponse: createHistogram(),
};
let feeds: Feed[] = [];

const posts = {
	sent: 0,
	acked: 0,
	refused: {} as Record<string, number>,
	network: 0,
	lateMs: 0,
	tokens: {} as Record<string, PostOutcome>,
};

const machines = {
	controllers: [] as AbortController[],
	ready: 0,
	reportedAt: [] as number[],
	// Runs the fake agent is working on now. Not reset with the counters.
	active: 0,
	jobs: 0,
	stepsEmitted: 0,
	results: 0,
	events: {} as Record<string, number>,
};

// Readings include the 10 ms between samples; see probe.ts.
const loop = monitorEventLoopDelay({ resolution: 10 });
const lateness = (nanoseconds: number) => Math.max(0, nanoseconds / 1e6 - 10);
loop.enable();
let cpuFrom = process.cpuUsage();
let cpuAt = performance.now();

const paced = async (
	count: number,
	perSecond: number,
	each: (index: number) => Promise<void>,
) => {
	const gapMs = 1000 / perSecond;
	const started = performance.now();
	const pending: Promise<void>[] = [];
	for (let index = 0; index < count; index += 1) {
		const due = started + index * gapMs;
		const wait = due - performance.now();
		if (wait > 1) await sleep(wait);
		pending.push(each(index));
	}
	await Promise.all(pending);
};

const openFeeds = async (
	wanted: readonly { deliveryId: string; cookie: string }[],
	perSecond: number,
) => {
	const statuses: Record<string, number> = {};
	const added: Feed[] = [];
	await paced(wanted.length, perSecond, async (index) => {
		const target = wanted[index];
		if (target === undefined) return;
		const localAddress = pickAddress();
		const feed = createFeed(
			{
				host,
				port,
				deliveryId: target.deliveryId,
				cookie: target.cookie,
				...(localAddress === undefined ? {} : { localAddress }),
			},
			{
				connect: directConnection,
				browserRetryMs,
				now,
				latency: measures.latency,
				heartbeatGap: measures.heartbeatGap,
			},
		);
		added.push(feed);
		const status = await feed.start();
		statuses[String(status)] = (statuses[String(status)] ?? 0) + 1;
	});
	feeds.push(...added);
	return statuses;
};

// The fake agent. The message that mentions it says how many steps to
// stream and how often: "steps=200 every=5".
const fakeRunner =
	(defaults: { steps: number; every: number }): AgentRunner =>
	async (job, emit) => {
		machines.jobs += 1;
		machines.active += 1;
		try {
			const asked = job.prompt.slice(
				job.prompt.lastIndexOf("Request to act on:"),
			);
			const steps = Number(/steps=(\d+)/.exec(asked)?.[1] ?? defaults.steps);
			const every = Number(/every=(\d+)/.exec(asked)?.[1] ?? defaults.every);
			for (let step = 0; step < steps; step += 1) {
				await sleep(every, undefined, { signal: job.signal });
				const note: RunStep = { kind: "note", text: `st=${now()};` };
				emit(note);
				machines.stepsEmitted += 1;
			}
			machines.results += 1;
			return { reply: `rt=${now()}; done` };
		} finally {
			machines.active -= 1;
		}
	};

let runnerDefaults = { steps: 20, every: 50 };

const startMachines = async (tokens: readonly string[], perSecond: number) => {
	const childrenDir = mkdtempSync(join(tmpdir(), "pupa-load-children-"));
	const workspaceDir = mkdtempSync(join(tmpdir(), "pupa-load-workspace-"));
	const readyAll: Promise<void>[] = [];
	await paced(tokens.length, perSecond, async (index) => {
		const token = tokens[index] as MachineToken;
		const controller = new AbortController();
		machines.controllers.push(controller);
		const ready = Promise.withResolvers<void>();
		readyAll.push(ready.promise);
		let reported = false;
		const log = createLogger((line) => {
			const event = (JSON.parse(line) as { event: string }).event;
			machines.events[event] = (machines.events[event] ?? 0) + 1;
			if (event === "machine.programs_reported") {
				machines.reportedAt.push(now());
				if (!reported) {
					reported = true;
					machines.ready += 1;
					ready.resolve();
				}
			}
		});
		void runMachine({
			serverUrl: `http://127.0.0.1:${port}`,
			token,
			workspaceDir,
			runners: { "claude-code": fakeRunner(runnerDefaults) },
			log,
			signal: controller.signal,
			probe: async () => readyReport(),
			childrenDir,
		}).catch((error: unknown) => {
			const name = error instanceof Error ? error.name : "unknown";
			machines.events[`exit.${name}`] =
				(machines.events[`exit.${name}`] ?? 0) + 1;
			ready.resolve();
		});
	});
	await Promise.race([Promise.all(readyAll), sleep(120_000)]);
	return machines.ready;
};

const keepAlive = new Agent({ keepAlive: true, maxSockets: 64 });
keepAlive.createConnection = (options) =>
	directConnection(options as Net.NetConnectOpts);

const postMessage = (seat: Seat, body: string) =>
	new Promise<{ status: number } | { network: true }>((resolve) => {
		const payload = JSON.stringify({ body });
		const localAddress = pickAddress();
		const req = request(
			{
				host,
				port,
				method: "POST",
				path: `/api/deliveries/${seat.deliveryId}/messages`,
				agent: keepAlive,
				headers: {
					host: `127.0.0.1:${port}`,
					cookie: seat.cookie,
					"content-type": "application/json",
					"content-length": Buffer.byteLength(payload),
					[contractHeader]: String(contractVersion.web),
				},
				...(localAddress === undefined ? {} : { localAddress }),
			},
			(res) => {
				res.resume();
				res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
				res.on("error", () => resolve({ network: true }));
			},
		);
		req.on("error", () => resolve({ network: true }));
		req.end(payload);
	});

let tokenCounter = 0;
const workerTag = `w${process.pid}`;

const say = async (seat: Seat, body: string, scheduled: number) => {
	tokenCounter += 1;
	const token = `${workerTag}-${tokenCounter}`;
	posts.sent += 1;
	const sentAt = now();
	posts.lateMs = Math.max(posts.lateMs, sentAt - scheduled);
	const outcome = await postMessage(
		seat,
		`lt=${scheduled}; n=${token} ${body}`,
	);
	measures.postResponse.add(now() - sentAt);
	if ("network" in outcome) {
		posts.network += 1;
		posts.tokens[token] = "network";
	} else if (outcome.status === 201) {
		posts.acked += 1;
		posts.tokens[token] = "acked";
	} else {
		const key = String(outcome.status);
		posts.refused[key] = (posts.refused[key] ?? 0) + 1;
		posts.tokens[token] = "refused";
	}
	return token;
};

const postFor = async (job: Extract<WorkerRequest, { kind: "post" }>) => {
	runnerDefaults = { steps: job.steps, every: job.stepEveryMs };
	const endAt = performance.now() + job.seconds * 1000;
	const pending = new Set<Promise<unknown>>();
	let next = performance.now();
	while (next < endAt && job.perSecond > 0) {
		const wait = next - performance.now();
		if (wait > 1) await sleep(wait);
		const seat = job.seats[Math.floor(Math.random() * job.seats.length)];
		if (seat !== undefined) {
			const mention =
				seat.agents.length > 0 && Math.random() < job.mentionShare
					? `@${seat.agents[Math.floor(Math.random() * seat.agents.length)]} steps=${job.steps} every=${job.stepEveryMs} `
					: "";
			const scheduled = performance.timeOrigin + next;
			const sending = say(seat, `${mention}hello`, scheduled);
			pending.add(sending);
			void sending.finally(() => pending.delete(sending));
		}
		// Poisson arrivals.
		next += (-Math.log(1 - Math.random()) / job.perSecond) * 1000;
	}
	await Promise.all(pending);
};

const stats = (withTokens: boolean): WorkerStats => {
	const seconds = (performance.now() - cpuAt) / 1000;
	const cpu = process.cpuUsage(cpuFrom);
	const refused: Record<string, number> = {};
	const totals = {
		opened: 0,
		received: 0,
		duplicates: 0,
		lost: 0,
		reconnects: 0,
		networkErrors: 0,
		heartbeats: 0,
	};
	for (const feed of feeds) {
		const { counters } = feed;
		totals.opened += counters.opened;
		totals.received += counters.received;
		totals.duplicates += counters.duplicates;
		totals.lost += counters.lost;
		totals.reconnects += counters.reconnects;
		totals.networkErrors += counters.networkErrors;
		totals.heartbeats += counters.heartbeats;
		for (const [status, count] of Object.entries(counters.refused)) {
			refused[status] = (refused[status] ?? 0) + count;
		}
	}
	return {
		feeds: {
			total: feeds.length,
			open: feeds.filter((feed) => feed.isOpen()).length,
			...totals,
			refused,
			perClient: feeds.map((feed) => ({
				lost: feed.counters.lost,
				duplicates: feed.counters.duplicates,
				lastSeq: feed.lastSeq(),
				deliveryId: feed.target.deliveryId,
			})),
		},
		latency: {
			message: measures.latency.message.buckets(),
			step: measures.latency.step.buckets(),
			reply: measures.latency.reply.buckets(),
		},
		heartbeatGap: measures.heartbeatGap.buckets(),
		posts: {
			sent: posts.sent,
			acked: posts.acked,
			refused: posts.refused,
			network: posts.network,
			response: measures.postResponse.buckets(),
			lateMs: posts.lateMs,
			...(withTokens ? { tokens: posts.tokens } : {}),
		},
		machines: {
			total: machines.controllers.length,
			ready: machines.ready,
			jobs: machines.jobs,
			active: machines.active,
			stepsEmitted: machines.stepsEmitted,
			results: machines.results,
			events: machines.events,
		},
		process: {
			cpuPercent: ((cpu.user + cpu.system) / 1e6 / seconds) * 100,
			eventLoopP99Ms: lateness(loop.percentile(99)),
			eventLoopMaxMs: lateness(loop.max),
			rssMb: process.memoryUsage().rss / 1024 / 1024,
		},
	};
};

const reset = () => {
	for (const histogram of [
		...Object.values(measures.latency),
		measures.heartbeatGap,
		measures.postResponse,
	]) {
		histogram.clear();
	}
	for (const feed of feeds) {
		const { counters } = feed;
		counters.received = 0;
		counters.duplicates = 0;
		counters.lost = 0;
		counters.reconnects = 0;
		counters.networkErrors = 0;
		counters.heartbeats = 0;
		counters.refused = {};
	}
	posts.sent = 0;
	posts.acked = 0;
	posts.refused = {};
	posts.network = 0;
	posts.lateMs = 0;
	posts.tokens = {};
	for (const key of Object.keys(machines.events)) delete machines.events[key];
	machines.jobs = 0;
	machines.reportedAt = [];
	machines.stepsEmitted = 0;
	machines.results = 0;
	loop.reset();
	cpuFrom = process.cpuUsage();
	cpuAt = performance.now();
};

const handle = async (message: WorkerRequest): Promise<unknown> => {
	switch (message.kind) {
		case "init":
			host = message.host;
			port = message.port;
			addresses = message.addresses;
			browserRetryMs = message.browserRetryMs;
			return Object.keys(process.env).filter((name) =>
				/^(https?|all)_proxy$/i.test(name),
			);
		case "feeds-open":
			return openFeeds(message.feeds, message.perSecond);
		case "feeds-close":
			for (const feed of feeds) feed.stop();
			feeds = [];
			return null;
		case "machines-start":
			return startMachines(message.tokens, message.perSecond);
		case "machines-stop":
			for (const controller of machines.controllers) controller.abort();
			machines.controllers = [];
			machines.ready = 0;
			return null;
		case "post":
			await postFor(message);
			return null;
		case "say":
			return say(message.seat, message.body, now());
		case "drop": {
			let feedsDropped = 0;
			for (const feed of feeds) {
				if (feed.isOpen() && Math.random() < message.share) {
					feed.drop();
					feedsDropped += 1;
				}
			}
			let socketsDropped = 0;
			if (message.machines) {
				for (const socket of [...machineSockets]) {
					if (Math.random() < message.share) {
						socket.destroy();
						socketsDropped += 1;
					}
				}
			}
			return { feedsDropped, socketsDropped };
		}
		case "reconnected-since": {
			const feedsBack = createHistogram();
			let feedsDown = 0;
			for (const feed of feeds) {
				const at = feed.openedAt();
				if (at === undefined || at < message.since) feedsDown += 1;
				else feedsBack.add(at - message.since);
			}
			const machinesBack = createHistogram();
			for (const at of machines.reportedAt) {
				if (at >= message.since) machinesBack.add(at - message.since);
			}
			return {
				feedsBack: feedsBack.buckets(),
				feedsDown,
				machinesBack: machinesBack.buckets(),
			};
		}
		case "catch-up": {
			const started = now();
			const waiting = new Set(feeds);
			const took = createHistogram();
			while (waiting.size > 0 && now() - started < message.timeoutMs) {
				for (const feed of waiting) {
					const target = message.targets[feed.target.deliveryId] ?? 0;
					if (feed.lastSeq() >= target) {
						took.add(now() - started);
						waiting.delete(feed);
					}
				}
				if (waiting.size > 0) await sleep(20);
			}
			return {
				caughtUp: took.buckets(),
				behind: [...waiting].map((feed) => ({
					deliveryId: feed.target.deliveryId,
					lastSeq: feed.lastSeq(),
					open: feed.isOpen(),
					target: message.targets[feed.target.deliveryId] ?? 0,
				})),
			};
		}
		case "reset":
			reset();
			return null;
		case "stats":
			return stats(message.tokens === true);
		default: {
			const _exhaustive: never = message;
			return _exhaustive;
		}
	}
};

process.on("message", (envelope: { id: number; request: WorkerRequest }) => {
	handle(envelope.request).then(
		(value) => process.send?.({ id: envelope.id, value }),
		(error: unknown) =>
			process.send?.({
				id: envelope.id,
				error: error instanceof Error ? error.stack : String(error),
			}),
	);
});

process.on("disconnect", () => process.exit(0));
