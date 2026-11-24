#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { z } from "zod";
import { DatabaseInUseError, openStore } from "../../../../src/server/store.ts";
import { DeliveryList, paths } from "../../../../src/shared/api.ts";
import { TimelineEvent } from "../../../../src/shared/events.ts";
import { DeliveryId } from "../../../../src/shared/ids.ts";

const skillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(skillDir, "../../..");
const runsDir = join(repoRoot, ".verify");
const journeysDir = join(runsDir, "journeys");
const builtClientDir = join(repoRoot, "dist/web");
const sourcePaths = [
	"src",
	"e2e",
	"package.json",
	"pnpm-lock.yaml",
	"vite.config.ts",
];
const serverEntry = {
	scripted: "e2e/serve.ts",
	live: "src/server/main.ts",
} as const;
const viewport = { width: 1280, height: 820 };

const RunId = z.string().regex(/^\d{14}-[0-9a-f]{4}$/);

const Instance = z.object({
	runId: RunId,
	mode: z.enum(["scripted", "live"]),
	pid: z.number().int().positive(),
	port: z.number().int().positive(),
	url: z.string().min(1),
	fingerprint: z.string().min(1),
	startedAt: z.string().min(1),
	stoppedAt: z.string().nullable(),
});
type Instance = z.infer<typeof Instance>;

class Refusal extends Error {}

const say = (line: string) => process.stdout.write(`${line}\n`);
const rel = (path: string) => relative(repoRoot, path) || ".";

const git = (...args: string[]) =>
	execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });

const builtClientFiles = () =>
	existsSync(builtClientDir)
		? readdirSync(builtClientDir, { recursive: true, withFileTypes: true })
				.filter((item) => item.isFile())
				.map((item) => join(item.parentPath, item.name))
				.sort()
		: [];

const fingerprint = () => {
	const hash = createHash("sha256")
		.update(git("rev-parse", "HEAD"))
		.update(git("status", "--porcelain", "--", ...sourcePaths))
		.update(git("diff", "HEAD", "--", ...sourcePaths));
	const untracked = git(
		"ls-files",
		"--others",
		"--exclude-standard",
		"-z",
		"--",
		...sourcePaths,
	)
		.split("\0")
		.filter((path) => path !== "")
		.map((path) => join(repoRoot, path));
	for (const file of [...untracked, ...builtClientFiles()]) {
		hash.update(rel(file)).update(readFileSync(file));
	}
	return hash.digest("hex").slice(0, 16);
};

const freePort = () =>
	new Promise<number>((done, fail) => {
		const probe = createServer();
		probe.once("error", fail);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === "object" && address !== null
					? done(address.port)
					: fail(new Error("Could not find a free port.")),
			);
		});
	});

const runDirOf = (runId: string) => join(runsDir, runId);
const instanceFile = (runId: string) => join(runDirOf(runId), "instance.json");
const artifactsOf = (runId: string) => join(runDirOf(runId), "artifacts");
const dataDirOf = (runId: string) => join(runDirOf(runId), "data");

const isRunDir = (runId: string) =>
	RunId.safeParse(runId).success &&
	existsSync(instanceFile(runId)) &&
	!lstatSync(runDirOf(runId)).isSymbolicLink();

const readInstance = (runId: string): Instance => {
	if (!RunId.safeParse(runId).success) {
		throw new Refusal(`${runId} is not a run id. \`launch\` prints one.`);
	}
	if (!isRunDir(runId)) throw new Refusal(`No run named ${runId}.`);
	return Instance.parse(JSON.parse(readFileSync(instanceFile(runId), "utf8")));
};

const writeInstance = (instance: Instance) =>
	writeFileSync(
		instanceFile(instance.runId),
		`${JSON.stringify(instance, null, "\t")}\n`,
	);

const isOurs = ({ pid, runId, mode }: Instance) => {
	const found = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
	});
	return (
		found.status === 0 &&
		found.stdout.includes(`${serverEntry[mode]} --verify-run=${runId}`)
	);
};

const allInstances = (): Instance[] =>
	existsSync(runsDir)
		? readdirSync(runsDir).filter(isRunDir).map(readInstance)
		: [];

const pickInstance = (runId: string | undefined): Instance => {
	if (runId !== undefined) return readInstance(runId);
	const running = allInstances().filter(
		(instance) => instance.stoppedAt === null && isOurs(instance),
	);
	const [only, ...others] = running;
	if (only === undefined) {
		throw new Refusal("No instance is running. Run `pupa-verify launch`.");
	}
	if (others.length > 0) {
		throw new Refusal(
			`Several instances are running. Pass --run with one of: ${running
				.map((instance) => instance.runId)
				.join(", ")}`,
		);
	}
	return only;
};

