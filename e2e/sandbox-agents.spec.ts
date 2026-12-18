import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	APIRequestContext,
	Browser,
	Locator,
	Page,
} from "@playwright/test";
import type { DeliveryId } from "../packages/contract/src/ids.ts";
import { readyReport } from "../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../packages/contract/src/version.ts";
import {
	CreatedInvite,
	Delivery,
	paths,
} from "../packages/contract/src/web-api.ts";
import { runMachine } from "../src/machine/run-machine.ts";
import { createLogger } from "../src/runtime/log.ts";
import { createScriptedRunner } from "../src/runtime/runners/scripted.ts";
import { createFakeSandboxDriver } from "../src/server/modules/sandboxes/index.ts";
import { type RunningServer, startServer } from "../src/server/start.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../src/server/test-postgres.ts";
import { e2e } from "./contract.ts";
import { expect, test, uniqueEmail } from "./people.ts";
import {
	composer,
	expectUnmentionable,
	runCard,
	send,
	timeline,
} from "./room.ts";
import { scriptedRunners } from "./runners.ts";

const port = 8793;
const url = `http://127.0.0.1:${port}`;
const noKeeperPort = 8794;
const headers = { [contractHeader]: contractVersion.web };
const quiet = createLogger(() => {});
const web = { root: fileURLToPath(new URL("../dist/web", import.meta.url)) };
const sandboxReply = "云端沙箱里的 Claude 看过了，没有要改的。";
const wakeFailed = "云端沙箱没能启动，这次没有运行。再 @ 一次可重试。";
const sandboxUnavailable = "服务器暂时无法启动云端沙箱，请联系服务器管理员。";

type Storage = Awaited<ReturnType<APIRequestContext["storageState"]>>;

const dirs: string[] = [];
function tempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

const programs = new Set<Promise<unknown>>();
const workspacesRoot = tempDir("pupa-e2e-sandbox-");
const sandboxes = createFakeSandboxDriver({
	startMachine: async ({ token, signal }) => {
		const running = runMachine({
			serverUrl: url,
			token,
			workspacesRoot,
			runners: {
				"claude-code": createScriptedRunner({ reply: sandboxReply }),
			},
			log: quiet,
			signal,
			retryDelaysMs: [50, 200],
			probe: async () => readyReport(),
			idleExitMs: 1_500,
			childrenDir: workspacesRoot,
		});
		programs.add(running);
		try {
			await running;
		} finally {
			programs.delete(running);
		}
	},
});

let databaseUrl = "";
let server: RunningServer | undefined;
let ownerState: Storage;
let memberState: Storage;
let deliveryId: DeliveryId | undefined;

function room(): DeliveryId {
	if (deliveryId === undefined) throw new Error("the room was not made");
	return deliveryId;
}

type Locale = "zh-CN" | "en-US";

async function pageAs(
	browser: Browser,
	storageState: Storage,
	{
		base = url,
		phone = false,
		locale = "zh-CN",
	}: { base?: string; phone?: boolean; locale?: Locale } = {},
) {
	const context = await browser.newContext({
		baseURL: base,
		storageState,
		extraHTTPHeaders: headers,
		locale,
		reducedMotion: "reduce",
		viewport: phone
			? { width: 320, height: 640 }
			: { width: 1280, height: 820 },
	});
	const page = await context.newPage();
	await page.goto(`/d/${room()}`);
	await expect(
		locale === "zh-CN"
			? composer(page)
			: page.getByRole("textbox", { name: "Message", exact: true }),
	).toBeVisible();
	return page;
}

async function openAddAgent(page: Page) {
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	return page.getByRole("dialog", { name: "添加 Agent" });
}

function sandboxChoice(dialog: Locator) {
	return dialog.getByRole("radio", { name: /^云端沙箱/ });
}

