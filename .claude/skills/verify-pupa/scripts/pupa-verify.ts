#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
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
import { DeliveryList, paths } from "../../../../src/shared/api.ts";
import { TimelineEvent } from "../../../../src/shared/events.ts";
import { DeliveryId } from "../../../../src/shared/ids.ts";

const skillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(skillDir, "../../..");
const runsDir = join(repoRoot, ".verify");
const sourcePaths = [
	"src",
	"e2e",
	"package.json",
	"pnpm-lock.yaml",
	"vite.config.ts",
];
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
		.filter((path) => path !== "");
	for (const path of untracked) {
		hash.update(readFileSync(join(repoRoot, path)));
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

const readInstance = (runId: string): Instance => {
	if (!RunId.safeParse(runId).success) {
		throw new Refusal(`${runId} is not a run id. \`launch\` prints one.`);
	}
	const file = instanceFile(runId);
	if (!existsSync(file)) throw new Refusal(`No run named ${runId}.`);
	return Instance.parse(JSON.parse(readFileSync(file, "utf8")));
};

const writeInstance = (instance: Instance) =>
	writeFileSync(
		instanceFile(instance.runId),
		`${JSON.stringify(instance, null, "\t")}\n`,
	);

const isOurs = ({ pid, runId }: Instance) => {
	const found = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
	});
	return found.status === 0 && found.stdout.includes(`--verify-run=${runId}`);
};

const allInstances = (): Instance[] =>
	existsSync(runsDir)
		? readdirSync(runsDir)
				.filter(
					(runId) =>
						RunId.safeParse(runId).success && existsSync(instanceFile(runId)),
				)
				.map(readInstance)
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

