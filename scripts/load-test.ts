// Load test for a shared-mode Pupa server. See "压测" in docs/reference.md.
//   node scripts/load-test.ts <scenario> [options]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createReport } from "./load-test/report.ts";
import {
	type Common,
	connections,
	describeEnvironment,
	latency,
	recovery,
	retry,
	startup,
} from "./load-test/scenarios.ts";

const help = `Usage: node scripts/load-test.ts <scenario> [options]

Scenarios
  connections   Idle SSE connections at increasing counts, with memory,
                CPU, event-loop delay and heartbeat health at each step.
                --kind feed|machine          (feed)
                --steps 100,500,1000,2000    (feed: 100,500,1000,2000,2500;
                                              machine: 100,1000,5000,10000,20000)
                --hold 60                    seconds measured at each step
                --sessions-per-account 4 --feeds-per-session 16
  latency       Post-to-receipt latency at every room feed in rooms of
                people and agents, at increasing message rates, then one
                agent streaming a burst of steps into one room.
                --rooms 100 --people 3 --agents 3
                --rates 10,50,100,200,400    messages per second, all rooms
                --duration 30                seconds at each rate
                --mention-share 0.2 --steps 20 --step-every 100
                --burst-steps 500 --burst-every 5
  recovery      Kill the server (--mode restart) or cut connections
                (--mode drop) while rooms talk, then count events each
                client lost or got twice, and stored copies of each post.
                --rooms 50 --rate 50 --duration 60 --down 2
                --drop-share 0.2 --drop-every 5
  startup       Stop the server, add stored history straight into Postgres,
                and time the next start and its memory, at each size.
                --events 0,100000,500000,1000000 --rooms 100
                --body-bytes 200
  retry         Send a message, a step batch and a result whose first
                attempt was stored but whose answer was lost, and count
                what was stored.

Common options
  --database-url URL   Postgres to use (a new database is created in it).
                       Without it, an embedded cluster with default
                       durability starts and stops with the test.
  --db-delay-ms N      Add N ms each way between the server and Postgres.
  --db-socket          Reach the embedded Postgres over a Unix socket. Use it
                       past about 16k client sockets: on macOS a connect
                       without a bound address then finds no free port.
  --workers 4          Load generator processes.
  --addresses LIST     Source addresses for client sockets, for example
                       127.0.0.1,127.0.0.2. One address has about 16k
                       ephemeral ports.
  --port 8790          Port the server listens on.
  --open-rate 500      New connections per second while ramping.
  --browser-retry 3000 Milliseconds before a dropped feed reconnects
                       (Chrome's EventSource default).
  --pg-flag NAME=VALUE A setting for the embedded Postgres, such as
                       log_min_duration_statement=20. Repeat for more.
                       Its log goes to postgres.log.
  --server-root DIR    Run the server from another checkout.
  --server-flag FLAG   Extra node flag for the server, such as --cpu-prof.
                       Repeat for more.
  --out DIR            Where report.md and server.log go
                       (default .load-test/<scenario>-<time>).
`;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean", short: "h" },
		kind: { type: "string", default: "feed" },
		steps: { type: "string" },
		hold: { type: "string", default: "60" },
		"sessions-per-account": { type: "string", default: "4" },
		"feeds-per-session": { type: "string", default: "16" },
		rooms: { type: "string" },
		people: { type: "string", default: "3" },
		agents: { type: "string", default: "3" },
		rates: { type: "string", default: "10,50,100,200,400" },
		rate: { type: "string", default: "50" },
		duration: { type: "string" },
		"mention-share": { type: "string", default: "0.2" },
		"step-every": { type: "string", default: "100" },
		"burst-steps": { type: "string", default: "500" },
		"burst-every": { type: "string", default: "5" },
		events: { type: "string", default: "0,100000,500000,1000000" },
		"body-bytes": { type: "string", default: "200" },
		mode: { type: "string", default: "restart" },
		down: { type: "string", default: "2" },
		"drop-share": { type: "string", default: "0.2" },
		"drop-every": { type: "string", default: "5" },
		"database-url": { type: "string" },
		"db-delay-ms": { type: "string", default: "0" },
		"db-socket": { type: "boolean", default: false },
		"pg-flag": { type: "string", multiple: true, default: [] },
		workers: { type: "string", default: "4" },
		addresses: { type: "string", default: "" },
		port: { type: "string", default: "8790" },
		"open-rate": { type: "string", default: "500" },
		"browser-retry": { type: "string", default: "3000" },
		"server-root": { type: "string" },
		"server-flag": { type: "string", multiple: true, default: [] },
		out: { type: "string" },
	},
});