const members = {
	"zh-CN": { name: "成员", open: /^成员（/ },
	"en-US": { name: "Members", open: /^Members \(/ },
} satisfies Record<Locale, { name: string; open: RegExp }>;

async function agentRow(page: Page, locale: Locale = "zh-CN") {
	const { name, open } = members[locale];
	const roster = page.getByRole("dialog", { name, exact: true });
	if (!(await roster.isVisible())) {
		await page.getByRole("button", { name: open }).click();
	}
	return roster
		.getByRole("list", { name })
		.getByRole("listitem")
		.filter({ hasText: "@claude" });
}

test.describe("agents in a cloud sandbox", () => {
	test.describe.configure({ mode: "serial", timeout: 90_000 });

	test.beforeAll(async ({ playwright }) => {
		databaseUrl = await createTestDatabase();
		server = await startServer({
			dataDir: tempDir("pupa-e2e-sandbox-data-"),
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
			orgSignup: true,
			sandboxes: {
				railway: {
					token: "unused-by-a-fake-driver",
					destroyAfterIdleMinutes: 10_080,
				},
				serverUrl: url,
				modelEnv: { ANTHROPIC_AUTH_TOKEN: "e2e-model-key" },
			},
			port,
			runners: scriptedRunners,
			sandboxDriver: sandboxes,
			limits: {
				disconnectGraceMs: 2_000,
				sandboxWakeMs: 8_000,
				sandboxSweepMs: 100,
				sandboxSettleMs: 1_000,
			},
			web,
			log: quiet,
		});
		const owner = await playwright.request.newContext({
			baseURL: url,
			extraHTTPHeaders: headers,
		});
		const member = await playwright.request.newContext({
			baseURL: url,
			extraHTTPHeaders: headers,
		});
		try {
			const signedUp = await owner.post(paths.signup, {
				data: {
					email: uniqueEmail("Owner"),
					displayName: "Owner",
					password: e2e.password,
					orgName: "云端团队",
				},
			});
			expect(signedUp.status()).toBe(201);
			const made = await owner.post(paths.deliveries, {
				data: { title: "云端沙箱试跑" },
			});
			expect(made.status()).toBe(201);
			deliveryId = Delivery.parse(await made.json()).id;
			const invited = await owner.post(paths.invites(room()), {
				data: { email: uniqueEmail("Mate") },
			});
			expect(invited.status()).toBe(201);
			const { token } = CreatedInvite.parse(await invited.json());
			const joined = await member.post(paths.signupWithInvite(token), {
				data: { displayName: "Mate", password: e2e.password },
			});
			expect(joined.status()).toBe(201);
			ownerState = await owner.storageState();
			memberState = await member.storageState();
		} finally {
			await owner.dispose();
			await member.dispose();
		}
	});

	test.afterAll(async () => {
		for (const ref of sandboxes.sandboxes.keys()) {
			sandboxes.vanish(ref);
		}
		await Promise.allSettled([...programs]);
		await server?.close();
		await stopTestPostgres();
		for (const dir of dirs) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("only the owner sees the cloud sandbox, and only for Claude Code", async ({
		browser,
	}) => {
		const member = await pageAs(browser, memberState);
		const memberDialog = await openAddAgent(member);
		await expect(
			memberDialog.getByRole("group", { name: "运行位置" }),
		).toBeVisible();
		await expect(sandboxChoice(memberDialog)).toHaveCount(0);
		await member.context().close();

		const owner = await pageAs(browser, ownerState);
		const dialog = await openAddAgent(owner);
		await dialog
			.getByRole("radio", { name: "Claude Code", exact: true })
			.check();
		await expect(sandboxChoice(dialog)).toBeVisible();
		await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
		await expect(sandboxChoice(dialog)).toHaveCount(0);
		await owner.context().close();

		const english = await pageAs(browser, ownerState, { locale: "en-US" });
		await english
			.locator(".room-header")
			.getByRole("button", { name: "Add agent" })
			.click();
		const englishDialog = english.getByRole("dialog", { name: "Add agent" });
		await englishDialog
			.getByRole("radio", { name: "Claude Code", exact: true })
			.check();
		await expect(
			englishDialog.getByRole("radio", { name: /^Cloud sandbox/ }),
		).toBeVisible();
		await english.context().close();
	});

	test("adding one sends the sandbox placement, and the row reads preparing, then asleep", async ({
		browser,
	}) => {
		const page = await pageAs(browser, ownerState);
		const held = sandboxes.hold("launch");
		const dialog = await openAddAgent(page);
		await dialog
			.getByRole("radio", { name: "Claude Code", exact: true })
			.check();
		await sandboxChoice(dialog).check();
		const [request] = await Promise.all([
			page.waitForRequest(
				(sent) =>
					sent.method() === "POST" &&
					new URL(sent.url()).pathname === paths.agents(room()),
			),
			dialog.getByRole("button", { name: "添加 Agent" }).click(),
		]);
		expect(request.postDataJSON().host).toEqual({ kind: "sandbox" });
		await expect(dialog).toBeHidden();

		const row = await agentRow(page);
		await expect(row).toContainText("云端沙箱");
		await expect(row.getByText("准备中", { exact: true })).toHaveAttribute(
			"title",
			"云端沙箱正在准备，@ 它会排队等待。",
			{ timeout: 20_000 },
		);
		const english = await pageAs(browser, ownerState, { locale: "en-US" });
		const englishRow = await agentRow(english, "en-US");
		await expect(englishRow).toContainText("Cloud sandbox");
		await expect(
			englishRow.getByText("Preparing", { exact: true }),
		).toBeVisible({ timeout: 20_000 });
		await held.reached;
		held.release();
		await expect(row.getByText("休眠中", { exact: true })).toHaveAttribute(
			"title",
			"云端沙箱休眠中，@ 它会自动唤醒。",
			{ timeout: 20_000 },
		);
		await expect(englishRow.getByText("Asleep", { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		await english.context().close();
		await page.context().close();
	});

	test("a mention wakes the sandbox and the reply follows", async ({
		browser,
	}) => {
		const page = await pageAs(browser, ownerState);
		await expect(
			(await agentRow(page)).getByText("休眠中", { exact: true }),
		).toBeVisible({
			timeout: 20_000,
		});
		await page.keyboard.press("Escape");
		const held = sandboxes.hold("launch");

		await send(page, "@claude 看一下");

		await expect(runCard(page)).toContainText("正在唤醒");
		const english = await pageAs(browser, ownerState, { locale: "en-US" });
		await expect(
			english.getByRole("region", { name: "Claude run · Waking" }),
		).toBeVisible();
		await english.context().close();
		await held.reached;
		held.release();
		await expect(timeline(page)).toContainText(sandboxReply, {
			timeout: 20_000,
		});
		await page.context().close();
	});

	test("on a phone and with the keyboard alone, the owner reaches the cloud sandbox choice", async ({
		browser,
	}) => {
		const page = await pageAs(browser, ownerState, { phone: true });
		const members = page.getByRole("button", { name: /^成员（/ });
		await members.focus();
		await page.keyboard.press("Enter");
		const roster = page.getByRole("dialog", { name: "成员", exact: true });
		const row = roster
			.getByRole("list", { name: "成员" })
			.getByRole("listitem")
			.filter({ hasText: "@claude" });
		await expect(row).toContainText("云端沙箱");
		await expect(row.getByText("休眠中", { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		expect(
			await page.evaluate(
				"document.documentElement.scrollWidth - window.innerWidth",
			),
		).toBe(0);
		const add = roster.getByRole("button", { name: "添加 Agent" });
		await add.focus();
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog", { name: "添加 Agent" });
		const server = dialog.getByRole("radio", { name: "服务器", exact: true });
		await expect(server).toBeChecked();
		const onPlacement =
			"document.activeElement?.getAttribute('name')?.endsWith('-host') === true";
		for (let tabs = 0; tabs < 20; tabs += 1) {
			if (await page.evaluate(onPlacement)) break;
			await page.keyboard.press("Tab");
		}
		await expect(server).toBeFocused();
		await page.keyboard.press("ArrowDown");
		await expect(sandboxChoice(dialog)).toBeFocused();
		await expect(sandboxChoice(dialog)).toBeChecked();
		const box = await dialog
			.locator("label")
			.filter({ has: page.getByRole("radio", { name: "云端沙箱" }) })
			.boundingBox();
		expect(box?.height).toBeGreaterThanOrEqual(44);
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await page.context().close();
	});

	test("a wake that fails says so and offers to start the task again, not to reconnect a machine", async ({
		browser,
	}) => {
		const page = await pageAs(browser, ownerState);
		await expect(
			(await agentRow(page)).getByText("休眠中", { exact: true }),
		).toBeVisible({
			timeout: 20_000,
		});
		await page.keyboard.press("Escape");
		sandboxes.failNext("launch", 3);

		await send(page, "@claude 再看一下");

		const room = timeline(page);
		await expect(room.getByText(wakeFailed, { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		await expect(room.getByRole("button", { name: /^重新发起/ })).toBeVisible();
		await expect(room.getByRole("button", { name: "重连机器" })).toHaveCount(0);
		await expect(room).not.toContainText("只有这台电脑的主人能重试连接。");
		await page.context().close();
	});

	test("on a server that cannot wake sandboxes, the page says the agent is blocked by the server", async ({
		browser,
	}) => {
		const plain = await startServer({
			dataDir: tempDir("pupa-e2e-sandbox-plain-"),
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
			orgSignup: true,
			port: noKeeperPort,
			runners: scriptedRunners,
			web,
			log: quiet,
		});
		try {
			const page = await pageAs(browser, ownerState, {
				base: `http://127.0.0.1:${noKeeperPort}`,
			});
			await expectUnmentionable(page, room(), {
				handle: "claude",
				badge: "离线",
				hint: sandboxUnavailable,
			});
			await page.context().close();
		} finally {
			await plain.close();
		}
	});
});