const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(3000) });

const answers = async (url: string) => {
	try {
		const [api, page] = await Promise.all([
			get(`${url}${paths.deliveries}`),
			get(`${url}/`),
		]);
		return api.ok && (await page.text()).includes('id="root"');
	} catch {
		return false;
	}
};

const logTail = (runId: string) =>
	readFileSync(join(runDirOf(runId), "server.log"), "utf8")
		.trim()
		.split("\n")
		.slice(-15)
		.join("\n");

type Check = { name: string; ok: boolean; detail: string };

const examine = async (instance: Instance): Promise<Check[]> => {
	const ours = instance.stoppedAt === null && isOurs(instance);
	const serving = ours && (await answers(instance.url));
	const current = fingerprint();
	return [
		{
			name: "process",
			ok: ours,
			detail: ours
				? `pid ${instance.pid} was started by run ${instance.runId}`
				: `pid ${instance.pid} is not this run's server. Launch again.`,
		},
		{
			name: "serving",
			ok: serving,
			detail: serving
				? `${instance.url} serves the API and the built client`
				: `${instance.url} does not answer`,
		},
		{
			name: "build",
			ok: instance.fingerprint === current,
			detail:
				instance.fingerprint === current
					? "the source and the built client are the ones this run launched"
					: "the source or the built client changed since launch. Stop this run and launch again.",
		},
		{
			name: "mode",
			ok: true,
			detail:
				instance.mode === "live"
					? "live: runs real Claude Code and spends credits"
					: "scripted: a canned agent, no credits",
		},
	];
};