const scenario = positionals[0];
if (values.help || scenario === undefined) {
	process.stdout.write(help);
	process.exit(values.help ? 0 : 1);
}

const numbers = (list: string) => list.split(",").map(Number);
const number = (text: string | undefined, fallback: number) =>
	text === undefined ? fallback : Number(text);

const out = resolve(
	values.out ??
		join(
			".load-test",
			`${scenario}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
		),
);
mkdirSync(out, { recursive: true });
const reportFile = join(out, "report.md");
writeFileSync(
	reportFile,
	`# Pupa load test: ${scenario}\n\n\`node scripts/load-test.ts ${process.argv.slice(2).join(" ")}\`\n\n`,
);
const report = createReport(reportFile);

const common: Common = {
	databaseUrl: values["database-url"],
	dbSocket: values["db-socket"],
	pgFlags: values["pg-flag"],
	dbDelayMs: Number(values["db-delay-ms"]),
	workers: Number(values.workers),
	addresses: values.addresses.split(",").filter((address) => address !== ""),
	port: Number(values.port),
	out,
	serverRoot: resolve(
		values["server-root"] ?? new URL("..", import.meta.url).pathname,
	),
	serverFlags: values["server-flag"],
	browserRetryMs: Number(values["browser-retry"]),
	openPerSecond: Number(values["open-rate"]),
};

await describeEnvironment(common, report);
const steps = values.steps;
const mentionShare = Number(values["mention-share"]);
const stepEveryMs = Number(values["step-every"]);
switch (scenario) {
	case "connections": {
		const kind = values.kind === "machine" ? "machine" : "feed";
		await connections(common, report, {
			kind,
			steps: numbers(
				steps ??
					(kind === "feed"
						? "100,500,1000,2000,2500"
						: "100,1000,5000,10000,20000"),
			),
			holdSeconds: Number(values.hold),
			sessionsPerAccount: Number(values["sessions-per-account"]),
			feedsPerSession: Number(values["feeds-per-session"]),
		});
		break;
	}
	case "latency":
		await latency(common, report, {
			rooms: number(values.rooms, 100),
			people: Number(values.people),
			agents: Number(values.agents),
			rates: numbers(values.rates),
			seconds: number(values.duration, 30),
			mentionShare,
			steps: number(steps, 20),
			stepEveryMs,
			burstSteps: Number(values["burst-steps"]),
			burstEveryMs: Number(values["burst-every"]),
		});
		break;
	case "recovery":
		await recovery(common, report, {
			mode: values.mode === "drop" ? "drop" : "restart",
			rooms: number(values.rooms, 50),
			people: Number(values.people),
			agents: Number(values.agents),
			rate: Number(values.rate),
			seconds: number(values.duration, 60),
			mentionShare,
			steps: number(steps, 20),
			stepEveryMs,
			downSeconds: Number(values.down),
			dropShare: Number(values["drop-share"]),
			dropEverySeconds: Number(values["drop-every"]),
		});
		break;
	case "startup":
		await startup(common, report, {
			events: numbers(values.events),
			rooms: number(values.rooms, 100),
			bodyBytes: Number(values["body-bytes"]),
		});
		break;
	case "retry":
		await retry(common, report);
		break;
	default:
		process.stderr.write(`Unknown scenario ${scenario}.\n\n${help}`);
		process.exit(1);
}
process.stdout.write(`Report: ${reportFile}\n`);
process.exit(0);
