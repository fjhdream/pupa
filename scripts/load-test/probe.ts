// Loaded into the server process with --import. It changes nothing the
// server does: it samples the process and answers the load test over the
// IPC channel the load test opened.
import { readdirSync } from "node:fs";
import {
	monitorEventLoopDelay,
	PerformanceObserver,
	performance,
} from "node:perf_hooks";

export type ProbeWindow = {
	seconds: number;
	cpuPercent: number;
	// Share of the window the event loop was busy, 0 to 1.
	loopBusy: number;
	eventLoopP50Ms: number;
	eventLoopP99Ms: number;
	eventLoopMaxMs: number;
	gcMs: number;
	rssMb: number;
	heapUsedMb: number;
	externalMb: number;
	sockets: number;
};

export type ProbeHeap = {
	rssMb: number;
	heapUsedMb: number;
	heapTotalMb: number;
	externalMb: number;
	arrayBuffersMb: number;
	sockets: number;
	fds: number;
};

export type ProbeRequest = {
	id: number;
	kind: "window-start" | "window-end" | "heap";
};

const mb = (bytes: number) => bytes / 1024 / 1024;

// The histogram records the time between samples, so an idle loop reads
// the resolution. Lateness is what is left after subtracting it.
const resolutionMs = 10;
const delay = monitorEventLoopDelay({ resolution: resolutionMs });
const lateness = (nanoseconds: number) =>
	Math.max(0, nanoseconds / 1e6 - resolutionMs);
delay.enable();
let gcMs = 0;
new PerformanceObserver((list) => {
	for (const entry of list.getEntries()) gcMs += entry.duration;
}).observe({ entryTypes: ["gc"] });

let startedAt = performance.now();
let startedCpu = process.cpuUsage();
let startedLoop = performance.eventLoopUtilization();

const sockets = () =>
	process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap")
		.length;

const fds = () => {
	try {
		return readdirSync("/dev/fd").length;
	} catch {
		return -1;
	}
};

const windowEnd = (): ProbeWindow => {
	const seconds = (performance.now() - startedAt) / 1000;
	const cpu = process.cpuUsage(startedCpu);
	const memory = process.memoryUsage();
	return {
		seconds,
		cpuPercent: ((cpu.user + cpu.system) / 1e6 / seconds) * 100,
		loopBusy: performance.eventLoopUtilization(startedLoop).utilization,
		eventLoopP50Ms: lateness(delay.percentile(50)),
		eventLoopP99Ms: lateness(delay.percentile(99)),
		eventLoopMaxMs: lateness(delay.max),
		gcMs,
		rssMb: mb(memory.rss),
		heapUsedMb: mb(memory.heapUsed),
		externalMb: mb(memory.external),
		sockets: sockets(),
	};
};

const heap = (): ProbeHeap => {
	const collect = (globalThis as { gc?: () => void }).gc;
	collect?.();
	collect?.();
	const memory = process.memoryUsage();
	return {
		rssMb: mb(memory.rss),
		heapUsedMb: mb(memory.heapUsed),
		heapTotalMb: mb(memory.heapTotal),
		externalMb: mb(memory.external),
		arrayBuffersMb: mb(memory.arrayBuffers),
		sockets: sockets(),
		fds: fds(),
	};
};

// The load test went away without stopping the server.
process.on("disconnect", () => process.exit(1));

process.on("message", (message: ProbeRequest) => {
	switch (message.kind) {
		case "window-start":
			delay.reset();
			gcMs = 0;
			startedAt = performance.now();
			startedCpu = process.cpuUsage();
			startedLoop = performance.eventLoopUtilization();
			process.send?.({ id: message.id, value: null });
			return;
		case "window-end":
			process.send?.({ id: message.id, value: windowEnd() });
			return;
		case "heap":
			process.send?.({ id: message.id, value: heap() });
			return;
		default: {
			const exhaustive: never = message.kind;
			throw new Error(`Unhandled probe request kind: ${String(exhaustive)}`);
		}
	}
});
