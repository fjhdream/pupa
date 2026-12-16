import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
	type Browser,
	type BrowserContext,
	type CDPSession,
	chromium,
	type Page,
} from "@playwright/test";
import { DeliveryId } from "../../packages/contract/src/ids.ts";
import { versionHeaders } from "../../packages/contract/src/version.ts";
import { paths, Session } from "../../packages/contract/src/web-api.ts";
import {
	createTestDatabase,
	stopTestPostgres,
	testPostgresInfo,
} from "../../src/server/test-postgres.ts";
import type { CommandName, FlagName, Flags } from "./catalog.ts";
import {
	type ConsoleEntry,
	createFeed,
	formatConsole,
	formatNetwork,
	formatServer,
	isFailure,
	isProblem,
	type NetworkEntry,
	type ServerLine,
	summarizeNetwork,
} from "./feeds.ts";
import {
	type ComponentNode,
	type PageState,
	readPageState,
	readReactTree,
	readVitals,
	scrollPage,
	waitForQuietDom,
} from "./page-scripts.ts";
import { CpuProfile, formatProfile, summarizeProfile } from "./profile.ts";
import {
	administrator,
	Call,
	codeHash,
	defaultPassword,
	endSessionProcesses,
	type Frame,
	isSessionProcess,
	lockFile,
	processTitle,
	repoRoot,
	type SessionRecord,
	type Status,
	sessionDir,
	sessionFile,
	type Target,
	tokenHeader,
} from "./session.ts";

export type DaemonOptions = {
	name: string;
	live: boolean;
	prod: boolean;
	url: string | undefined;
	cdp: string | undefined;
	headed: boolean;
};

type Io = {
	args: string[];
	flags: Flags;
	out: (line: string) => void;
	gone: AbortSignal;
};
type Handler = (io: Io) => Promise<void>;
type DaemonCommand = Exclude<
	CommandName,
	"doctor" | "cleanup" | "bench" | "bench-diff"
>;

class Failure extends Error {}

const wideViewport = { width: 1280, height: 820 };
const narrowViewport = { width: 390, height: 844 };
const busyRuns = '.run[data-state="queued"], .run[data-state="running"]';
const models = new Map([
	["haiku", "claude-haiku-5-5"],
	["sonnet", "claude-sonnet-5-5"],
	["opus", "claude-opus-5-5"],
	["fable", "claude-fable-5-2"],
]);

type AriaRole = Parameters<Page["getByRole"]>[0];
const ariaRoles = [
	"alert",
	"alertdialog",
	"article",
	"banner",
	"button",
	"cell",
	"checkbox",
	"combobox",
	"complementary",
	"contentinfo",
	"dialog",
	"form",
	"grid",
	"group",
	"heading",
	"img",
	"link",
	"list",
	"listbox",
	"listitem",
	"log",
	"main",
	"menu",
	"menuitem",
	"navigation",
	"option",
	"paragraph",
	"progressbar",
	"radio",
	"region",
	"row",
	"search",
	"searchbox",
	"separator",
	"slider",
	"status",
	"switch",
	"tab",
	"table",
	"tablist",
	"tabpanel",
	"textbox",
	"toolbar",
	"tooltip",
] as const satisfies readonly AriaRole[];
const isAriaRole = (role: string): role is (typeof ariaRoles)[number] =>
	ariaRoles.some((known) => known === role);

const now = () => new Date().toISOString();
const rel = (path: string) => relative(repoRoot, path) || ".";

const textFlag = (flags: Flags, name: FlagName) => {
	const value = flags[name];
	return typeof value === "string" ? value : undefined;
};

const numberFlag = (flags: Flags, name: FlagName, fallback: number) => {
	const value = textFlag(flags, name);
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) throw new Failure(`--${name} takes a number.`);
	return parsed;
};

const passwordCheckMs = 15_000;

const firstOf = (
	done: Promise<unknown>,
	refused: Promise<unknown>,
): Promise<"done" | "refused" | "timeout"> =>
	Promise.race([
		done.then(
			() => "done" as const,
			() => "timeout" as const,
		),
		refused.then(
			() => "refused" as const,
			() => "timeout" as const,
		),
	]);

const childEnv = (settings: Record<string, string>) => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("PUPA_")),
	),
	...settings,
});

const freePort = () =>
	new Promise<number>((done, fail) => {
		const probe = createTcpServer();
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

const hasExited = (child: ChildProcess) =>
	child.exitCode !== null || child.signalCode !== null;

const end = async (child: ChildProcess) => {
	if (hasExited(child)) return;
	const exited = new Promise<void>((done) => child.once("exit", () => done()));
	child.kill("SIGTERM");
	await Promise.race([exited, delay(5000)]);
	if (!hasExited(child)) child.kill("SIGKILL");
};

const answers = async (url: string) => {
	try {
		const signal = AbortSignal.timeout(3000);
		const [api, page] = await Promise.all([
			fetch(`${url}${paths.session}`, {
				headers: versionHeaders("web"),
				signal,
			}),
			fetch(`${url}/`, { signal }),
		]);
		return api.ok && page.ok;
	} catch {
		return false;
	}
};

const describeAccount = (session: Session | null) => {
	if (session === null) return "account unknown";
	switch (session.state) {
		case "setup":
			return "no account yet";
		case "anonymous":
			return "signed out";
		case "signed-in":
			return `signed in as ${session.user.email}`;
		default: {
			const _exhaustive: never = session;
			return _exhaustive;
		}
	}
};

const describeState = (state: PageState, session: Session | null) =>
	[
		describeAccount(session),
		`at ${state.route}`,
		state.heading === null ? null : `"${state.heading}"`,
		state.messages === 0 ? null : `${state.messages} messages`,
		state.runs.length === 0 ? null : `runs: ${state.runs.join(", ")}`,
		state.dialog === null ? null : `dialog: ${state.dialog}`,
		state.menu === null ? null : `menu: ${state.menu}`,
		state.composer === null || state.composer === ""
			? null
			: `composer: ${JSON.stringify(state.composer)}`,
		state.banner === null ? null : `banner: ${state.banner}`,
		...state.alerts.map((alert) => `alert: ${alert}`),
	]
		.filter((part) => part !== null)
		.join(" · ");

const describeTree = (
	nodes: readonly ComponentNode[],
	level: number,
): string[] =>
	nodes.flatMap((node) => [
		[
			`${"  ".repeat(level)}${node.name}`,
			node.key === null ? "" : ` key=${node.key}`,
			node.props === "" ? "" : ` ${node.props}`,
			node.host === null ? "" : `  → ${node.host}`,
		].join(""),
		...describeTree(node.children, level + 1),
	]);

const describeError = (error: unknown) =>
	stripVTControlCharacters(
		error instanceof Error ? error.message : String(error),
	)
		.split("\n")
		.slice(0, 14)
		.join("\n");

const claimLock = (name: string) => {
	const file = lockFile(name);
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const descriptor = openSync(file, "wx");
			writeSync(descriptor, String(process.pid));
			closeSync(descriptor);
			return true;
		} catch {
			const holder = Number(readFileSync(file, "utf8"));
			if (holder > 0 && isSessionProcess(holder, name, "daemon")) return false;
			rmSync(file, { force: true });
		}
	}
	return false;
};

