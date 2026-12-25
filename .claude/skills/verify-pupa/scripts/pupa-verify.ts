#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import {
	basename,
	delimiter,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, request } from "@playwright/test";
import pg from "pg";
import { z } from "zod";
import {
	type Member,
	TimelineEvent,
} from "../../../../packages/contract/src/events.ts";
import { DeliveryId } from "../../../../packages/contract/src/ids.ts";
import { MachineToken } from "../../../../packages/contract/src/machine-api.ts";
import { versionHeaders } from "../../../../packages/contract/src/version.ts";
import {
	DeliveryList,
	paths,
	Session,
} from "../../../../packages/contract/src/web-api.ts";
import {
	askForToken,
	TokenPromptCancelledError,
} from "../../../../src/machine/ask-token.ts";
import { parseMountSpecs } from "../../../../src/machine/workspace-sync.ts";
import { blockedLaunchRoots } from "../../../../src/runtime/runners/confine.ts";
import { openPostgresStore } from "../../../../src/server/store-postgres.ts";

const skillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(skillDir, "../../..");
const runsDir = join(repoRoot, ".verify");
const journeysDir = join(runsDir, "journeys");
const builtClientDir = join(repoRoot, "dist/web");
const sourcePaths = [
	"src",
	"web",
	"packages",
	"e2e",
	"package.json",
	"pnpm-lock.yaml",
];
const serverEntry = {
	scripted: "e2e/serve.ts",
	live: "src/server/main.ts",
} as const;
const machineEntry = ["src/machine/main.ts"];
const viewport = { width: 1280, height: 820 };
const admin = {
	email: "operator@example.com",
	displayName: "Operator",
	password: "operator-password",
	orgName: "默认团队",
};

const RunId = z.string().regex(/^\d{14}-[0-9a-f]{4}$/);

const Instance = z.object({
	runId: RunId,
	mode: z.enum(["scripted", "live"]),
	pid: z.number().int().positive(),
	port: z.number().int().positive(),
	url: z.string().min(1),
	fingerprint: z.string().min(1),
	databaseUrl: z.string().min(1).optional(),
	startedAt: z.string().min(1),
	stoppedAt: z.string().nullable(),
});
type Instance = z.infer<typeof Instance>;

class Refusal extends Error {}

const say = (line: string) => process.stdout.write(`${line}\n`);
const note = (line: string) => process.stderr.write(`${line}\n`);
const rel = (path: string) => relative(repoRoot, path) || ".";

const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});

const childEnv = (settings: Record<string, string>) => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("PUPA_")),
	),
	...settings,
});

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
const signInFile = (runId: string) => join(runDirOf(runId), "admin.json");
const machinesOf = (runId: string) => join(runDirOf(runId), "machines");

const isRunDir = (runId: string) =>
	RunId.safeParse(runId).success &&
	existsSync(instanceFile(runId)) &&
	!lstatSync(runDirOf(runId)).isSymbolicLink();

const readInstance = (runId: string): Instance => {
	if (!RunId.safeParse(runId).success) {
		throw new Refusal(`${runId} is not a run id. \`launch\` prints one.`);
	}
	if (!isRunDir(runId)) throw new Refusal(`No run named ${runId}.`);
	const file = rel(instanceFile(runId));
	let body: unknown;
	try {
		body = JSON.parse(readFileSync(instanceFile(runId), "utf8"));
	} catch {
		throw new Refusal(
			`${file} is not JSON. Remove \`.verify/${runId}\` and run \`pupa-verify launch\` again.`,
		);
	}
	const instance = Instance.safeParse(body);
	if (!instance.success) {
		throw new Refusal(
			`${file} is not an instance record. Remove \`.verify/${runId}\` and run \`pupa-verify launch\` again.`,
		);
	}
	return instance.data;
};

const writeInstance = (instance: Instance) =>
	writeFileSync(
		instanceFile(instance.runId),
		`${JSON.stringify(instance, null, "\t")}\n`,
	);

const commandOf = (pid: number) => {
	const found = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
	});
	return found.status === 0 ? found.stdout : "";
};

const isOurs = ({ pid, runId, mode }: Instance) =>
	commandOf(pid).includes(`${serverEntry[mode]} --verify-run=${runId}`);

const machineTitle = (runId: string, index: string) =>
	`pupa-verify:${runId}:machine-${index}`;

const carriesMachineTitle = (command: string, runId: string) => {
	const title = machineTitle(runId, "\\d{2}");
	return (
		new RegExp(`^${title}$`).test(command.trim()) ||
		new RegExp(`(^|\\s)--title=${title}(\\s|$)`).test(command)
	);
};

const runningMachines = (runId: string) =>
	spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
		.stdout.split("\n")
		.flatMap((line) => {
			const [, pid, command = ""] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
			return pid !== undefined && carriesMachineTitle(command, runId)
				? [Number(pid)]
				: [];
		});

