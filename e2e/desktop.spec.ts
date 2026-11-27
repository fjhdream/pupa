import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
	_electron,
	type ElectronApplication,
	expect,
	type Page,
	request,
	test,
} from "@playwright/test";
import { z } from "zod";
import { paths } from "../packages/contract/src/web-api.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../src/server/test-postgres.ts";
import { accountMenu, openAccountMenu, openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import {
	createDelivery,
	createRoomWithAgent,
	expandRunGroup,
	runCard,
	runGroup,
	send,
	timeline,
} from "./room.ts";

let desktop: ElectronApplication;
let window: Page;
let origin: string;
let shared: Profile;
const ambientPort = "45123";
const admin = { email: "desk@example.com", displayName: "Desk Admin" };

const logOf = () => readFileSync(join(shared.dir, "logs", "pupa.log"), "utf8");

test.skip(process.platform !== "darwin", "The desktop app is a macOS app.");

type Profile = { dir: string; databaseUrl: string };

const createProfile = async (prefix: string): Promise<Profile> => ({
	databaseUrl: await createTestDatabase(),
	dir: mkdtempSync(join(tmpdir(), prefix)),
});

const removeDir = async (dir: string) => {
	let last: unknown;
	for (let attempt = 0; attempt < 25; attempt += 1) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch (error) {
			last = error;
			const code =
				error instanceof Error && "code" in error
					? (error as NodeJS.ErrnoException).code
					: undefined;
			if (code !== "ENOTEMPTY" && code !== "EBUSY" && code !== "EPERM") {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	throw last;
};

const launchArgs = (profile: Profile) => [
	"e2e/desktop-main.ts",
	`--user-data-dir=${profile.dir}`,
];

const launchEnv = (profile: Profile) => ({
	...process.env,
	PORT: ambientPort,
	PUPA_HOST: "0.0.0.0",
	PUPA_PUBLIC_URL: "https://pupa.example.com",
	PUPA_DATA_DIR: join(profile.dir, "data"),
	DATABASE_URL: profile.databaseUrl,
});

const launch = (profile: Profile) =>
	_electron.launch({
		args: launchArgs(profile),
		colorScheme: null,
		env: launchEnv(profile),
	});

const readyButton = (page: Page) =>
	page.getByRole("complementary").getByRole("button", { name: "新建交付" });
const firstRun = (page: Page) =>
	page.getByRole("region", { name: "创建管理员账号" });
const signInForm = (page: Page) =>
	page.getByRole("region", { name: "登录 Pupa" });

const expectReady = (page: Page) => expect(readyButton(page)).toBeVisible();

const createAdmin = async (page: Page) => {
	await page.getByLabel("邮箱").fill(admin.email);
	await page.getByLabel("名字", { exact: true }).fill(admin.displayName);
	await page.getByLabel("密码", { exact: true }).fill(e2e.password);
	await page.getByRole("button", { name: "创建并进入" }).click();
	await expectReady(page);
};

const signIn = async (page: Page) => {
	await page.getByLabel("邮箱").fill(admin.email);
	await page.getByLabel("密码", { exact: true }).fill(e2e.password);
	await page.getByRole("button", { name: "登录" }).click();
	await expectReady(page);
};

const enter = async (page: Page) => {
	await expect(
		readyButton(page).or(firstRun(page)).or(signInForm(page)),
	).toBeVisible();
	if (await firstRun(page).isVisible()) await createAdmin(page);
	else if (await signInForm(page).isVisible()) await signIn(page);
};

test.beforeAll(async () => {
	shared = await createProfile("pupa-desktop-e2e-");
	desktop = await launch(shared);
	window = await desktop.firstWindow();
	origin = new URL(window.url()).origin;

	await expect(firstRun(window)).toBeVisible();
	await expect(window.getByLabel("设置码")).toHaveCount(0);
	await createAdmin(window);
	expect(logOf()).toContain(JSON.stringify(join(shared.dir, "data")));
});

test.afterAll(async () => {
	await desktop?.close();
	if (shared !== undefined) await removeDir(shared.dir);
	await stopTestPostgres();
});

test("opening the app connects this computer and checks its programs", async ({
	browserName: _browserName,
}, testInfo) => {
	test.setTimeout(60_000);
	await window.goto(origin);
	const settled = () =>
		window.evaluate(async () => {
			const response = await fetch("/api/machines");
			if (!response.ok) return "";
			const body = (await response.json()) as {
				machines?: Array<{
					online?: boolean;
					programs: Record<string, { state: string }>;
				}>;
			};
			const machine = body.machines?.find((item) => item.online);
			if (machine === undefined) return "";
			const states = ["claude-code", "codex", "cursor"].map(
				(runner) => machine.programs[runner]?.state ?? "",
			);
			return states.every((state) => state === "checking")
				? "checking"
				: states.every((state) => state !== "checking" && state !== "offline")
					? states.join(",")
					: "";
		});
	await expect.poll(settled, { timeout: 20_000 }).not.toBe("");

	const dialog = await openMachinesDialog(window);
	const name = hostname().trim().slice(0, 60) || "这台电脑";
	const row = dialog.getByRole("listitem").filter({ hasText: name });
	await expect(row.getByText("在线")).toBeVisible();
	await expect(dialog.getByRole("textbox", { name: "令牌" })).toHaveCount(0);
	const programs = row.getByRole("list", { name: "连接状态" });
	await expect(
		programs.getByText("Claude Code", { exact: true }),
	).toBeVisible();
	await expect(programs.getByText("Codex", { exact: true })).toBeVisible();
	await expect(programs.getByText("Cursor", { exact: true })).toBeVisible();
	if ((await programs.getByText("正在检查").count()) > 0) {
		await dialog.screenshot({
			path: testInfo.outputPath("desktop-checking.png"),
		});
	}
	await expect.poll(settled, { timeout: 30_000 }).toMatch(/ready|not-ready/);
	await expect(programs.getByText("正在检查")).toHaveCount(0);
	await expect(row.getByText("连上后会检查")).toHaveCount(0);
	await dialog.screenshot({
		path: testInfo.outputPath("desktop-programs.png"),
	});
	expect(logOf()).not.toContain("pmt_");
});

test("copying a new machine token and its start command puts them on the clipboard", async () => {
	await window.goto(origin);
	const dialog = await openMachinesDialog(window);
	await dialog.getByLabel("机器名称").fill("复制用的笔记本");
	await dialog.getByRole("button", { name: "添加机器" }).click();
	const token = dialog.getByRole("textbox", { name: "令牌" });
	await expect(token).toHaveValue(/^pmt_[A-Za-z0-9_-]{43}$/);
	const copyToken = dialog.getByRole("button", { name: "复制令牌" });
	await copyToken.click();
	await expect(copyToken).toHaveText("已复制");
	const clipboard = () =>
		desktop.evaluate(({ clipboard }) => clipboard.readText());
	await expect
		.poll(async () => (await clipboard()) === (await token.inputValue()))
		.toBe(true);

	const copyCommand = dialog.getByRole("button", { name: "复制命令" });
	await copyCommand.click();
	await expect(copyCommand).toHaveText("已复制");
	await expect
		.poll(clipboard)
		.toBe(`pnpm -C <Pupa 的代码目录> machine --server ${origin}`);
	await dialog.getByRole("button", { name: "完成" }).click();
	await expect(dialog).toBeHidden();
});

const TitleBar = z.object({
	visible: z.boolean(),
	x: z.number(),
	height: z.number(),
	covered: z.array(z.string()),
});

const readTitleBar = async (page: Page) =>
	TitleBar.parse(
		await page.evaluate(`(() => {
			const overlay = navigator.windowControlsOverlay;
			const area = overlay.getTitlebarAreaRect();
			const underControls = (rect) =>
				rect.left < area.x - 1 && rect.right > 1 &&
				rect.top < area.height - 1 && rect.bottom > 1;
			const shown = (element) =>
				element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
			const covered = [];
			const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
			for (let node = texts.nextNode(); node; node = texts.nextNode()) {
				if (node.textContent.trim() === "" || !shown(node.parentElement)) continue;
				const range = document.createRange();
				range.selectNodeContents(node);
				if ([...range.getClientRects()].some(underControls)) covered.push(node.textContent.trim());
			}
			for (const element of document.querySelectorAll(
				":is(button, a, input, textarea, select, [tabindex], .brand-mark):not(.scrim)",
			)) {
				if (shown(element) && underControls(element.getBoundingClientRect())) {
					covered.push(element.outerHTML.slice(0, 80));
				}
			}
			return { visible: overlay.visible, x: area.x, height: area.height, covered };
		})()`),
	);

const signedInApi = async (baseURL = origin) => {
	const api = await request.newContext({ baseURL });
	const response = await api.post(paths.login, {
		data: { email: admin.email, password: e2e.password },
	});
	expect(response.status()).toBe(200);
	return api;
};

const centreY = (box: { y: number; height: number } | null) =>
	box === null ? Number.NaN : box.y + box.height / 2;

const setZoom = (factor: number) =>
	desktop.evaluate(({ BrowserWindow }, factor) => {
		BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(factor);
	}, factor);

const setContentWidth = (width: number) =>
	desktop.evaluate(({ BrowserWindow }, width) => {
		BrowserWindow.getAllWindows()[0]?.setContentSize(width, 820);
	}, width);

test("the web room journey works in the app window and keeps its data in the profile", async () => {
	const api = await signedInApi();
	const delivery = await createRoomWithAgent(api, "桌面里的交付");
	await window.goto(`${origin}/d/${delivery.id}`);
	await send(window, "@claude 写个文件");

	const group = runGroup(window);
	await expect(group).toHaveAttribute("data-state", "succeeded");
	await expect(group).toHaveAttribute("data-expanded", "false");
	const reply = timeline(window).locator('article[data-author="agent"]');
	await expect(reply).toContainText("hello.txt");
	await expandRunGroup(group);
	await expect(runCard(window)).toHaveAttribute("data-state", "succeeded");
	expect(existsSync(join(shared.dir, "data", "workspaces", delivery.id))).toBe(
		true,
	);
	await api.dispose();
});

test("the app picks its own port, whatever PORT the environment carries", async () => {
	expect(new URL(origin).port).not.toBe(ambientPort);
});

test("the app serves this computer only and asks for no setup code, whatever PUPA_HOST or PUPA_PUBLIC_URL the environment carries", async () => {
	expect(new URL(origin).hostname).toBe("127.0.0.1");
	expect(logOf()).toContain(JSON.stringify(origin));
	expect(logOf()).not.toContain("server.setup_code");
});

test("the brand sits beside the window controls and nothing hides under them", async () => {
	await window.goto(origin);
	const bar = await readTitleBar(window);
	expect(bar.visible).toBe(true);
	const mark = await window.locator(".brand-mark").boundingBox();
	expect(mark?.x).toBeGreaterThanOrEqual(bar.x);
	expect(Math.abs(centreY(mark) - bar.height / 2)).toBeLessThanOrEqual(2);
	expect(bar.covered).toEqual([]);

	for (const factor of [0.5, 0.8, 1.5]) {
		await setZoom(factor);
		await expect
			.poll(async () => (await readTitleBar(window)).x)
			.toBe(Math.round(bar.x / factor));
		expect((await readTitleBar(window)).covered).toEqual([]);
	}
	await setZoom(1);
});

test("at a narrow width the nav toggle and the drawer clear the window controls", async () => {
	const api = await signedInApi();
	const delivery = await createDelivery(api, "窄窗口");
	await api.dispose();
	await setContentWidth(600);
	const toggle = window.getByRole("button", { name: "打开交付列表" });

	for (const path of ["/", `/d/${delivery.id}`]) {
		await window.goto(`${origin}${path}`);
		await expect(toggle).toBeVisible();
		const bar = await readTitleBar(window);
		expect((await toggle.boundingBox())?.x).toBeGreaterThanOrEqual(bar.x);
		expect(bar.covered).toEqual([]);
	}

	await toggle.click();
	await expect(window.locator(".sidebar")).toHaveCSS("transform", "none");
	expect((await readTitleBar(window)).covered).toEqual([]);
	await setContentWidth(1280);
});

test("the window background follows the page in light and dark, whether the system or the account menu picks it", async () => {
	await window.goto(origin);
	const windowBackground = () =>
		desktop.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows()[0]?.getBackgroundColor().toLowerCase(),
		);
	const setSystemTheme = (theme: "light" | "dark" | "system") =>
		desktop.evaluate(({ nativeTheme }, theme) => {
			nativeTheme.themeSource = theme;
		}, theme);
	const pick = async (label: "跟随系统" | "夜间") => {
		await openAccountMenu(window);
		await accountMenu(window)
			.getByRole("group", { name: "外观" })
			.getByText(label, { exact: true })
			.click();
	};

	const pageBackground = async () => {
		const colour = z.string().parse(
			await window.evaluate(`(() => {
				const probe = document.createElement("div");
				probe.style.color = "var(--bg)";
				document.body.append(probe);
				const colour = getComputedStyle(probe).color;
				probe.remove();
				return colour;
			})()`),
		);
		const channels = (colour.match(/\d+/g) ?? []).slice(0, 3);
		return `#${channels.map((channel) => Number(channel).toString(16).padStart(2, "0")).join("")}`;
	};
	const pageTheme = () =>
		window.evaluate("document.documentElement.dataset.theme");

	await setSystemTheme("dark");
	await expect.poll(pageTheme).toBe("dark");
	const dark = await pageBackground();
	await expect.poll(windowBackground).toBe(dark);
	await setSystemTheme("light");
	await expect.poll(pageTheme).toBe("light");
	const light = await pageBackground();
	expect(light).not.toBe(dark);
	await expect.poll(windowBackground).toBe(light);

	await pick("夜间");
	await expect.poll(pageTheme).toBe("dark");
	await expect.poll(windowBackground).toBe(dark);
	await pick("跟随系统");
	await expect.poll(pageTheme).toBe("light");
	await expect.poll(windowBackground).toBe(light);
	await window.keyboard.press("Escape");
	await setSystemTheme("system");
});

test("a link to another site opens in the browser, not in the window", async () => {
	await desktop.evaluate(({ shell }) => {
		const opened: string[] = [];
		Reflect.set(globalThis, "pupaOpened", opened);
		shell.openExternal = async (url) => {
			opened.push(url);
		};
	});
	const opened = async () =>
		z
			.array(z.string())
			.parse(
				await desktop.evaluate(() => Reflect.get(globalThis, "pupaOpened")),
			);
	const api = await signedInApi();
	const delivery = await createRoomWithAgent(api, "外部链接");
	await api.dispose();
	const room = `${origin}/d/${delivery.id}`;
	await window.goto(room);

	await send(window, "参考 https://example.com/pupa-desktop");
	await timeline(window)
		.getByRole("link", { name: "https://example.com/pupa-desktop" })
		.click();
	await expect.poll(opened).toEqual(["https://example.com/pupa-desktop"]);

	await window.evaluate(`location.href = "https://example.com/elsewhere"`);
	await expect
		.poll(opened)
		.toEqual([
			"https://example.com/pupa-desktop",
			"https://example.com/elsewhere",
		]);
	expect(window.url()).toBe(room);
});

test("signing out shows the sign-in page clear of the window controls, and signing in returns to the deliveries", async () => {
	await window.goto(origin);
	const account = window.getByRole("region", { name: "当前账号" });
	await account.getByRole("button").click();
	await account.getByRole("button", { name: "退出登录" }).click();
	await expect(signInForm(window)).toBeVisible();
	expect((await readTitleBar(window)).covered).toEqual([]);

	await signIn(window);
	await expect(window.getByRole("region", { name: "当前账号" })).toContainText(
		admin.displayName,
	);
});

const closeWindow = async () => {
	await desktop.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0]?.close();
	});
	await expect
		.poll(() =>
			desktop.evaluate(
				({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
			),
		)
		.toBe(0);
};

test("closing the window keeps the app serving, and activating it opens the window again", async () => {
	await closeWindow();
	const api = await signedInApi();
	expect((await api.get("/api/deliveries")).status()).toBe(200);
	await api.dispose();

	const reopened = desktop.waitForEvent("window");
	await desktop.evaluate(({ app }) => {
		app.emit("activate");
	});
	window = await reopened;
	await expectReady(window);
	expect(new URL(window.url()).origin).toBe(origin);
});

test("starting Pupa a second time exits at once and brings back the first one's window", async () => {
	await closeWindow();
	const reopened = desktop.waitForEvent("window");
	const second = spawn(
		z.string().parse(createRequire(import.meta.url)("electron")),
		launchArgs(shared),
		{ env: launchEnv(shared), stdio: "ignore" },
	);

	expect(await once(second, "exit")).toEqual([0, null]);
	window = await reopened;
	await expectReady(window);
	expect(new URL(window.url()).origin).toBe(origin);
});

test("a theme picked in the app is still picked after quitting and starting it again", async () => {
	const profile = await createProfile("pupa-desktop-e2e-theme-");
	const launched: { running: ElectronApplication; child: ChildProcess }[] = [];
	const open = async () => {
		const running = await launch(profile);
		const child = running.process();
		launched.push({ running, child });
		await running.evaluate(({ nativeTheme }) => {
			nativeTheme.themeSource = "light";
		});
		const page = await running.firstWindow();
		await enter(page);
		await openAccountMenu(page);
		return {
			running,
			child,
			page,
			origin: new URL(page.url()).origin,
			picker: accountMenu(page).getByRole("group", { name: "外观" }),
			theme: () => page.evaluate("document.documentElement.dataset.theme"),
		};
	};
	const quit = async ({
		running,
		child,
	}: {
		running: ElectronApplication;
		child: ChildProcess;
	}) => {
		const exited = once(child, "exit");
		await running.evaluate(({ Menu }) => {
			Menu.sendActionToFirstResponder("terminate:");
		});
		expect(await exited).toEqual([0, null]);
	};
	try {
		const first = await open();
		await first.picker.getByText("夜间", { exact: true }).click();
		await expect.poll(first.theme).toBe("dark");
		await quit(first);

		const second = await open();
		expect(second.origin).not.toBe(first.origin);
		await expect(
			second.picker.getByRole("radio", { name: "夜间" }),
		).toBeChecked();
		expect(await second.theme()).toBe("dark");
		await quit(second);
	} finally {
		for (const { running, child } of launched) {
			if (child.exitCode !== null) continue;
			const exited = once(child, "exit");
			await running.close();
			await exited;
		}
		await removeDir(profile.dir);
	}
});

test("quitting during a run ends the run and frees the data for the next start", async () => {
	const profile = await createProfile("pupa-desktop-e2e-quit-");
	const launched: { running: ElectronApplication; child: ChildProcess }[] = [];
	const open = async () => {
		const running = await launch(profile);
		const child = running.process();
		launched.push({ running, child });
		const page = await running.firstWindow();
		await enter(page);
		return { running, child, page, origin: new URL(page.url()).origin };
	};
	try {
		const first = await open();
		const api = await signedInApi(first.origin);
		const delivery = await createRoomWithAgent(api, "运行到一半就退出");
		await api.dispose();
		await first.page.goto(`${first.origin}/d/${delivery.id}`);
		await send(first.page, "@claude 写个文件");
		await expect(runCard(first.page)).toHaveAttribute("data-state", "running");

		const exited = once(first.child, "exit");
		await first.running.evaluate(({ Menu }) => {
			Menu.sendActionToFirstResponder("terminate:");
		});
		expect(await exited).toEqual([0, null]);

		const second = await open();
		await second.page.goto(`${second.origin}/d/${delivery.id}`);
		const group = runGroup(second.page);
		await expect(group).toHaveAttribute("data-state", "cancelled");
		await expandRunGroup(group);
		await expect(runCard(second.page)).toHaveAttribute(
			"data-state",
			"cancelled",
		);
	} finally {
		for (const { running, child } of launched) {
			if (child.exitCode !== null) continue;
			const exited = once(child, "exit");
			await running.close();
			await exited;
		}
		await removeDir(profile.dir);
	}
});