const report = (checks: Check[]) => {
	for (const check of checks) {
		say(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}`);
	}
	return checks.every((check) => check.ok);
};

const requireHealthy = async (instance: Instance) => {
	const checks = await examine(instance);
	if (checks.every((check) => check.ok)) return;
	report(checks);
	throw new Refusal("The instance failed the doctor. It was not driven.");
};

const launch = async (live: boolean) => {
	const build = spawnSync("pnpm", ["build"], {
		cwd: repoRoot,
		encoding: "utf8",
	});
	if (build.status !== 0) {
		throw new Refusal(
			`pnpm build failed:\n${build.stdout}\n${build.stderr}`.trim(),
		);
	}
	const mode = live ? "live" : "scripted";
	const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
	const runId = `${stamp}-${randomBytes(2).toString("hex")}`;
	const launched = fingerprint();
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	mkdirSync(dataDirOf(runId), { recursive: true });
	mkdirSync(artifactsOf(runId), { recursive: true });
	mkdirSync(journeysDir, { recursive: true });
	const log = openSync(join(runDirOf(runId), "server.log"), "a");
	const child = spawn(
		process.execPath,
		[
			serverEntry[mode],
			`--verify-run=${runId}`,
			`--data-dir=${dataDirOf(runId)}`,
		],
		{
			cwd: repoRoot,
			detached: true,
			stdio: ["ignore", log, log],
			env: {
				...process.env,
				PORT: String(port),
				PUPA_DATA_DIR: dataDirOf(runId),
				PUPA_USER_NAME: "Operator",
			},
		},
	);
	child.unref();
	try {
		if (child.pid === undefined) throw new Refusal("The server did not start.");
		const instance: Instance = {
			runId,
			mode,
			pid: child.pid,
			port,
			url,
			fingerprint: launched,
			startedAt: new Date().toISOString(),
			stoppedAt: null,
		};
		writeInstance(instance);
		for (let attempt = 0; attempt < 200 && isOurs(instance); attempt += 1) {
			if (await answers(url)) {
				say(`run       ${runId}`);
				say(`mode      ${mode}`);
				say(`url       ${url}`);
				say(`artifacts ${rel(artifactsOf(runId))}`);
				return;
			}
			await delay(150);
		}
		writeInstance({ ...instance, stoppedAt: new Date().toISOString() });
		throw new Refusal(`The server never became ready:\n${logTail(runId)}`);
	} catch (error) {
		child.kill("SIGKILL");
		rmSync(dataDirOf(runId), { recursive: true, force: true });
		throw error;
	}
};

const alreadyExists = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EEXIST";

const claimArtifactDir = (runId: string, name: string) => {
	const root = artifactsOf(runId);
	for (let index = readdirSync(root).length + 1; ; index += 1) {
		const dir = join(root, `${String(index).padStart(2, "0")}-${name}`);
		try {
			mkdirSync(dir);
			return dir;
		} catch (error) {
			if (!alreadyExists(error)) throw error;
		}
	}
};

const exactly = (file: string) =>
	`^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;

const drive = async (instance: Instance, specs: string[]) => {
	await requireHealthy(instance);
	const files = specs.map((spec) => resolve(process.cwd(), spec));
	const missing = files.filter((file) => !existsSync(file));
	if (missing.length > 0) {
		throw new Refusal(`No such spec: ${missing.join(", ")}`);
	}
	const first = basename(files[0] ?? "journey").replace(/\.spec\.ts$/, "");
	const output = claimArtifactDir(instance.runId, first);
	const result = spawnSync(
		"pnpm",
		[
			"exec",
			"playwright",
			"test",
			"--config",
			join(skillDir, "playwright.config.ts"),
			...files.map(exactly),
		],
		{
			cwd: repoRoot,
			stdio: "inherit",
			env: {
				...process.env,
				PUPA_VERIFY_URL: instance.url,
				PUPA_VERIFY_ARTIFACTS: output,
				PUPA_VERIFY_MODE: instance.mode,
				...(instance.mode === "live" ? { PUPA_E2E: "live" } : {}),
			},
		},
	);
	say(`evidence  ${rel(output)}`);
	process.exitCode = result.status ?? 1;
};

const snapshot = async (instance: Instance, route: string) => {
	if (!/^\/(?!\/)/.test(route)) {
		throw new Refusal("Pass a route of this instance, such as / or /d/<id>.");
	}
	await requireHealthy(instance);
	const slug = route.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
	const output = claimArtifactDir(instance.runId, `snapshot-${slug || "home"}`);
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	try {
		const page = await browser.newPage({
			locale: "zh-CN",
			reducedMotion: "reduce",
			viewport,
		});
		await page.goto(`${instance.url}${route}`);
		await page.locator("#root > *").first().waitFor();
		if (route.startsWith("/d/")) {
			await page
				.getByRole("log", { name: "交付动态" })
				.getByText("创建了交付")
				.waitFor();
		}
		const aria = await page.locator("body").ariaSnapshot();
		writeFileSync(join(output, "page.aria.yml"), `${aria}\n`);
		await page.screenshot({ path: join(output, "page.png"), fullPage: true });
		say(aria);
		say(`evidence  ${rel(output)}`);
	} finally {
		await browser.close();
	}
};

const summarize = (event: TimelineEvent) => {
	switch (event.kind) {
		case "member.joined":
			return `${event.member.kind} @${event.member.handle}`;
		case "message.posted":
			return `${event.message.id} ${JSON.stringify(event.message.body.slice(0, 80))}`;
		case "run.queued":
			return `${event.run.id} for ${event.run.agentId}`;
		case "run.started":
			return event.runId;
		case "run.progress":
			return `${event.runId} ${JSON.stringify(event.step)}`;
		case "run.finished":
			return `${event.runId} ${JSON.stringify(event.outcome)}`;
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
};

const readLiveTimeline = async (url: string, id: DeliveryId) => {
	const quiet = new AbortController();
	let timer = setTimeout(() => quiet.abort(), 5000);
	const events: TimelineEvent[] = [];
	try {
		const response = await fetch(`${url}${paths.events(id)}?after=0`, {
			signal: quiet.signal,
		});
		if (!response.ok || response.body === null) {
			throw new Refusal(`No delivery ${id} on ${url}.`);
		}
		const reader = response.body
			.pipeThrough(new TextDecoderStream())
			.getReader();
		let buffer = "";
		for (;;) {
			clearTimeout(timer);
			timer = setTimeout(() => quiet.abort(), 500);
			const chunk = await reader.read();
			if (chunk.done) break;
			const frames = `${buffer}${chunk.value}`.split("\n\n");
			buffer = frames.pop() ?? "";
			for (const frame of frames) {
				const data = frame
					.split("\n")
					.find((line) => line.startsWith("data: "));
				if (data !== undefined) {
					events.push(TimelineEvent.parse(JSON.parse(data.slice(6))));
				}
			}
		}
	} catch (error) {
		if (!quiet.signal.aborted) throw error;
	} finally {
		clearTimeout(timer);
	}
	return events;
};

const writeTimeline = (
	runId: string,
	id: DeliveryId,
	events: readonly TimelineEvent[],
) => {
	const dir = join(artifactsOf(runId), "timelines");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${id}.jsonl`);
	writeFileSync(
		file,
		events.map((event) => `${JSON.stringify(event)}\n`).join(""),
	);
	return file;
};

const timeline = async (instance: Instance, id: string) => {
	const parsed = DeliveryId.safeParse(id);
	if (!parsed.success) {
		throw new Refusal("Pass a delivery id, the dlv_… part of the room URL.");
	}
	await requireHealthy(instance);
	const events = await readLiveTimeline(instance.url, parsed.data);
	for (const event of events) {
		say(`#${event.seq} ${event.kind} ${summarize(event)}`);
	}
	say(`evidence  ${rel(writeTimeline(instance.runId, parsed.data, events))}`);
};

const rooms = async (instance: Instance) => {
	await requireHealthy(instance);
	const listed = await get(`${instance.url}${paths.deliveries}`);
	for (const delivery of DeliveryList.parse(await listed.json()).deliveries) {
		say(`/d/${delivery.id}  ${delivery.title}`);
	}
};

const archiveStoredTimelines = (runId: string) => {
	const database = join(dataDirOf(runId), "pupa.db");
	if (!existsSync(database)) return 0;
	const store = openStore(database);
	try {
		const deliveries = store.deliveries();
		for (const delivery of deliveries) {
			writeTimeline(runId, delivery.id, store.eventsAfter(delivery.id, 0));
		}
		return deliveries.length;
	} finally {
		store.close();
	}
};

const waitUntilGone = async (instance: Instance, attempts: number) => {
	for (let attempt = 0; attempt < attempts && isOurs(instance); attempt += 1) {
		await delay(100);
	}
	return !isOurs(instance);
};

const stop = async (instance: Instance) => {
	if (instance.stoppedAt === null && isOurs(instance)) {
		process.kill(instance.pid, "SIGTERM");
		if (!(await waitUntilGone(instance, 100))) {
			process.kill(instance.pid, "SIGKILL");
			await waitUntilGone(instance, 30);
		}
	}
	const saved = (() => {
		try {
			return archiveStoredTimelines(instance.runId);
		} catch (error) {
			if (!(error instanceof DatabaseInUseError)) throw error;
			throw new Refusal(
				`A server still holds ${rel(dataDirOf(instance.runId))}. Nothing was deleted.`,
			);
		}
	})();
	rmSync(dataDirOf(instance.runId), { recursive: true, force: true });
	writeInstance({
		...instance,
		stoppedAt: instance.stoppedAt ?? new Date().toISOString(),
	});
	say(`saved     ${saved} stored timeline(s)`);
	say(`stopped   ${instance.runId}`);
	say(`evidence  ${rel(artifactsOf(instance.runId))}`);
};

const usage = `pupa-verify <command>

  launch [--live]              build, start an isolated instance, wait until usable
  doctor [--run id]            read-only: is this instance worth driving?
  rooms [--run id]             list each delivery's route and title
  snapshot <route> [--run id]  print the ARIA tree of a route and save a screenshot
  drive <spec…> [--run id]     run Playwright specs against the instance
  timeline <dlv_id> [--run id] print and save a delivery's events so far
  stop [--run id]              stop the instance, save its stored timelines, keep evidence`;

const positionalCounts = {
	launch: [0, 0],
	doctor: [0, 0],
	rooms: [0, 0],
	stop: [0, 0],
	snapshot: [1, 1],
	timeline: [1, 1],
	drive: [1, Number.POSITIVE_INFINITY],
} satisfies Record<string, [number, number]>;

const isCommand = (name: string): name is keyof typeof positionalCounts =>
	Object.hasOwn(positionalCounts, name);

const main = async () => {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			live: { type: "boolean", default: false },
			run: { type: "string" },
		},
	});
	const [command, ...rest] = positionals;
	if (command === undefined || !isCommand(command)) {
		say(usage);
		process.exitCode = command === undefined ? 0 : 1;
		return;
	}
	const [least, most] = positionalCounts[command];
	if (rest.length < least || rest.length > most) {
		throw new Refusal(
			`\`${command}\` got ${rest.length} argument(s). Name a run with --run <id>.\n\n${usage}`,
		);
	}
	const [first = ""] = rest;
	switch (command) {
		case "launch":
			return launch(values.live);
		case "doctor": {
			const healthy = report(await examine(pickInstance(values.run)));
			process.exitCode = healthy ? 0 : 1;
			return;
		}
		case "rooms":
			return rooms(pickInstance(values.run));
		case "snapshot":
			return snapshot(pickInstance(values.run), first);
		case "drive":
			return drive(pickInstance(values.run), rest);
		case "timeline":
			return timeline(pickInstance(values.run), first);
		case "stop":
			return stop(pickInstance(values.run));
		default: {
			const _exhaustive: never = command;
			return _exhaustive;
		}
	}
};

main().catch((error: unknown) => {
	if (!(error instanceof Refusal)) throw error;
	process.stderr.write(`${error.message}\n`);
	process.exitCode = 1;
});