const pickCdpPage = async (
	browser: Browser,
): Promise<{ context: BrowserContext; page: Page }> => {
	const isHttpPage = (candidate: Page) => {
		const url = candidate.url();
		return /^https?:\/\//i.test(url) && !url.startsWith("data:");
	};
	const find = () => {
		for (const ctx of browser.contexts()) {
			const match = ctx.pages().find(isHttpPage);
			if (match !== undefined) return { context: ctx, page: match };
		}
		return null;
	};
	for (let attempt = 0; attempt < 20; attempt += 1) {
		const found = find();
		if (found !== null) return found;
		await delay(150);
	}
	const existingContext = browser.contexts()[0];
	if (existingContext !== undefined) {
		const existingPage = existingContext.pages()[0];
		if (existingPage !== undefined) {
			return { context: existingContext, page: existingPage };
		}
		return { context: existingContext, page: await existingContext.newPage() };
	}
	const freshContext = await browser.newContext();
	return { context: freshContext, page: await freshContext.newPage() };
};

const pageOrigin = (url: string, fallback: string) => {
	if (URL.canParse(url)) {
		const parsed = new URL(url);
		if (/^https?:$/.test(parsed.protocol)) return parsed.origin;
	}
	return fallback;
};

const describeTargetInfo = (target: Target) => {
	switch (target.kind) {
		case "managed":
			return `managed ${target.web} server with a ${target.agent} agent`;
		case "attached":
			return "attached to an app this session does not manage";
		case "cdp":
			return `attached via CDP to ${target.cdpUrl}`;
		default: {
			const _exhaustive: never = target;
			return _exhaustive;
		}
	}
};