const signalAll = (pids: readonly number[], signal: NodeJS.Signals) => {
	for (const pid of pids) {
		try {
			process.kill(pid, signal);
		} catch {}
	}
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

const selectionFailure = (error: Refusal) => ({
	ok: false,
	checks: [{ name: "instance", ok: false, detail: error.message }],
});

const pickForJson = (runId: string | undefined, json: boolean): Instance => {
	try {
		return pickInstance(runId);
	} catch (error) {
		if (!(json && error instanceof Refusal)) throw error;
		say(JSON.stringify(selectionFailure(error), null, 2));
		throw error;
	}
};

const get = (url: string, headers: Record<string, string> = {}) =>
	fetch(url, {
		headers: { ...versionHeaders("web"), ...headers },
		signal: AbortSignal.timeout(3000),
	});

const answers = async (url: string) => {
	try {
		const [api, page] = await Promise.all([
			get(`${url}${paths.session}`),
			get(`${url}/`),
		]);
		return api.ok && (await page.text()).includes('id="root"');
	} catch {
		return false;
	}
};

const tailOf = (file: string) =>
	readFileSync(file, "utf8").trim().split("\n").slice(-15).join("\n");

const SavedSignIn = z.object({
	cookies: z.array(z.object({ name: z.string(), value: z.string() })),
});

const asAdmin = (runId: string): Record<string, string> => {
	try {
		const saved = SavedSignIn.parse(
			JSON.parse(readFileSync(signInFile(runId), "utf8")),
		);
		return {
			cookie: saved.cookies
				.map(({ name, value }) => `${name}=${value}`)
				.join("; "),
		};
	} catch {
		return {};
	}
};

const signedInUser = async ({ url, runId }: Instance) => {
	try {
		const response = await get(`${url}${paths.session}`, asAdmin(runId));
		const session = Session.parse(await response.json());
		return session.state === "signed-in" ? session.user : undefined;
	} catch {
		return undefined;
	}
};

const saveSignIn = async (
	{ url, runId }: Instance,
	path: string,
	body: Record<string, string>,
) => {
	const api = await request.newContext({
		baseURL: url,
		extraHTTPHeaders: versionHeaders("web"),
	});
	try {
		const response = await api.post(path, { data: body });
		if (!response.ok()) {
			throw new Refusal(
				`${path} answered ${response.status()}: ${await response.text()}`,
			);
		}
		await api.storageState({ path: signInFile(runId) });
	} finally {
		await api.dispose();
	}
};

const signInAgain = async (instance: Instance) => {
	if ((await signedInUser(instance))?.email === admin.email) return;
	await saveSignIn(instance, paths.login, {
		email: admin.email,
		password: admin.password,
	});
	note(`signed in again as ${admin.email}`);
};

type Check = { name: string; ok: boolean; detail: string };

const examine = async (instance: Instance): Promise<Check[]> => {
	const ours = instance.stoppedAt === null && isOurs(instance);
	const serving = ours && (await answers(instance.url));
	const user = serving ? await signedInUser(instance) : undefined;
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
		{
			name: "account",
			ok: true,
			detail:
				user === undefined
					? `the saved sign-in no longer works. The next drive, snapshot, rooms, timeline, or machine signs in as ${admin.email} again.`
					: `signed in as ${user.displayName} <${user.email}>`,
		},
	];
};

class ReportedRefusal extends Refusal {}