const answers = async (url: string) => {
	try {
		const [api, page] = await Promise.all([
			fetch(`${url}${paths.deliveries}`),
			fetch(`${url}/`),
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
					? "the instance runs the source now on disk"
					: "source changed since launch. Stop this run and launch again.",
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
	const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
	const runId = `${stamp}-${randomBytes(2).toString("hex")}`;
	const dataDir = dataDirOf(runId);
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(artifactsOf(runId), { recursive: true });
	const port = await freePort();
	const log = openSync(join(runDirOf(runId), "server.log"), "a");
	const child = spawn(
		process.execPath,
		[live ? "src/server/main.ts" : "e2e/serve.ts", `--verify-run=${runId}`],
		{
			cwd: repoRoot,
			detached: true,
			stdio: ["ignore", log, log],
			env: {
				...process.env,
				PORT: String(port),
				PUPA_DATA_DIR: dataDir,
				PUPA_USER_NAME: "Operator",
			},
		},
	);
	child.unref();
	if (child.pid === undefined) throw new Refusal("The server did not start.");
	const instance: Instance = {
		runId,
		mode: live ? "live" : "scripted",
		pid: child.pid,
		port,
		url: `http://127.0.0.1:${port}`,
		fingerprint: fingerprint(),
		startedAt: new Date().toISOString(),
		stoppedAt: null,
	};
	writeInstance(instance);
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (await answers(instance.url)) {
			say(`run       ${runId}`);
			say(`mode      ${instance.mode}`);
			say(`url       ${instance.url}`);
			say(`artifacts ${rel(artifactsOf(runId))}`);
			return;
		}
		if (!isOurs(instance)) break;
		await delay(150);
	}
	await stop(instance);
	throw new Refusal(`The server never became ready:\n${logTail(runId)}`);
};

const nextArtifactDir = (runId: string, name: string) => {
	const root = artifactsOf(runId);
	const index = String(readdirSync(root).length + 1).padStart(2, "0");
	return join(root, `${index}-${name}`);
};

const drive = async (instance: Instance, specs: string[]) => {
	if (specs.length === 0) throw new Refusal("Name at least one spec file.");
	await requireHealthy(instance);
	const files = specs.map((spec) => resolve(process.cwd(), spec));
	const missing = files.filter((file) => !existsSync(file));
	if (missing.length > 0) {
		throw new Refusal(`No such spec: ${missing.join(", ")}`);
	}
	const first = basename(files[0] ?? "journey").replace(/\.spec\.ts$/, "");
	const output = nextArtifactDir(instance.runId, first);
	const result = spawnSync(
		"pnpm",
		[
			"exec",
			"playwright",
			"test",
			"--config",
			join(skillDir, "playwright.config.ts"),
			...files,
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

const snapshot = async (instance: Instance, path: string) => {
	await requireHealthy(instance);
	const slug = path.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
	const output = nextArtifactDir(instance.runId, `snapshot-${slug || "home"}`);
	mkdirSync(output, { recursive: true });
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	try {
		const page = await browser.newPage({
			baseURL: instance.url,
			locale: "zh-CN",
			reducedMotion: "reduce",
			viewport,
		});
		await page.goto(path);
		await page.locator("#root > *").first().waitFor();
		if (path.startsWith("/d/")) {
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

const readTimeline = async (url: string, id: DeliveryId) => {
	const idle = new AbortController();
	const response = await fetch(`${url}${paths.events(id)}?after=0`, {
		signal: idle.signal,
	});
	if (!response.ok || response.body === null) {
		throw new Refusal(`No delivery ${id} on ${url}.`);
	}
	const events: TimelineEvent[] = [];
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let buffer = "";
	let timer = setTimeout(() => idle.abort(), 500);
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			clearTimeout(timer);
			timer = setTimeout(() => idle.abort(), 500);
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
		if (!idle.signal.aborted) throw error;
	} finally {
		clearTimeout(timer);
	}
	return events;
};

const saveTimeline = async (instance: Instance, id: DeliveryId) => {
	const events = await readTimeline(instance.url, id);
	const dir = join(artifactsOf(instance.runId), "timelines");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${id}.jsonl`);
	writeFileSync(
		file,
		events.map((event) => `${JSON.stringify(event)}\n`).join(""),
	);
	return { events, file };
};

const timeline = async (instance: Instance, id: string | undefined) => {
	await requireHealthy(instance);
	const parsed = DeliveryId.safeParse(id);
	if (!parsed.success) {
		throw new Refusal("Pass a delivery id, the dlv_… part of the room URL.");
	}
	const { events, file } = await saveTimeline(instance, parsed.data);
	for (const event of events) {
		say(`#${event.seq} ${event.kind} ${summarize(event)}`);
	}
	say(`evidence  ${rel(file)}`);
};

const rooms = async (instance: Instance) => {
	await requireHealthy(instance);
	const listed = await fetch(`${instance.url}${paths.deliveries}`);
	for (const delivery of DeliveryList.parse(await listed.json()).deliveries) {
		say(`/d/${delivery.id}  ${delivery.title}`);
	}
};

const stop = async (instance: Instance) => {
	if (instance.stoppedAt === null && isOurs(instance)) {
		if (await answers(instance.url)) {
			const listed = await fetch(`${instance.url}${paths.deliveries}`);
			const { deliveries } = DeliveryList.parse(await listed.json());
			for (const delivery of deliveries) {
				await saveTimeline(instance, delivery.id);
			}
			say(`saved     ${deliveries.length} timeline(s)`);
		}
		process.kill(instance.pid, "SIGTERM");
		for (let attempt = 0; attempt < 100 && isOurs(instance); attempt += 1) {
			await delay(100);
		}
		if (isOurs(instance)) process.kill(instance.pid, "SIGKILL");
	}
	rmSync(dataDirOf(instance.runId), { recursive: true, force: true });
	writeInstance({
		...instance,
		stoppedAt: instance.stoppedAt ?? new Date().toISOString(),
	});
	say(`stopped   ${instance.runId}`);
	say(`evidence  ${rel(artifactsOf(instance.runId))}`);
};

const usage = `pupa-verify <command>

  launch [--live]            build, start an isolated instance, wait until usable
  doctor [--run id]          read-only: is this instance worth driving?
  drive <spec…> [--run id]   run Playwright specs against the instance
  rooms [--run id]           list each delivery's route and title
  snapshot <route> [--run id]  print the ARIA tree of a route and save a screenshot
  timeline <dlv_id> [--run id]  print and save a delivery's stored events
  stop [--run id]            save every timeline, stop the instance, keep evidence`;

const main = async () => {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			live: { type: "boolean", default: false },
			run: { type: "string" },
		},
	});
	const [command, ...rest] = positionals;
	switch (command) {
		case "launch":
			return launch(values.live);
		case "doctor": {
			const healthy = report(await examine(pickInstance(values.run)));
			process.exitCode = healthy ? 0 : 1;
			return;
		}
		case "drive":
			return drive(pickInstance(values.run), rest);
		case "rooms":
			return rooms(pickInstance(values.run));
		case "snapshot":
			return snapshot(pickInstance(values.run), rest[0] ?? "/");
		case "timeline":
			return timeline(pickInstance(values.run), rest[0]);
		case "stop":
			return stop(pickInstance(values.run));
		default:
			say(usage);
			process.exitCode = command === undefined ? 0 : 1;
	}
};

main().catch((error: unknown) => {
	if (!(error instanceof Refusal)) throw error;
	process.stderr.write(`${error.message}\n`);
	process.exitCode = 1;
});