export const runDaemon = async (options: DaemonOptions) => {
	const { name, headed } = options;
	const dir = sessionDir(name);
	const artifactsDir = join(dir, "artifacts");
	const dataDir = join(dir, "data");
	mkdirSync(artifactsDir, { recursive: true });
	if (!claimLock(name)) return;

	const target: Target =
		options.cdp !== undefined
			? { kind: "cdp", cdpUrl: options.cdp.replace(/\/$/, "") }
			: options.url !== undefined
				? { kind: "attached", url: options.url.replace(/\/$/, "") }
				: {
						kind: "managed",
						agent: options.live ? "live" : "scripted",
						web: options.prod ? "prod" : "dev",
					};

	const consoleFeed = createFeed<ConsoleEntry>();
	const networkFeed = createFeed<NetworkEntry>();
	const serverFeed = createFeed<ServerLine>();
	const pending = new Map<object, NetworkEntry>();
	const openStreams = new Map<object, NetworkEntry>();
	const children: ChildProcess[] = [];
	let activeBrowser: Browser | undefined;

	const stopChildren = async () => {
		await Promise.all(children.map(end));
		await endSessionProcesses(name, ["server", "vite"]);
	};

	const abandon = async (error: unknown) => {
		process.stderr.write(`${describeError(error)}\n`);
		await activeBrowser?.close().catch(() => undefined);
		await stopChildren();
		await stopTestPostgres().catch(() => undefined);
		rmSync(lockFile(name), { force: true });
		process.exit(1);
	};

	if (
		target.kind === "managed" &&
		target.web === "prod" &&
		!existsSync(join(repoRoot, "dist/web/index.html"))
	) {
		await abandon(
			new Error(
				"Built web bundle not found at dist/web/index.html. Run `pnpm build` first.",
			),
		);
		return;
	}

	let databaseUrl: string | null = null;
	if (target.kind === "managed") {
		try {
			databaseUrl =
				process.env.DATABASE_URL !== undefined &&
				/^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL)
					? process.env.DATABASE_URL
					: await createTestDatabase();
		} catch (error) {
			await abandon(error);
			return;
		}
	}

	const capture = (child: ChildProcess, source: ServerLine["source"]) => {
		for (const stream of [child.stdout, child.stderr]) {
			let rest = "";
			stream?.setEncoding("utf8").on("data", (chunk: string) => {
				const lines = `${rest}${chunk}`.split("\n");
				rest = lines.pop() ?? "";
				for (const line of lines.filter((text) => text.trim() !== "")) {
					const entry: ServerLine = { at: now(), source, line };
					serverFeed.push(entry);
					appendFileSync(join(dir, "app.log"), `${formatServer(entry)}\n`);
				}
			});
		}
		children.push(child);
		return child;
	};

	let apiPort: number | null = null;
	let webPort: number | null = null;
	try {
		if (target.kind === "managed") {
			apiPort = await freePort();
			if (target.web === "dev") webPort = await freePort();
		}
	} catch (error) {
		await abandon(error);
		return;
	}

	const apiUrl = apiPort === null ? null : `http://127.0.0.1:${apiPort}`;
	let appUrl =
		target.kind === "attached"
			? target.url
			: target.kind === "cdp"
				? target.cdpUrl
				: webPort !== null
					? `http://127.0.0.1:${webPort}`
					: `http://127.0.0.1:${apiPort}`;

	const apiAnswers = () =>
		apiUrl === null
			? Promise.resolve(true)
			: fetch(`${apiUrl}${paths.session}`, {
					headers: versionHeaders("web"),
					signal: AbortSignal.timeout(2000),
				}).then(
					(response) => response.ok,
					() => false,
				);

	const untilApiAnswers = async (wanted: boolean, attempts: number) => {
		for (let attempt = 0; attempt < attempts; attempt += 1) {
			if ((await apiAnswers()) === wanted) return true;
			await delay(100);
		}
		return false;
	};

	const startServer = () => {
		if (databaseUrl === null || apiPort === null) {
			throw new Error("Cannot start managed server without database or port.");
		}
		mkdirSync(dataDir, { recursive: true });
		const watchArgs =
			target.kind === "managed" && target.web === "prod" ? [] : ["--watch"];
		return capture(
			spawn(
				process.execPath,
				[
					`--title=${processTitle(name, "server")}`,
					...watchArgs,
					...(options.live
						? ["src/server/main.ts"]
						: ["e2e/serve.ts", `--data-dir=${dataDir}`, "--log"]),
				],
				{
					cwd: repoRoot,
					stdio: ["ignore", "pipe", "pipe"],
					env: childEnv({
						PORT: String(apiPort),
						PUPA_DATA_DIR: dataDir,
						PUPA_HOST: "127.0.0.1",
						DATABASE_URL: databaseUrl,
					}),
				},
			),
			"server",
		);
	};

	const startVite = () => {
		if (webPort === null || apiPort === null) {
			throw new Error("Cannot start Vite without web and API ports.");
		}
		return capture(
			spawn(
				process.execPath,
				[
					`--title=${processTitle(name, "vite")}`,
					"node_modules/vite/bin/vite.js",
					"--host",
					"127.0.0.1",
					"--port",
					String(webPort),
					"--strictPort",
				],
				{
					cwd: join(repoRoot, "web"),
					stdio: ["ignore", "pipe", "pipe"],
					env: childEnv({ PORT: String(apiPort) }),
				},
			),
			"vite",
		);
	};

	const untilAnswering = async () => {
		for (let attempt = 0; attempt < 240; attempt += 1) {
			if ((await apiAnswers()) && (await answers(appUrl))) return;
			await delay(250);
		}
		throw new Error(
			`${appUrl} never answered.\n${serverFeed
				.all()
				.slice(-15)
				.map(formatServer)
				.join("\n")}`,
		);
	};

	let server = target.kind === "managed" ? startServer() : null;
	const vite =
		target.kind === "managed" && target.web === "dev" ? startVite() : null;

	if (target.kind !== "cdp") {
		try {
			await untilAnswering();
		} catch (error) {
			await abandon(error);
			return;
		}
	}

	let browser: Browser;
	let context: BrowserContext;
	let page: Page;
	try {
		if (target.kind === "cdp") {
			browser = await chromium.connectOverCDP(target.cdpUrl);
			activeBrowser = browser;
			({ context, page } = await pickCdpPage(browser));
			appUrl = pageOrigin(page.url(), target.cdpUrl);
		} else {
			browser = await chromium.launch({ channel: "chrome", headless: !headed });
			activeBrowser = browser;
			context = await browser.newContext({
				locale: "zh-CN",
				viewport: wideViewport,
			});
			page = await context.newPage();
		}
	} catch (error) {
		await abandon(error);
		return;
	}
	page.setDefaultTimeout(8000);

	page.on("console", (message) => {
		const { url, lineNumber } = message.location();
		consoleFeed.push({
			at: now(),
			type: message.type(),
			text: message.text(),
			where: url === "" ? "" : `${url.replace(/^.*\//, "")}:${lineNumber + 1}`,
		});
	});
	page.on("pageerror", (error) => {
		consoleFeed.push({
			at: now(),
			type: "pageerror",
			text: error.stack ?? error.message,
			where: "",
		});
	});
	page.on("request", (request) => {
		const url = new URL(request.url());
		pending.set(request, {
			at: now(),
			method: request.method(),
			url: request.url(),
			path: `${url.pathname}${url.search}`,
			kind: request.resourceType(),
			state: "pending",
			status: null,
			ms: null,
			bytes: null,
			failure: null,
		});
	});
	page.on("response", (response) => {
		const entry = pending.get(response.request());
		if (entry === undefined) return;
		entry.status = response.status();
		const type = response.headers()["content-type"] ?? "";
		if (type.startsWith("text/event-stream")) {
			entry.state = "open";
			pending.delete(response.request());
			openStreams.set(response.request(), entry);
			networkFeed.push(entry);
		}
	});
	const finish = (request: object, change: (entry: NetworkEntry) => void) => {
		const stream = openStreams.get(request);
		if (stream !== undefined) {
			openStreams.delete(request);
			stream.state = "done";
			stream.ms = Date.now() - Date.parse(stream.at);
			return;
		}
		const entry = pending.get(request);
		if (entry === undefined) return;
		pending.delete(request);
		entry.ms = Date.now() - Date.parse(entry.at);
		change(entry);
		networkFeed.push(entry);
	};
	page.on("requestfinished", (request) => {
		void request
			.sizes()
			.then((sizes) => sizes.responseBodySize)
			.catch(() => null)
			.then((bytes) => {
				finish(request, (entry) => {
					entry.state = "done";
					entry.bytes = bytes;
				});
			});
	});
	page.on("requestfailed", (request) => {
		const reason = request.failure()?.errorText ?? "failed";
		finish(request, (entry) => {
			const aborted = reason === "net::ERR_ABORTED";
			entry.state = aborted ? "done" : "failed";
			entry.failure = aborted ? "aborted" : reason;
		});
	});

	const readSession = async () => {
		try {
			const response = await context.request.get(`${appUrl}${paths.session}`, {
				headers: versionHeaders("web"),
				timeout: 3000,
			});
			return Session.parse(await response.json());
		} catch {
			return null;
		}
	};

	const signInAdministrator = async () => {
		const session = await readSession();
		if (session?.state === "signed-in") return;
		const response =
			session?.state === "setup"
				? await context.request.post(`${appUrl}${paths.setup}`, {
						headers: versionHeaders("web"),
						data: { ...administrator, password: defaultPassword },
					})
				: await context.request.post(`${appUrl}${paths.login}`, {
						headers: versionHeaders("web"),
						data: { email: administrator.email, password: defaultPassword },
					});
		if (!response.ok()) {
			throw new Error(
				`Could not sign in as ${administrator.email}: ${response.status()} ${await response.text()}`,
			);
		}
	};

	let counters: CDPSession;
	try {
		counters = await context.newCDPSession(page);
		await counters.send("Performance.enable");
		if (target.kind === "managed") await signInAdministrator();
		if (target.kind !== "cdp") await page.goto(`${appUrl}/`);
	} catch (error) {
		await abandon(error);
		return;
	}

	const currentPids = () => ({
		daemon: process.pid,
		server: server?.pid ?? null,
		vite: vite?.pid ?? null,
		postgres: testPostgresInfo()?.pid ?? null,
	});

	const perf: {
		tracing: boolean;
		recording: boolean;
		profiler: CDPSession | null;
	} = { tracing: false, recording: false, profiler: null };

	const claimArtifact = (label: string, extension: string) =>
		join(
			artifactsDir,
			`${String(readdirSync(artifactsDir).length + 1).padStart(2, "0")}-${label}.${extension}`,
		);

	const quiet = (quietMs: number, timeoutMs: number) =>
		Promise.race([page.evaluate(waitForQuietDom, quietMs), delay(timeoutMs)])
			.catch(() => undefined)
			.then(() => undefined);

	const act = async (io: Io, work: () => Promise<unknown>) => {
		const seenConsole = consoleFeed.count();
		const seenNetwork = networkFeed.count();
		await work();
		await quiet(150, 1500);
		io.out(
			describeState(await page.evaluate(readPageState), await readSession()),
		);
		for (const entry of consoleFeed.since(seenConsole).filter(isProblem)) {
			io.out(`console ${formatConsole(entry)}`);
		}
		for (const entry of networkFeed.since(seenNetwork).filter(isFailure)) {
			io.out(`network ${formatNetwork(entry)}`);
		}
	};

	const follow = async (
		io: Io,
		subscribe: (print: (line: string) => void) => (() => void)[],
	) => {
		const seconds = numberFlag(io.flags, "for", 0);
		const stops = subscribe(io.out);
		await new Promise<void>((done) => {
			io.gone.addEventListener("abort", () => done(), { once: true });
			if (io.gone.aborted) done();
			if (seconds > 0) setTimeout(done, seconds * 1000).unref();
		});
		for (const stop of stops) stop();
	};

	const managedServer = () => {
		if (target.kind !== "managed" || server === null) {
			throw new Failure(
				`This session is attached to ${appUrl}. It manages no server, so read that server's own output.`,
			);
		}
		return server;
	};

	const onApp = (given: string) => {
		if (given.startsWith("/")) return `${appUrl}${given}`;
		if (
			URL.canParse(given) &&
			new URL(given).origin === new URL(appUrl).origin
		) {
			return given;
		}
		throw new Failure(
			`Pass a path such as /d/<dlv_id>, or a link on ${appUrl}, the app this session drives.`,
		);
	};

	const showSidebar = async () => {
		const opener = page
			.getByRole("button", { name: "打开交付列表" })
			.filter({ visible: true });
		if ((await opener.count()) > 0) await opener.first().click();
	};

	const openAccountMenu = async () => {
		await showSidebar();
		const account = page.getByRole("region", { name: "当前账号" });
		const menu = page.getByRole("dialog", { name: "账号菜单" });
		if ((await account.count()) > 0 && !(await menu.isVisible())) {
			await account.getByRole("button").click();
		}
		return account;
	};

	const handlers = {
		info: async ({ flags, out }) => {
			const state = await page.evaluate(readPageState);
			const session = await readSession();
			const requests = networkFeed.all();
			const facts = {
				session: name,
				target,
				appUrl,
				pids: currentPids(),
				account: session,
				browser: target.kind === "cdp" ? "cdp" : headed ? "headed" : "headless",
				page: state,
				console: {
					messages: consoleFeed.all().length,
					problems: consoleFeed.all().filter(isProblem).length,
				},
				network: {
					requests: requests.length,
					failures: requests.filter(isFailure).length,
					openStreams: requests.filter((entry) => entry.state === "open")
						.length,
					pending: pending.size,
				},
				perf: {
					tracing: perf.tracing,
					profiling: perf.profiler !== null,
					recording: perf.recording,
				},
				artifacts: rel(artifactsDir),
			};
			if (flags.json === true) {
				out(JSON.stringify(facts, null, 2));
				return;
			}
			out(`session    ${name}, ${describeTargetInfo(target)}`);
			out(`app        ${appUrl}`);
			out(
				`account    ${describeAccount(session)}${
					session?.state === "signed-in"
						? `, ${session.user.displayName}${session.user.isAdmin ? ", administrator" : ""}`
						: ""
				}`,
			);
			out(
				`browser    ${target.kind === "cdp" ? "CDP" : `${facts.browser} Chrome`}, ${state.viewport}, ${state.dark ? "dark" : "light"}`,
			);
			out(`page       ${describeState(state, session)}`);
			out(
				`console    ${facts.console.messages} messages, ${facts.console.problems} errors`,
			);
			out(
				`network    ${facts.network.requests} requests, ${facts.network.failures} failures, ${facts.network.openStreams} open streams, ${facts.network.pending} pending`,
			);
			out(
				`perf       tracing ${perf.tracing ? "on" : "off"}, profiling ${perf.profiler === null ? "off" : "on"}, recording ${perf.recording ? "on" : "off"}`,
			);
			out(`artifacts  ${facts.artifacts}`);
		},

		snapshot: async ({ args, out }) => {
			out(
				await page
					.locator(args[0] ?? "body")
					.first()
					.ariaSnapshot(),
			);
		},

		screenshot: async ({ args, flags, out }) => {
			const label = (textFlag(flags, "name") ?? "")
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "");
			const path = claimArtifact(label || "screenshot", "png");
			const [selector] = args;
			await (selector === undefined
				? page.screenshot({ path, fullPage: flags.full === true })
				: page.locator(selector).first().screenshot({ path }));
			out(rel(path));
		},

		components: async ({ args, flags, out }) => {
			const result = await page.evaluate(readReactTree, {
				selector: args[0] ?? "#root",
				depth: numberFlag(flags, "depth", 8),
				dom: flags.dom === true,
			});
			if (!result.ok) throw new Failure(result.reason);
			if (result.owners.length > 0) {
				out(`inside ${result.owners.join(" < ")}`);
			}
			for (const line of describeTree(result.tree, 0)) out(line);
			if (result.truncated) {
				out("… cut off. Pass a selector, or raise --depth.");
			}
			if (target.kind !== "managed" || target.web === "prod") {
				out("note: a built client has minified component names.");
			}
		},

		home: (io) => act(io, () => page.goto(`${appUrl}/`)),

		open: (io) => {
			const url = onApp(io.args[0] ?? "");
			return act(io, () => page.goto(url));
		},

		"new-delivery": async (io) => {
			const title = textFlag(io.flags, "title");
			if (title === undefined) throw new Failure("--title is required.");
			const dialog = page.getByRole("dialog", { name: "新建交付" });
			let created = true;
			await act(io, async () => {
				await showSidebar();
				await page
					.getByRole("complementary")
					.getByRole("button", { name: "新建交付" })
					.click();
				await dialog.getByLabel("标题").fill(title);
				const brief = textFlag(io.flags, "brief");
				if (brief !== undefined)
					await dialog.getByLabel("交付说明").fill(brief);
				const workspace = textFlag(io.flags, "workspace");
				if (workspace !== undefined) {
					await dialog.getByLabel("工作目录").fill(workspace);
				}
				await dialog.getByRole("button", { name: "创建交付" }).click();
				await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {
					created = false;
				});
			});
			if (!created) throw new Failure("The delivery was not created.");
		},

		"select-delivery": (io) => {
			const wanted = io.args.join(" ");
			return act(io, async () => {
				if (DeliveryId.safeParse(wanted).success) {
					await page.goto(`${appUrl}/d/${wanted}`);
				} else {
					await showSidebar();
					const links = page
						.getByRole("navigation", { name: "交付" })
						.locator("a.delivery-link");
					const listed = await links.evaluateAll((nodes) =>
						nodes.map((node) => ({
							title:
								node.querySelector(".delivery-link-title")?.textContent ?? "",
							href: node.getAttribute("href") ?? "",
						})),
					);
					const indexes = (matches: (title: string) => boolean) =>
						listed.flatMap(({ title }, index) =>
							matches(title) ? [index] : [],
						);
					const exact = indexes((title) => title === wanted);
					const [match, ...others] =
						exact.length > 0
							? exact
							: indexes((title) => title.includes(wanted));
					if (match === undefined) {
						throw new Failure(`No delivery is titled ${wanted}.`);
					}
					if (others.length > 0) {
						throw new Failure(
							`Several deliveries match ${wanted}. Pass one id:\n${[
								match,
								...others,
							]
								.map(
									(index) =>
										`  ${listed[index]?.href.replace("/d/", "")}  ${listed[index]?.title}`,
								)
								.join("\n")}`,
						);
					}
					await links.nth(match).click();
				}
				await page.getByRole("log", { name: "交付动态" }).waitFor();
			});
		},

		"add-agent": async (io) => {
			const dialog = page.getByRole("dialog", { name: "添加 Agent" });
			const accepts = io.flags["accept-room-commands"] === true;
			let added = true;
			const placing = { refusal: "" };
			await act(io, async () => {
				await page
					.locator(".room-header")
					.getByRole("button", { name: "添加 Agent" })
					.click();
				const agentName = textFlag(io.flags, "name");
				if (agentName !== undefined) {
					await dialog.getByLabel("名称").fill(agentName);
				}
				const handle = textFlag(io.flags, "handle");
				if (handle !== undefined) {
					await dialog.getByLabel("提及名").fill(handle);
				}
				const model = textFlag(io.flags, "model");
				if (model !== undefined) {
					await dialog
						.getByLabel("模型")
						.selectOption(models.get(model) ?? model);
				}
				const places = dialog.getByRole("group", { name: "运行位置" });
				await places
					.getByText("正在载入你的机器…")
					.waitFor({ state: "hidden" });
				const on = textFlag(io.flags, "on");
				if (on !== undefined) {
					const place = places.getByRole("radio", {
						name: on === "server" ? "服务器" : on,
						exact: true,
					});
					await place.waitFor({ timeout: 3000 }).catch(() => undefined);
					if ((await place.count()) === 0) {
						const offered = await places
							.getByRole("radio")
							.evaluateAll((radios) =>
								radios.map(
									(radio) =>
										document.getElementById(
											radio.getAttribute("aria-labelledby") ?? "",
										)?.textContent ?? "",
								),
							);
						placing.refusal = `There is no place named ${on}. The dialog offers: ${offered.join(", ") || "none"}.`;
						await page.keyboard.press("Escape");
						return;
					}
					await place.check();
				}
				const consent = dialog.locator(".consent-check");
				const machine = /「(.+)」/.exec(
					(await consent.count()) > 0
						? ((await consent.textContent()) ?? "")
						: "",
				)?.[1];
				if ((machine !== undefined) !== accepts) {
					placing.refusal =
						machine === undefined
							? "--accept-room-commands is for an agent on a machine, and this agent would run on the server."
							: `Placing the agent on 「${machine}」 lets everyone in this delivery, including people who join later, @ it to run commands on that computer with your Claude credits; pass --accept-room-commands to accept that.`;
					await page.keyboard.press("Escape");
					return;
				}
				if (machine !== undefined) await consent.getByRole("checkbox").check();
				await dialog.getByRole("button", { name: "添加 Agent" }).click();
				await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {
					added = false;
				});
			});
			if (placing.refusal !== "") throw new Failure(placing.refusal);
			if (!added) throw new Failure("The agent was not added.");
		},

		"sign-in": async (io) => {
			const card = page.getByRole("region", { name: "登录" });
			if (!(await card.isVisible())) {
				const session = await readSession();
				throw new Failure(
					session?.state === "signed-in"
						? `This page is ${describeAccount(session)}. Run sign-out first.`
						: "The page does not show the sign-in screen. Run open / first, or join for an invite link.",
				);
			}
			const outcome = { kind: "done" };
			await act(io, async () => {
				await card.getByLabel("邮箱").fill(io.args[0] ?? "");
				await card
					.getByLabel("密码")
					.fill(textFlag(io.flags, "password") ?? defaultPassword);
				await card.getByRole("button", { name: "登录", exact: true }).click();
				outcome.kind = await firstOf(
					card.waitFor({ state: "hidden", timeout: passwordCheckMs }),
					card.getByRole("alert").waitFor({ timeout: passwordCheckMs }),
				);
			});
			if (outcome.kind !== "done") {
				throw new Failure("The sign-in did not go through.");
			}
		},

		"sign-out": async (io) => {
			const visibleSignOut = () =>
				page
					.getByRole("button", { name: "退出登录" })
					.filter({ visible: true });
			if ((await visibleSignOut().count()) === 0) await openAccountMenu();
			const button = visibleSignOut();
			if ((await button.count()) === 0) {
				throw new Failure("The page shows no 退出登录 button.");
			}
			let left = true;
			await act(io, async () => {
				await button.first().click();
				await button
					.first()
					.waitFor({ state: "detached", timeout: 5000 })
					.catch(() => {
						left = false;
					});
			});
			if (!left) throw new Failure("The sign-out did not go through.");
		},

		invite: async (io) => {
			const opener = page
				.locator(".room-header")
				.getByRole("button", { name: "邀请成员" });
			if ((await opener.count()) === 0) {
				throw new Failure(
					"The page shows no 邀请成员 button. Open a room where you may invite: its owner invites, but once it has an agent on the server only an administrator does.",
				);
			}
			const dialog = page.getByRole("dialog", { name: "邀请成员" });
			const made = { link: "" };
			await act(io, async () => {
				await opener.click();
				await dialog.getByLabel("邮箱").fill(io.args[0] ?? "");
				await dialog.getByRole("button", { name: "生成邀请链接" }).click();
				made.link = await dialog
					.getByRole("textbox", { name: "邀请链接" })
					.inputValue({ timeout: 5000 })
					.catch(() => "");
				if (made.link !== "") {
					await dialog.getByRole("button", { name: "完成" }).click();
				}
			});
			if (made.link === "") throw new Failure("No invite link was made.");
			io.out(`link ${made.link}`);
		},

		join: async (io) => {
			const link = onApp(io.args[0] ?? "");
			if (!/^\/invite\/[^/]+\/?$/.test(new URL(link).pathname)) {
				throw new Failure("Pass an invite link, /invite/<token>.");
			}
			const given = textFlag(io.flags, "password");
			if (given === undefined && target.kind !== "managed") {
				throw new Failure(
					`This session is attached to ${appUrl}, which may be a real server, so join will not sign anyone up or in there with the built-in password ${defaultPassword}. Pass --password.`,
				);
			}
			const password = given ?? defaultPassword;
			const outcome = { problem: "" };
			await act(io, async () => {
				await page.goto(link);
				await page.locator("h1").first().waitFor();
				const signUp = page.getByRole("button", { name: "创建账号并加入" });
				const signIn = page.getByRole("button", { name: "登录并加入" });
				const join = page.getByRole("button", { name: "加入交付" });
				if ((await signUp.count()) > 0) {
					const email = await page.getByLabel("邮箱").inputValue();
					await page
						.getByLabel("名字", { exact: true })
						.fill(textFlag(io.flags, "name") ?? email.split("@")[0] ?? email);
					await page.getByLabel("密码", { exact: true }).fill(password);
					await signUp.click();
				} else if ((await signIn.count()) > 0) {
					await page.getByLabel("密码", { exact: true }).fill(password);
					await signIn.click();
				} else if ((await join.count()) > 0) {
					await join.click();
				} else {
					outcome.problem = "The invite page offers no way to join.";
					return;
				}
				const joined = await firstOf(
					page
						.getByRole("log", { name: "交付动态" })
						.waitFor({ timeout: passwordCheckMs }),
					page.getByRole("alert").waitFor({ timeout: passwordCheckMs }),
				);
				if (joined !== "done") outcome.problem = "The join did not go through.";
			});
			if (outcome.problem !== "") throw new Failure(outcome.problem);
		},

		"change-password": async (io) => {
			const account = await openAccountMenu();
			const opener = account.getByRole("button", { name: "修改密码" });
			if ((await opener.count()) === 0) {
				throw new Failure("The page shows no 修改密码 button. Sign in first.");
			}
			const dialog = page.getByRole("dialog", { name: "修改密码" });
			const outcome = { kind: "done" };
			await act(io, async () => {
				await opener.click();
				await dialog
					.getByLabel("当前密码")
					.fill(textFlag(io.flags, "password") ?? defaultPassword);
				await dialog.getByLabel("新密码").fill(io.args[0] ?? "");
				await dialog.getByRole("button", { name: "修改密码" }).click();
				outcome.kind = await firstOf(
					dialog
						.getByText("密码已经改好了")
						.waitFor({ timeout: passwordCheckMs }),
					dialog.getByRole("alert").waitFor({ timeout: passwordCheckMs }),
				);
				if (outcome.kind === "done") {
					await dialog.getByRole("button", { name: "完成" }).click();
				}
			});
			if (outcome.kind !== "done") {
				throw new Failure("The password was not changed.");
			}
		},

		"reset-password": async (io) => {
			const account = await openAccountMenu();
			const opener = account.getByRole("button", { name: "用户", exact: true });
			if ((await opener.count()) === 0) {
				throw new Failure(
					"The page shows no 用户 button. Only an administrator resets a password.",
				);
			}
			const email = io.args[0] ?? "";
			const dialog = page.getByRole("dialog", { name: "用户" });
			const made = { password: "", problem: "" };
			await act(io, async () => {
				await opener.click();
				const list = dialog.getByRole("list", { name: "用户" });
				await list.waitFor();
				const row = list
					.getByRole("listitem")
					.filter({ has: page.getByText(email, { exact: true }) });
				const reset = row.getByRole("button", { name: /^重置 .+ 的密码$/ });
				if ((await reset.count()) !== 1) {
					made.problem = `No other account has the email ${email}. Reset your own password with change-password.`;
					await page.keyboard.press("Escape");
					return;
				}
				await reset.click();
				await row.getByRole("button", { name: "确认重置" }).click();
				made.password = await row
					.getByRole("textbox")
					.inputValue({ timeout: 5000 })
					.catch(() => "");
				if (made.password !== "") {
					await row.getByRole("button", { name: "我已记下" }).click();
					await dialog.getByRole("button", { name: "关闭用户列表" }).click();
				}
			});
			if (made.problem !== "") throw new Failure(made.problem);
			if (made.password === "") {
				throw new Failure("No temporary password was made.");
			}
			io.out(`temporary password ${made.password}`);
		},

		"revoke-machines": async (io) => {
			const account = await openAccountMenu();
			const opener = account.getByRole("button", { name: "用户", exact: true });
			if ((await opener.count()) === 0) {
				throw new Failure(
					"The page shows no 用户 button. Only an administrator revokes someone's machines.",
				);
			}
			const email = io.args[0] ?? "";
			const dialog = page.getByRole("dialog", { name: "用户" });
			const made = { said: "", problem: "" };
			await act(io, async () => {
				await opener.click();
				const list = dialog.getByRole("list", { name: "用户" });
				await list.waitFor();
				const row = list
					.getByRole("listitem")
					.filter({ has: page.getByText(email, { exact: true }) });
				const revoke = row.getByRole("button", { name: /^撤销 .+ 的机器$/ });
				if ((await revoke.count()) !== 1) {
					made.problem = `No other account has the email ${email}. Revoke your own machines with 我的机器.`;
					await page.keyboard.press("Escape");
					return;
				}
				await revoke.click();
				await row.getByRole("button", { name: "确认撤销" }).click();
				made.said =
					(await row
						.getByRole("status")
						.textContent({ timeout: 5000 })
						.catch(() => null)) ?? "";
				if (made.said !== "") {
					await row.getByRole("button", { name: "知道了" }).click();
					await dialog.getByRole("button", { name: "关闭用户列表" }).click();
				}
			});
			if (made.problem !== "") throw new Failure(made.problem);
			const count = made.said.includes("没有机器")
				? 0
				: Number(/的 (\d+) 台机器/.exec(made.said)?.[1] ?? Number.NaN);
			if (!Number.isInteger(count)) {
				throw new Failure("The machines were not revoked.");
			}
			io.out(`revoked ${count} machine(s)`);
		},

		scroll: async ({ args, flags, out }) => {
			const result = await page.evaluate(scrollPage, {
				where: args[0] ?? "bottom",
				by: numberFlag(flags, "by", 400),
			});
			if (!result.ok) throw new Failure(result.reason);
			out(`${result.top}px from the top, ${result.bottom}px from the bottom`);
		},

		send: async (io) => {
			const body = io.args.join(" ");
			const runs = page.locator(".run");
			const replies = page.locator('[role="log"] article[data-author="agent"]');
			const ownMessages = '[role="log"] article[data-author="human"]';
			const [runsBefore, repliesBefore, ownBefore] = await Promise.all([
				runs.count(),
				replies.count(),
				page.locator(ownMessages).count(),
			]);
			const composer = page.getByRole("textbox", { name: "消息" });
			const waitSeconds = numberFlag(io.flags, "timeout", 120);
			let sent = true;
			let finished = true;
			await act(io, async () => {
				await composer.fill(body);
				if (await page.getByRole("listbox", { name: "提及成员" }).isVisible()) {
					await composer.press("Escape");
				}
				await composer.press("Enter");
				await page
					.waitForFunction(
						({ selector, before }) => {
							const box = document.querySelector('textarea[aria-label="消息"]');
							return (
								box instanceof HTMLTextAreaElement &&
								box.value === "" &&
								document.querySelectorAll(selector).length > before
							);
						},
						{ selector: ownMessages, before: ownBefore },
						{ timeout: 5000 },
					)
					.catch(() => {
						sent = false;
					});
				if (!sent || io.flags.wait !== true) return;
				await page
					.waitForFunction(
						(first) =>
							[...document.querySelectorAll(".run")]
								.slice(first)
								.every(
									(run) =>
										run.getAttribute("data-state") !== "queued" &&
										run.getAttribute("data-state") !== "running",
								),
						runsBefore,
						{ timeout: waitSeconds * 1000 },
					)
					.catch(() => {
						finished = false;
					});
			});
			if (!sent) throw new Failure("The message was not sent.");
			const runCount = await runs.count();
			for (let index = runsBefore; index < runCount; index += 1) {
				const run = runs.nth(index);
				const summary =
					(await run.locator(".run-toggle").getAttribute("aria-label")) ??
					(await run.getAttribute("aria-label"));
				io.out(`run ${await run.getAttribute("data-state")}: ${summary}`);
			}
			const replyCount = await replies.count();
			for (let index = repliesBefore; index < replyCount; index += 1) {
				io.out(
					`reply: ${((await replies.nth(index).locator(".prose").textContent()) ?? "").trim()}`,
				);
			}
			if (!finished) {
				throw new Failure(
					`The runs this message started were still going after ${waitSeconds} s.`,
				);
			}
		},

		click: (io) =>
			act(io, () =>
				page
					.locator(io.args[0] ?? "")
					.first()
					.click(),
			),

		"click-xy": (io) => {
			const [x, y] = io.args.map(Number);
			if (x === undefined || y === undefined || Number.isNaN(x + y)) {
				throw new Failure("click-xy takes two numbers.");
			}
			return act(io, () => page.mouse.click(x, y));
		},

		"aria-click": (io) => {
			const [role = "", ...words] = io.args;
			if (!isAriaRole(role)) {
				throw new Failure(
					`${role} is not a role. Try: ${ariaRoles.join(", ")}`,
				);
			}
			const found = page.getByRole(role, {
				name: words.join(" "),
				exact: io.flags.exact === true,
			});
			const nth = textFlag(io.flags, "nth");
			return act(io, () =>
				(nth === undefined
					? found
					: found.nth(numberFlag(io.flags, "nth", 0))
				).click(),
			);
		},

		type: (io) => {
			const typed = io.args.join(" ");
			const into = textFlag(io.flags, "into");
			return act(io, () =>
				into === undefined
					? page.keyboard.type(typed)
					: page.locator(into).first().pressSequentially(typed),
			);
		},

		press: (io) => act(io, () => page.keyboard.press(io.args[0] ?? "")),

		eval: async ({ args, out }) => {
			const value: unknown = await page.evaluate(args.join(" "));
			out(
				typeof value === "string"
					? value
					: (JSON.stringify(value, null, 2) ?? "undefined"),
			);
		},

		emulate: (io) => {
			const changes: Record<string, () => Promise<void>> = {
				dark: () => page.emulateMedia({ colorScheme: "dark" }),
				light: () => page.emulateMedia({ colorScheme: "light" }),
				narrow: () => page.setViewportSize(narrowViewport),
				wide: () => page.setViewportSize(wideViewport),
				offline: () => context.setOffline(true),
				online: () => context.setOffline(false),
			};
			const change = changes[io.args[0] ?? ""];
			if (change === undefined) {
				throw new Failure(
					`emulate takes one of: ${Object.keys(changes).join(", ")}`,
				);
			}
			return act(io, change);
		},

		trace: async ({ args, out }) => {
			if (args[0] === "start" && !perf.tracing) {
				await browser.startTracing(page, { screenshots: true });
				perf.tracing = true;
				out("tracing. Act, then run `trace stop`.");
				return;
			}
			if (args[0] === "stop" && perf.tracing) {
				const path = claimArtifact("trace", "json");
				writeFileSync(path, await browser.stopTracing());
				perf.tracing = false;
				out(`${rel(path)}  ${Math.round(statSync(path).size / 1024)} kB`);
				out("Load it in the DevTools Performance panel or ui.perfetto.dev.");
				return;
			}
			throw new Failure(
				perf.tracing
					? "A trace is running. Run `trace stop`."
					: "No trace is running. Run `trace start`.",
			);
		},

		profile: async ({ args, flags, out }) => {
			if (args[0] === "start" && perf.profiler === null) {
				const session = await context.newCDPSession(page);
				await session.send("Profiler.enable");
				await session.send("Profiler.start");
				perf.profiler = session;
				out("profiling. Act, then run `profile stop`.");
				return;
			}
			if (args[0] === "stop" && perf.profiler !== null) {
				const { profile } = await perf.profiler.send("Profiler.stop");
				await perf.profiler.detach();
				perf.profiler = null;
				const path = claimArtifact("profile", "cpuprofile");
				writeFileSync(path, JSON.stringify(profile));
				const summary = summarizeProfile(
					CpuProfile.parse(profile),
					numberFlag(flags, "top", 15),
				);
				for (const line of formatProfile(summary)) out(line);
				out(rel(path));
				return;
			}
			throw new Failure(
				perf.profiler === null
					? "No profile is running. Run `profile start`."
					: "A profile is running. Run `profile stop`.",
			);
		},

		record: async ({ args, out }) => {
			if (args[0] === "start" && !perf.recording) {
				await context.tracing.start({ screenshots: true, snapshots: true });
				perf.recording = true;
				out("recording. Act, then run `record stop`.");
				return;
			}
			if (args[0] === "stop" && perf.recording) {
				const path = claimArtifact("recording", "zip");
				await context.tracing.stop({ path });
				perf.recording = false;
				out(rel(path));
				out(`Open it with: pnpm exec playwright show-trace ${rel(path)}`);
				return;
			}
			throw new Failure(
				perf.recording
					? "A recording is running. Run `record stop`."
					: "No recording is running. Run `record start`.",
			);
		},

		"perf-metrics": async ({ flags, out }) => {
			const { metrics } = await counters.send("Performance.getMetrics");
			const browserMetrics = new Map(
				metrics.map((metric) => [metric.name, metric.value]),
			);
			const vitals = await page.evaluate(readVitals);
			const ms = (value: number | null | undefined) =>
				value === null || value === undefined
					? "n/a"
					: `${value.toFixed(0)} ms`;
			const seconds = (key: string) =>
				ms((browserMetrics.get(key) ?? 0) * 1000);
			const rows: [string, string][] = [
				["response start", ms(vitals.responseStartMs)],
				["DOM content loaded", ms(vitals.domContentLoadedMs)],
				["load", ms(vitals.loadMs)],
				["first contentful paint", ms(vitals.firstContentfulPaintMs)],
				["largest contentful paint", ms(vitals.largestContentfulPaintMs)],
				["layout shift score", vitals.layoutShift.toFixed(3)],
				[
					"long tasks",
					`${vitals.longTasks}, ${ms(vitals.longTaskMs)} in total`,
				],
				["DOM elements", String(vitals.domNodes)],
				["timeline items", String(vitals.timelineItems)],
				[
					"JS heap used",
					`${((browserMetrics.get("JSHeapUsedSize") ?? 0) / 1_048_576).toFixed(1)} MB`,
				],
				[
					"event listeners",
					String(browserMetrics.get("JSEventListeners") ?? 0),
				],
				[
					"layouts",
					`${browserMetrics.get("LayoutCount") ?? 0}, ${seconds("LayoutDuration")}`,
				],
				[
					"style recalculations",
					`${browserMetrics.get("RecalcStyleCount") ?? 0}, ${seconds("RecalcStyleDuration")}`,
				],
				["script time", seconds("ScriptDuration")],
				["main thread task time", seconds("TaskDuration")],
			];
			if (flags.json === true) {
				const pupaPerf: unknown = await page
					.evaluate(() => {
						const hook: unknown = Reflect.get(window, "__pupaPerf");
						if (typeof hook !== "object" || hook === null) return null;
						const snapshot: unknown = Reflect.get(hook, "snapshot");
						return typeof snapshot === "function"
							? (snapshot.call(hook) as unknown)
							: null;
					})
					.catch(() => null);
				out(
					JSON.stringify(
						{
							vitals,
							browser: Object.fromEntries(browserMetrics),
							...(pupaPerf === null || pupaPerf === undefined
								? {}
								: { pupaPerf }),
						},
						null,
						2,
					),
				);
				return;
			}
			for (const [label, value] of rows) out(`${label.padEnd(26)} ${value}`);
			out(
				"Counts and times of layout, style, script, and tasks are totals for the current document. A full page load starts them again.",
			);
		},

		"wait-settle": async ({ flags, out }) => {
			const timeoutMs = numberFlag(flags, "timeout", 10_000);
			if (timeoutMs < 500) {
				throw new Failure(
					"--timeout must be at least 500. Settled means 300 ms with no DOM change.",
				);
			}
			const started = Date.now();
			for (;;) {
				const left = timeoutMs - (Date.now() - started);
				const domQuiet = await Promise.race([
					page.evaluate(waitForQuietDom, 300).then(() => true),
					delay(Math.max(left, 0)).then(() => false),
				]);
				const running =
					flags.runs === true ? await page.locator(busyRuns).count() : 0;
				if (domQuiet && pending.size === 0 && running === 0) {
					out(`settled after ${Date.now() - started} ms`);
					return;
				}
				if (Date.now() - started >= timeoutMs) {
					throw new Failure(
						`still busy after ${timeoutMs} ms: ${[
							domQuiet ? null : "the DOM was never still for 300 ms",
							pending.size === 0 ? null : `${pending.size} requests pending`,
							running === 0 ? null : `${running} runs going`,
						]
							.filter((part) => part !== null)
							.join(", ")}`,
					);
				}
				await delay(100);
			}
		},

		console: async (io) => {
			if (io.flags.clear === true) consoleFeed.clear();
			const wanted = (entry: ConsoleEntry) =>
				io.flags.errors !== true || isProblem(entry);
			for (const entry of consoleFeed.all().filter(wanted)) {
				io.out(formatConsole(entry));
			}
			if (io.flags.follow !== true) return;
			await follow(io, (print) => [
				consoleFeed.follow((entry) => {
					if (wanted(entry)) print(formatConsole(entry));
				}),
			]);
		},

		"network-log": async (io) => {
			if (io.flags.clear === true) networkFeed.clear();
			const filter = textFlag(io.flags, "filter");
			const wanted = (entry: NetworkEntry) =>
				(io.flags.failed !== true || isFailure(entry)) &&
				(filter === undefined || entry.url.includes(filter));
			for (const entry of networkFeed.all().filter(wanted)) {
				io.out(formatNetwork(entry));
			}
			for (const entry of [...pending.values()].filter(wanted)) {
				io.out(formatNetwork(entry));
			}
			if (io.flags.follow !== true) return;
			await follow(io, (print) => [
				networkFeed.follow((entry) => {
					if (wanted(entry)) print(formatNetwork(entry));
				}),
			]);
		},

		"network-summary": async ({ out }) => {
			for (const line of summarizeNetwork(networkFeed.all())) out(line);
		},

		"server-log": async (io) => {
			managedServer();
			for (const entry of serverFeed.all().slice(-200)) {
				io.out(formatServer(entry));
			}
			if (io.flags.follow !== true) return;
			await follow(io, (print) => [
				serverFeed.follow((entry) => print(formatServer(entry))),
			]);
		},

		watch: async (io) => {
			if (io.flags.restart === true) {
				await end(managedServer());
				await endSessionProcesses(name, ["server"]);
				if (!(await untilApiAnswers(false, 50))) {
					throw new Failure(
						"The old server still answers. Run `pupa-ctl cleanup`.",
					);
				}
				server = startServer();
				if (!(await untilApiAnswers(true, 300))) {
					throw new Failure(
						`The server did not come back.\n${serverFeed
							.all()
							.slice(-10)
							.map(formatServer)
							.join("\n")}`,
					);
				}
				io.out("server restarted");
			}
			await follow(io, (print) => [
				serverFeed.follow((entry) => print(formatServer(entry))),
				consoleFeed.follow((entry) => print(`console ${formatConsole(entry)}`)),
				networkFeed.follow((entry) => {
					if (isFailure(entry)) print(`network ${formatNetwork(entry)}`);
				}),
			]);
		},
	} satisfies Record<DaemonCommand, Handler>;

	const isHandled = (command: string): command is DaemonCommand =>
		Object.hasOwn(handlers, command);
	const readsOnly = new Set<string>([
		"console",
		"network-log",
		"network-summary",
		"server-log",
		"watch",
	]);

	let tail: Promise<unknown> = Promise.resolve();
	const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
		const turn = tail.then(work, work);
		tail = turn.catch(() => undefined);
		return turn;
	};

	const status = async (): Promise<Status> => ({
		name,
		target,
		appUrl,
		apiUrl,
		headed,
		codeHash: codeHash(),
		pids: currentPids(),
		browserConnected: browser.isConnected(),
		pageUrl: page.url(),
		pageResponsive: await Promise.race([
			page.evaluate("1").then(
				() => true,
				() => false,
			),
			delay(2000).then(() => false),
		]),
	});

	const loadedCode = codeHash();
	const token = randomBytes(24).toString("hex");

	let ending = false;
	const shutdown = async () => {
		if (ending) return;
		ending = true;
		rmSync(sessionFile(name), { force: true });
		rpc.close();
		if (target.kind === "attached") {
			await context.request
				.post(`${appUrl}${paths.logout}`, { data: {}, timeout: 3000 })
				.catch(() => undefined);
		}
		await browser.close().catch(() => undefined);
		await stopChildren();
		await stopTestPostgres().catch(() => undefined);
		rmSync(lockFile(name), { force: true });
		process.exit(0);
	};

	const reply = (response: ServerResponse, frame: Frame) =>
		response.write(`${JSON.stringify(frame)}\n`);

	const rpc = createServer((request, response) => {
		if (request.headers[tokenHeader] !== token) {
			response.writeHead(403).end();
			return;
		}
		if (request.url === "/status") {
			void status().then((facts) => response.end(JSON.stringify(facts)));
			return;
		}
		if (request.url === "/shutdown") {
			response.end();
			void shutdown();
			return;
		}
		let body = "";
		request.setEncoding("utf8").on("data", (chunk: string) => {
			body += chunk;
		});
		request.on("end", () => {
			const gone = new AbortController();
			response.on("close", () => gone.abort());
			response.writeHead(200, { "content-type": "application/x-ndjson" });
			const call = Call.safeParse(JSON.parse(body));
			if (!call.success || !isHandled(call.data.command)) {
				reply(response, { out: "The session does not know this command." });
				response.end(`${JSON.stringify({ exit: 1 } satisfies Frame)}\n`);
				return;
			}
			const { command, args, flags } = call.data;
			const handler: Handler = handlers[command];
			const work = () =>
				handler({
					args,
					flags,
					out: (line) => reply(response, { out: line }),
					gone: gone.signal,
				});
			(readsOnly.has(command) ? work() : inTurn(work))
				.then(
					() => 0,
					(error: unknown) => {
						process.stderr.write(
							`${now()} ${command} failed: ${describeError(error)}\n`,
						);
						reply(response, { out: describeError(error) });
						return 1;
					},
				)
				.then((exit) => {
					response.end(`${JSON.stringify({ exit } satisfies Frame)}\n`);
				});
		});
	});

	rpc.listen(0, "127.0.0.1", () => {
		const address = rpc.address();
		if (typeof address !== "object" || address === null) return;
		const postgres = testPostgresInfo();
		const record: SessionRecord = {
			name,
			pid: process.pid,
			port: address.port,
			token,
			codeHash: loadedCode,
			startedAt: now(),
			...(postgres !== undefined && postgres.pid !== null
				? { postgresPid: postgres.pid }
				: {}),
			...(postgres !== undefined ? { postgresDir: postgres.databaseDir } : {}),
		};
		writeFileSync(
			`${sessionFile(name)}.tmp`,
			JSON.stringify(record, null, "\t"),
			{
				mode: 0o600,
			},
		);
		renameSync(`${sessionFile(name)}.tmp`, sessionFile(name));
	});

	const endSession = (why: string) => {
		process.stderr.write(`${now()} ${why} The session ended.\n`);
		void shutdown();
	};
	browser.on("disconnected", () => endSession("The browser went away."));
	page.on("close", () => endSession("The page was closed."));
	page.on("crash", () => endSession("The page crashed."));
	process.once("SIGTERM", () => void shutdown());
	process.once("SIGINT", () => void shutdown());
};