const report = (checks: Check[], json = false) => {
	const ok = checks.every((check) => check.ok);
	if (json) say(JSON.stringify({ ok, checks }, null, 2));
	else {
		for (const check of checks) {
			say(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}`);
		}
	}
	return ok;
};

const jsonCheck = (name: string, detail: string) =>
	JSON.stringify({ ok: false, checks: [{ name, ok: false, detail }] }, null, 2);

const requireHealthy = async (instance: Instance, json = false) => {
	const checks = await examine(instance);
	if (!checks.every((check) => check.ok)) {
		report(checks, json);
		throw new ReportedRefusal(
			"The instance failed the doctor. It was not driven.",
		);
	}
	await signInAgain(instance);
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
	const databaseUrl = await freshDatabase(runId);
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
			env: childEnv({
				PORT: String(port),
				PUPA_DATA_DIR: dataDirOf(runId),
				PUPA_HOST: "127.0.0.1",
				DATABASE_URL: databaseUrl,
			}),
		},
	);
	child.unref();
	if (child.pid === undefined) {
		rmSync(dataDirOf(runId), { recursive: true, force: true });
		throw new Refusal("The server did not start.");
	}
	const instance: Instance = {
		runId,
		mode,
		pid: child.pid,
		port,
		url,
		fingerprint: launched,
		databaseUrl,
		startedAt: new Date().toISOString(),
		stoppedAt: null,
	};
	writeInstance(instance);
	try {
		for (let attempt = 0; attempt < 200 && isOurs(instance); attempt += 1) {
			if (await answers(url)) {
				await saveSignIn(instance, paths.signup, admin);
				say(`run       ${runId}`);
				say(`mode      ${mode}`);
				say(`url       ${url}`);
				say(`operator  ${admin.email}, password ${admin.password}`);
				say(`signed in ${rel(signInFile(runId))}`);
				say(`artifacts ${rel(artifactsOf(runId))}`);
				return;
			}
			await delay(150);
		}
		throw new Refusal(
			`The server never became ready:\n${tailOf(join(runDirOf(runId), "server.log"))}`,
		);
	} catch (error) {
		child.kill("SIGKILL");
		writeInstance({ ...instance, stoppedAt: new Date().toISOString() });
		await dropDatabase(runId).catch(() => undefined);
		rmSync(dataDirOf(runId), { recursive: true, force: true });
		throw error;
	}
};

const alreadyExists = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EEXIST";

const claimNumbered = (root: string, name: (index: string) => string) => {
	for (let index = readdirSync(root).length + 1; ; index += 1) {
		const dir = join(root, name(String(index).padStart(2, "0")));
		try {
			mkdirSync(dir);
			return dir;
		} catch (error) {
			if (!alreadyExists(error)) throw error;
		}
	}
};

const claimArtifactDir = (runId: string, name: string) =>
	claimNumbered(artifactsOf(runId), (index) => `${index}-${name}`);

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
			env: childEnv({
				PUPA_VERIFY_URL: instance.url,
				PUPA_VERIFY_ARTIFACTS: output,
				PUPA_VERIFY_MODE: instance.mode,
				PUPA_VERIFY_RUN: instance.runId,
				PUPA_VERIFY_SIGN_IN: signInFile(instance.runId),
				...(instance.mode === "live" ? { PUPA_E2E: "live" } : {}),
			}),
		},
	);
	say(`evidence  ${rel(output)}`);
	process.exitCode = result.status ?? 1;
};

const snapshot = async (instance: Instance, route: string) => {
	if (!/^\/(?!\/)/.test(route)) {
		throw new Refusal(
			"Pass a route of this instance, such as /, /o/<id>, or /d/<id>.",
		);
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
			storageState: signInFile(instance.runId),
		});
		await page.goto(`${instance.url}${route}`);
		await page.locator("#root > *").first().waitFor();
		if (route.startsWith("/d/")) {
			await page
				.locator('.timeline[data-last-seq]:not([data-last-seq="0"])')
				.or(
					page.getByRole("heading", {
						name: /^(找不到这个交付|载入交付失败|登录(?: Pupa)?|Pupa 已经更新|连不上 Pupa|页面出现异常)$/,
					}),
				)
				.waitFor();
		} else if (route.startsWith("/invite/") || route.startsWith("/join/")) {
			await page
				.getByRole("heading", {
					name: /^(加入「|这个邀请发给了另一个邮箱|邀请已过期|邀请已经用过了|找不到这个邀请|载入邀请失败|Pupa 已经更新|连不上 Pupa|页面出现异常)/,
				})
				.waitFor();
		} else {
			await page
				.getByRole("heading", {
					name: /^(还没有交付|选择一个交付|找不到这个交付|找不到这个团队|载入交付失败|登录(?: Pupa)?|创建团队|Pupa 已经更新|连不上 Pupa|页面出现异常)$/,
				})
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

const describeMember = (member: Member) => {
	if (member.kind === "human") {
		return `human @${member.handle} ${member.role}`;
	}
	const { host } = member.agent;
	return `agent @${member.handle} on ${host.kind === "server" ? "the server" : `machine ${JSON.stringify(host.machineName)}`}`;
};

const summarize = (event: TimelineEvent) => {
	switch (event.kind) {
		case "member.joined":
			return describeMember(event.member);
		case "message.posted":
			return `${event.message.id} ${JSON.stringify(event.message.body.slice(0, 80))}`;
		case "run.queued":
			return `${event.run.id} for ${event.run.agentId}`;
		case "run.started":
			return event.runId;
		case "run.waiting":
			return `${event.runId} waiting until ${event.deadline}`;
		case "run.recovering":
			return `${event.runId} recovering`;
		case "run.resumed":
			return `${event.runId} resumed after ${event.interruptedMs}ms`;
		case "run.progress":
			return `${event.runId} ${JSON.stringify(event.step)}`;
		case "run.finished":
			return `${event.runId} ${JSON.stringify(event.outcome)}`;
		case "recovery.failed":
			return `${event.machineName} ${event.cause} ${event.runIds.length}`;
		case "context.patched":
			return `${event.patches.length} field patch(es) by ${event.authorId}`;
		case "artifact.published":
			return `${event.artifact.id} ${event.artifact.name} v${event.artifact.version}`;
		case "artifact.accepted":
			return `${event.artifactId} ${event.lineageKey} (${event.strategy})`;
		case "check.proposed":
			return `${event.checks.length} check(s) proposed by ${event.proposedBy}`;
		case "check.decided":
			return `${event.checkId} ${event.agreed ? "agreed" : "dropped"} by ${event.by}`;
		case "check.ran":
			return `${event.checkId} ${event.outcome.status} (exit ${String(event.outcome.exitCode)}) on ${event.runId}`;
		case "command.requested":
			return `${event.command.id} for ${event.runId}: ${JSON.stringify(event.command.command)}`;
		case "command.parked":
			return `${event.commandId} still open`;
		case "command.decided":
			return `${event.commandId} ${event.allowed ? "allowed" : "refused"} by ${event.by}`;
		case "command.claimed":
			return `${event.commandId} claimed by ${event.runId}`;
		case "workspace.updated":
			return `${event.workspaceId} ${event.syncMode}`;
		case "delivery.review_requested":
			return `review requested by ${event.requestedBy}${event.summary === undefined ? "" : ` ${JSON.stringify(event.summary)}`}`;
		case "edition.finalized":
			return `${event.edition.id} #${event.edition.number} (${event.edition.artifactIds.length}) by ${event.finalizedBy}`;
		case "delivery.reopened":
			return `reopened from ${event.fromEditionId} by ${event.reopenedBy}${event.reason === undefined ? "" : ` ${JSON.stringify(event.reason)}`}`;
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
};

const readLiveTimeline = async ({ url, runId }: Instance, id: DeliveryId) => {
	const quiet = new AbortController();
	let timer = setTimeout(() => quiet.abort(), 5000);
	const events: TimelineEvent[] = [];
	try {
		const response = await fetch(`${url}${paths.events(id)}?after=0`, {
			headers: { ...versionHeaders("web"), ...asAdmin(runId) },
			signal: quiet.signal,
		});
		if (!response.ok || response.body === null) {
			throw new Refusal(
				`${url} has no delivery ${id} that ${admin.displayName} belongs to.`,
			);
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
	const events = await readLiveTimeline(instance, parsed.data);
	for (const event of events) {
		say(`#${event.seq} ${event.kind} ${summarize(event)}`);
	}
	say(`evidence  ${rel(writeTimeline(instance.runId, parsed.data, events))}`);
};

export const deliveryListOutcome = (status: number, body: unknown) => {
	const parsed = DeliveryList.safeParse(body);
	if (parsed.success) {
		return {
			ok: true as const,
			deliveries: parsed.data.deliveries.map((delivery) => ({
				id: delivery.id,
				title: delivery.title,
				route: `/d/${delivery.id}`,
			})),
		};
	}
	const detail =
		status >= 200 && status < 300
			? "The delivery list was not the expected JSON. Run `pupa-verify doctor`."
			: `GET /api/deliveries answered ${status}. Run \`pupa-verify doctor\`.`;
	return { ok: false as const, detail };
};

const rooms = async (instance: Instance, json: boolean) => {
	try {
		await requireHealthy(instance, json);
		let listed: Response;
		try {
			listed = await get(
				`${instance.url}${paths.deliveries}`,
				asAdmin(instance.runId),
			);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			if (json) say(jsonCheck("deliveries", detail));
			throw new ReportedRefusal(`Could not read the delivery list. ${detail}`);
		}
		let body: unknown;
		try {
			body = await listed.json();
		} catch {
			body = undefined;
		}
		const outcome = deliveryListOutcome(listed.status, body);
		if (!outcome.ok) {
			if (json) say(jsonCheck("deliveries", outcome.detail));
			throw new ReportedRefusal(outcome.detail);
		}
		if (json) {
			say(JSON.stringify({ deliveries: outcome.deliveries }, null, 2));
			return;
		}
		for (const delivery of outcome.deliveries) {
			say(`${delivery.route}  ${delivery.title}`);
		}
	} catch (error) {
		if (!json || error instanceof ReportedRefusal) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		say(jsonCheck("rooms", detail));
		if (error instanceof Refusal) throw error;
		throw new Refusal(detail);
	}
};

const readMachineToken = async () => {
	const typed = await askForToken(process.stdin, process.stderr).catch(
		(error: unknown) => {
			if (error instanceof TokenPromptCancelledError) return "";
			throw error;
		},
	);
	const parsed = MachineToken.safeParse(typed);
	if (!parsed.success) {
		throw new Refusal(
			"Write the machine token, the pmt_… value that the 我的机器 dialog shows once, to standard input.",
		);
	}
	return parsed.data;
};

const scriptedProgramCandidates = (runId: string) => [
	join(tmpdir(), "pupa-verify-bin", runId),
	join(homedir(), ".pupa", "verify-bin", runId),
];

const realOf = (path: string) => {
	const absolute = resolve(path);
	let current = absolute;
	for (;;) {
		try {
			const real = realpathSync.native(current);
			const rest = relative(current, absolute);
			return rest === "" ? real : join(real, rest);
		} catch {
			const parent = dirname(current);
			if (parent === current) return absolute;
			current = parent;
		}
	}
};

const within = (root: string, path: string) => {
	const from = relative(root, path);
	return from === "" || (!from.startsWith("..") && !isAbsolute(from));
};

const shimInsideProbeBlock = (dir: string, project: string) => {
	const place = realOf(dir);
	return blockedLaunchRoots(project).some((root) => {
		const blocked = realOf(root);
		return within(blocked, place) || within(resolve(root), place);
	});
};

const privateDirectory = (dir: string, exclusive: boolean) => {
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EEXIST") throw error;
		if (exclusive) return false;
	}
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	const owned =
		typeof process.getuid !== "function" || stat?.uid === process.getuid();
	if (
		stat === undefined ||
		stat.isSymbolicLink() ||
		!stat.isDirectory() ||
		!owned
	) {
		return false;
	}
	try {
		chmodSync(dir, 0o700);
	} catch {
		return false;
	}
	const checked = lstatSync(dir);
	return (
		!checked.isSymbolicLink() &&
		checked.isDirectory() &&
		(checked.mode & 0o777) === 0o700 &&
		(typeof process.getuid !== "function" || checked.uid === process.getuid())
	);
};

const claimPrivateDir = (dir: string) => {
	const parent = dirname(dir);
	const above = dirname(parent);
	if (above !== tmpdir() && above !== homedir()) {
		if (!privateDirectory(above, false)) return false;
	}
	return (
		privateDirectory(parent, false) &&
		(privateDirectory(dir, true) || privateDirectory(dir, false))
	);
};

export const scriptedProgramDir = (
	runId: string,
	project: string,
	extraRoots: readonly string[] = [],
) => {
	const roots = [project, ...extraRoots];
	const choices = scriptedProgramCandidates(runId).filter(
		(dir) => !roots.some((root) => shimInsideProbeBlock(dir, root)),
	);
	if (choices.length === 0) {
		throw new Refusal(
			`The scripted claude, codex, grok, and agy commands would sit inside ${roots.join(", ")}, so the probe would reject them. Pass --dir for a project that contains neither ${tmpdir()} nor ${join(homedir(), ".pupa", "verify-bin")}.`,
		);
	}
	for (const dir of choices) {
		if (claimPrivateDir(dir)) return dir;
	}
	throw new Refusal(
		`A directory for the scripted claude, codex, grok, and agy commands already exists or is a symlink. Remove ${choices.join(" and ")} and run machine again.`,
	);
};

const scriptedPrograms = (
	instance: Instance,
	project: string,
	extraRoots: readonly string[] = [],
) => {
	if (instance.mode !== "scripted") return "";
	const bin = scriptedProgramDir(instance.runId, project, extraRoots);
	rememberProgramDir(instance.runId, bin);
	const script = join(repoRoot, "e2e/fake-programs.ts");
	for (const name of ["claude", "codex", "grok", "agy"]) {
		writeFileSync(
			join(bin, name),
			`#!/bin/sh\nexec "${process.execPath}" "${script}" ${name} "$@"\n`,
			{ mode: 0o755 },
		);
	}
	return `${bin}${delimiter}`;
};

const scriptedProgramsFile = (runId: string) =>
	join(runDirOf(runId), "scripted-programs");

const isRecordedShim = (runId: string, dir: string) =>
	basename(dir) === runId &&
	(basename(dirname(dir)) === "pupa-verify-bin" ||
		basename(dirname(dir)) === "verify-bin");

const rememberedPrograms = (runId: string) => {
	const file = scriptedProgramsFile(runId);
	if (!existsSync(file)) return [];
	return [
		...new Set(
			readFileSync(file, "utf8")
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => isAbsolute(line) && isRecordedShim(runId, line)),
		),
	];
};

const rememberProgramDir = (runId: string, dir: string) => {
	const next = new Set(rememberedPrograms(runId));
	next.add(dir);
	writeFileSync(scriptedProgramsFile(runId), `${[...next].join("\n")}\n`);
};

const readyPrograms = ["antigravity", "grok"] as const;
type ReadyProgram = (typeof readyPrograms)[number];
// Grok CLI still has the program id `cursor` on the wire, so keep that name working.
const readyAliases: Record<string, ReadyProgram> = { cursor: "grok" };

const parseReadyPrograms = (values: readonly string[]): Set<ReadyProgram> => {
	const chosen = new Set<ReadyProgram>();
	for (const raw of values) {
		for (const item of raw.split(",")) {
			const given = item.trim();
			if (given === "") continue;
			const name = readyAliases[given] ?? given;
			if (!(readyPrograms as readonly string[]).includes(name)) {
				throw new Refusal(
					`Unknown --ready program ${JSON.stringify(given)}. Pass one of: ${readyPrograms.join(", ")}.`,
				);
			}
			chosen.add(name as ReadyProgram);
		}
	}
	return chosen;
};

const machinePath = (
	instance: Instance,
	workDir: string,
	mountRoots: readonly string[],
) => {
	const inherited = (process.env.PATH ?? "")
		.split(delimiter)
		.filter((dir) => dir !== "")
		.join(delimiter);
	return `${scriptedPrograms(instance, workDir, mountRoots)}${inherited}`;
};

const machine = async (
	instance: Instance,
	given: string | undefined,
	mounts: readonly string[],
	ready: ReadonlySet<ReadyProgram>,
) => {
	if (ready.size > 0 && instance.mode !== "scripted") {
		throw new Refusal(
			"--ready applies only to a scripted instance. A live instance probes real programs on PATH.",
		);
	}
	const parsedMounts = parseMountSpecs(mounts, process.cwd());
	if (!parsedMounts.ok) {
		throw new Refusal(parsedMounts.error);
	}
	const mountArgs = mounts.flatMap((rawSpec, index) => {
		const mount = parsedMounts.mounts[index];
		const eq = rawSpec.indexOf("=");
		return mount === undefined
			? []
			: ["--mount", `${rawSpec.slice(0, eq)}=${mount.rootPath}`];
	});
	const mountRoots = parsedMounts.mounts.map((mount) => mount.rootPath);
	const token = await readMachineToken();
	const project = given === undefined ? undefined : resolve(given);
	if (
		project !== undefined &&
		!statSync(project, { throwIfNoEntry: false })?.isDirectory()
	) {
		throw new Refusal(`--dir ${given} is not a directory.`);
	}
	await requireHealthy(instance);
	const root = machinesOf(instance.runId);
	mkdirSync(root, { recursive: true });
	if (!lstatSync(root).isDirectory()) {
		throw new Refusal(`${rel(root)} is not a directory. Remove it first.`);
	}
	const dir = claimNumbered(root, (index) => index);
	const index = basename(dir);
	const workDir = project ?? join(dir, "project");
	mkdirSync(workDir, { recursive: true });
	const logFile = join(dir, "machine.log");
	const child = spawn(
		process.execPath,
		[
			`--title=${machineTitle(instance.runId, index)}`,
			...machineEntry,
			"--server",
			instance.url,
			"--dir",
			workDir,
			...mountArgs,
		],
		{
			cwd: repoRoot,
			detached: true,
			stdio: ["pipe", openSync(logFile, "a"), openSync(logFile, "a")],
			env: childEnv({
				PATH: machinePath(instance, workDir, mountRoots),
				...(ready.has("antigravity") ? { PUPA_E2E_AGY_READY: "1" } : {}),
				...(ready.has("grok") ? { PUPA_E2E_CURSOR_LOGGED_IN: "1" } : {}),
			}),
		},
	);
	child.stdin?.end(`${token}\n`);
	child.unref();
	const { pid } = child;
	const alive = () =>
		pid !== undefined && carriesMachineTitle(commandOf(pid), instance.runId);
	for (let attempt = 0; attempt < 300 && alive(); attempt += 1) {
		if (
			readFileSync(logFile, "utf8").includes(
				'"event":"machine.programs_reported"',
			)
		) {
			say(`machine   ${index}, pid ${pid}, connected to ${instance.url}`);
			say(`dir       ${rel(workDir)}`);
			say(`log       ${rel(logFile)}`);
			return;
		}
		await delay(100);
	}
	if (pid !== undefined && alive()) signalAll([pid], "SIGTERM");
	throw new Refusal(`The machine did not connect:\n${tailOf(logFile)}`);
};

const archiveStoredTimelines = async (instance: Instance) => {
	if (instance.databaseUrl === undefined) return 0;
	const store = await openPostgresStore(instance.databaseUrl);
	try {
		const deliveries = await store.deliveries();
		for (const delivery of deliveries) {
			writeTimeline(
				instance.runId,
				delivery.id,
				await store.eventsAfter(delivery.id, 0),
			);
		}
		return deliveries.length;
	} finally {
		await store.close();
	}
};

const adminDatabaseUrl = () => {
	const url = dropConnection();
	if (url === undefined) {
		throw new Refusal(
			"Set DATABASE_URL to a postgres:// URL. `docker compose up -d` starts one at postgres://pupa:pupa@127.0.0.1:5432/pupa.",
		);
	}
	return url;
};

const databaseNameFor = (runId: string) =>
	`pupa_verify_${runId.replaceAll("-", "_")}`;

const freshDatabase = async (runId: string) => {
	const admin = adminDatabaseUrl();
	const name = databaseNameFor(runId);
	const client = new pg.Client({ connectionString: admin });
	try {
		await client.connect();
		try {
			await client.query(`CREATE DATABASE ${name}`);
		} finally {
			await client.end();
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Refusal(`Could not create database ${name}: ${detail}`);
	}
	const url = new URL(admin);
	url.pathname = `/${name}`;
	return url.toString();
};

const dropConnection = () => {
	const admin = process.env.DATABASE_URL?.trim() ?? "";
	return /^postgres(ql)?:\/\//i.test(admin) ? admin : undefined;
};

const dropDatabase = async (runId: string) => {
	const admin = dropConnection();
	if (admin === undefined) return;
	const client = new pg.Client({ connectionString: admin });
	await client.connect();
	try {
		await client.query(
			`DROP DATABASE IF EXISTS ${databaseNameFor(runId)} WITH (FORCE)`,
		);
	} finally {
		await client.end();
	}
};

const waitUntilGone = async (instance: Instance, attempts: number) => {
	for (let attempt = 0; attempt < attempts && isOurs(instance); attempt += 1) {
		await delay(100);
	}
	return !isOurs(instance);
};

const stopMachines = async (runId: string) => {
	const found = runningMachines(runId);
	signalAll(found, "SIGTERM");
	for (
		let attempt = 0;
		attempt < 50 && runningMachines(runId).length > 0;
		attempt += 1
	) {
		await delay(100);
	}
	signalAll(runningMachines(runId), "SIGKILL");
	return found.length;
};

const stopPlan = (instance: Instance) => ({
	command: "stop",
	dryRun: true,
	changed: false,
	runId: instance.runId,
	wouldStopServer: instance.stoppedAt === null && isOurs(instance),
	wouldStopMachinePids: runningMachines(instance.runId),
	wouldDropDatabase:
		instance.databaseUrl !== undefined && dropConnection() !== undefined,
	wouldDelete: [
		rel(dataDirOf(instance.runId)),
		rel(signInFile(instance.runId)),
		...rememberedPrograms(instance.runId),
		...(existsSync(scriptedProgramsFile(instance.runId))
			? [rel(scriptedProgramsFile(instance.runId))]
			: []),
	],
	wouldKeep: rel(artifactsOf(instance.runId)),
});

const stopSelectionPlan = (detail: string) => ({
	command: "stop",
	dryRun: true,
	changed: false,
	ok: false,
	detail,
});

const stop = async (instance: Instance) => {
	const machines = await stopMachines(instance.runId);
	if (instance.stoppedAt === null && isOurs(instance)) {
		process.kill(instance.pid, "SIGTERM");
		if (!(await waitUntilGone(instance, 100))) {
			process.kill(instance.pid, "SIGKILL");
			await waitUntilGone(instance, 30);
		}
	}
	const saved = await archiveStoredTimelines(instance);
	if (instance.databaseUrl !== undefined) await dropDatabase(instance.runId);
	rmSync(dataDirOf(instance.runId), { recursive: true, force: true });
	rmSync(signInFile(instance.runId), { force: true });
	for (const dir of rememberedPrograms(instance.runId)) {
		rmSync(dir, { recursive: true, force: true });
	}
	rmSync(scriptedProgramsFile(instance.runId), { force: true });
	writeInstance({
		...instance,
		stoppedAt: instance.stoppedAt ?? new Date().toISOString(),
	});
	say(`machines  ${machines} stopped`);
	say(`saved     ${saved} stored timeline(s)`);
	say(`stopped   ${instance.runId}`);
	say(`evidence  ${rel(artifactsOf(instance.runId))}`);
};

const usage = `pupa-verify <command>

  launch [--live]                build, start an isolated instance on 127.0.0.1, sign up Operator
  doctor [--run id] [--json]     read-only. Is this instance worth driving?
  rooms [--run id] [--json]      list the route and title of each delivery Operator is in
  snapshot <route> [--run id]    print the ARIA tree of a route and save a screenshot
  drive <spec…> [--run id]       run Playwright specs against the instance, signed in as Operator
  timeline <dlv_id> [--run id]   print and save a delivery's events so far. The saved file is JSON lines
  machine [--dir d] [--mount name=dir] [--ready p] [--run id]
                                 read a machine token on stdin, start the machine program, wait until it connects
                                 (--mount is repeatable; --ready antigravity|grok marks scripted shims ready)
  stop [--run id] [--dry-run]    stop the machines and the instance, save its stored timelines, delete its data and sign-in

stop --dry-run prints one JSON object and deletes nothing. When it cannot pick one instance, that object has ok false. Evidence under .verify/<run>/artifacts stays either way.
doctor --json and rooms --json print one JSON object. Other commands print prose.
launch creates a database and signs up Operator. It has no --dry-run, because skipping the build would not be the launch you run.
Pass --help to print this text and do nothing else.`;

const positionalCounts = {
	launch: [0, 0],
	doctor: [0, 0],
	rooms: [0, 0],
	stop: [0, 0],
	snapshot: [1, 1],
	timeline: [1, 1],
	machine: [0, 0],
	drive: [1, Number.POSITIVE_INFINITY],
} satisfies Record<string, [number, number]>;

const isCommand = (name: string): name is keyof typeof positionalCounts =>
	Object.hasOwn(positionalCounts, name);

const argumentHint = (command: keyof typeof positionalCounts) => {
	switch (command) {
		case "snapshot":
			return "Pass the route, for example `/`.";
		case "timeline":
			return "Pass a delivery id, the dlv_… part of the room URL.";
		case "drive":
			return "Pass a spec path, such as `.verify/journeys/<name>.spec.ts`.";
		default:
			return "This command takes no path argument.";
	}
};

const main = async () => {
	let values: {
		live: boolean;
		run?: string;
		dir?: string;
		mount?: string[];
		ready?: string[];
		"dry-run": boolean;
		json: boolean;
		help: boolean;
	};
	let positionals: string[];
	try {
		({ values, positionals } = parseArgs({
			allowPositionals: true,
			options: {
				live: { type: "boolean", default: false },
				run: { type: "string" },
				dir: { type: "string" },
				mount: { type: "string", multiple: true },
				ready: { type: "string", multiple: true },
				"dry-run": { type: "boolean", default: false },
				json: { type: "boolean", default: false },
				help: { type: "boolean", default: false },
			},
		}));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Refusal(`${message}\n\n${usage}`);
	}
	const [command, ...rest] = positionals;
	if (values.help || command === undefined || !isCommand(command)) {
		say(usage);
		process.exitCode = values.help || command === undefined ? 0 : 1;
		return;
	}
	if (values.live && command !== "launch") {
		throw new Refusal(`\`${command}\` has no --live.\n\n${usage}`);
	}
	if (values["dry-run"] && command !== "stop") {
		throw new Refusal(
			`\`${command}\` has no --dry-run.\n\`stop --dry-run\` prints one JSON object and deletes nothing.\n\`launch\` creates a database and signs up Operator. A plan that skips the build would not be that launch.\n\n${usage}`,
		);
	}
	if (values.json && command !== "doctor" && command !== "rooms") {
		throw new Refusal(
			`\`${command}\` has no --json.\n\`doctor --json\` and \`rooms --json\` print one JSON object. This command prints prose.\nThe instance record is \`.verify/<run>/instance.json\`, and \`timeline\` writes JSON lines under the artifacts directory.\n\n${usage}`,
		);
	}
	if (values.dir !== undefined && command !== "machine") {
		throw new Refusal(`\`${command}\` has no --dir.\n\n${usage}`);
	}
	if ((values.mount?.length ?? 0) > 0 && command !== "machine") {
		throw new Refusal(`\`${command}\` has no --mount.\n\n${usage}`);
	}
	if ((values.ready?.length ?? 0) > 0 && command !== "machine") {
		throw new Refusal(`\`${command}\` has no --ready.\n\n${usage}`);
	}
	const [least, most] = positionalCounts[command];
	if (rest.length < least || rest.length > most) {
		const span = least === most ? `${least}` : `${least} or more`;
		throw new Refusal(
			`\`${command}\` takes ${span} argument(s) and got ${rest.length}.\n${argumentHint(command)}\nPass --run <id> only when more than one instance is running.\n\n${usage}`,
		);
	}
	const [first = ""] = rest;
	switch (command) {
		case "launch":
			return launch(values.live);
		case "doctor": {
			const healthy = report(
				await examine(pickForJson(values.run, values.json)),
				values.json,
			);
			process.exitCode = healthy ? 0 : 1;
			return;
		}
		case "rooms":
			return rooms(pickForJson(values.run, values.json), values.json);
		case "snapshot":
			return snapshot(pickInstance(values.run), first);
		case "drive":
			return drive(pickInstance(values.run), rest);
		case "timeline":
			return timeline(pickInstance(values.run), first);
		case "machine":
			return machine(
				pickInstance(values.run),
				values.dir,
				values.mount ?? [],
				parseReadyPrograms(values.ready ?? []),
			);
		case "stop": {
			let instance: Instance;
			try {
				instance = pickInstance(values.run);
			} catch (error) {
				if (!(values["dry-run"] && error instanceof Refusal)) throw error;
				say(JSON.stringify(stopSelectionPlan(error.message), null, 2));
				throw error;
			}
			if (values["dry-run"]) {
				say(JSON.stringify(stopPlan(instance), null, 2));
				return;
			}
			return stop(instance);
		}
		default: {
			const _exhaustive: never = command;
			return _exhaustive;
		}
	}
};

if (import.meta.main) {
	main().catch((error: unknown) => {
		if (!(error instanceof Refusal)) throw error;
		process.stderr.write(`${error.message}\n`);
		process.exitCode = 1;
	});
}
