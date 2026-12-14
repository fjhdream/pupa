import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	_electron,
	type ElectronApplication,
	expect,
	type Page,
	request,
	test,
} from "@playwright/test";
import { z } from "zod";
import { findLeakedSecrets } from "../packages/contract/src/diagnostics/redact.ts";
import {
	contractHeader,
	versionHeaders,
} from "../packages/contract/src/version.ts";
import { paths } from "../packages/contract/src/web-api.ts";
import { bundleInfo, desktopIdentity } from "../src/desktop/identity.ts";
import {
	copyDiagnosticsMenuId,
	updateMenuId,
} from "../src/desktop/menu-template.ts";
import {
	ReleaseArch,
	type ReleaseManifest,
	releaseArchiveName,
	releaseManifestName,
} from "../src/desktop/release.ts";
import { sessionPartition } from "../src/desktop/session-partition.ts";
import { createLogger } from "../src/runtime/log.ts";
import { startServer } from "../src/server/start.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../src/server/test-postgres.ts";
import { accountMenu, openAccountMenu, openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import {
	createRoomWithAgent,
	expandRunGroup,
	runCard,
	runGroup,
	send,
	timeline,
} from "./room.ts";
import { scriptedRunners } from "./runners.ts";
import {
	addAgentHere,
	chatWithBothAgents,
	computerName,
	connectTo,
	createDeliveryHere,
	expectSignedInHere,
	networkAddress,
	noNetworkAddress,
	personName,
	readyButton,
	sharedOnlyRequests,
	statusFromPage,
	statusUnderHost,
} from "./this-computer.ts";

type Profile = { dir: string };
type Launched = { app: ElectronApplication; child: ChildProcess };

let desktop: Launched;
let window: Page;
let origin: string;
let shared: Profile;
const ambientPort = "45123";

const logOf = () => readFileSync(join(shared.dir, "logs", "pupa.log"), "utf8");

test.skip(process.platform !== "darwin", "The desktop app is a macOS app.");

const createProfile = (prefix: string): Profile => {
	return { dir: mkdtempSync(join(tmpdir(), prefix)) };
};

const removeProfile = (profile: Profile) =>
	rm(profile.dir, { recursive: true, force: true, maxRetries: 25 });

const launchArgs = (profile: Profile) => [
	"e2e/desktop-main.ts",
	`--user-data-dir=${profile.dir}`,
];

// Settings for a shared server on another computer, which the app must not
// follow. Without PUPA_DATA_DIR the app keeps its data in the profile.
const launchEnv = () => {
	const {
		PUPA_DATA_DIR: _dataDir,
		DATABASE_URL: _databaseUrl,
		...inherited
	} = process.env;
	return {
		...inherited,
		PORT: ambientPort,
		PUPA_HOST: "0.0.0.0",
		PUPA_PUBLIC_URL: "https://pupa.example.com",
	};
};

const launch = async (
	profile: Profile,
	databaseUrl?: string,
): Promise<Launched> => {
	const app = await _electron.launch({
		args: launchArgs(profile),
		colorScheme: null,
		env: {
			...launchEnv(),
			...(databaseUrl === undefined ? {} : { DATABASE_URL: databaseUrl }),
		},
	});
	return { app, child: app.process() };
};

const dataMenu = {
	thisComputer: "data-this-computer",
	server: "data-server",
	changeServer: "data-server-change",
} as const;

const pickOffline = async (app: ElectronApplication) => {
	const picker = await app.firstWindow();
	await expect(picker.getByRole("button", { name: "本地" })).toBeVisible();
	const opened = app.waitForEvent("window");
	await picker.getByRole("button", { name: "本地" }).click();
	const page = await opened;
	await expect.poll(() => page.url()).toMatch(/^https?:\/\//);
	return page;
};

const MenuItemState = z.object({ checked: z.boolean(), enabled: z.boolean() });

const menuItem = async ({ app }: Launched, id: string) =>
	MenuItemState.parse(
		await app.evaluate(({ Menu }, id) => {
			const item = Menu.getApplicationMenu()?.getMenuItemById(id);
			return item && { checked: item.checked, enabled: item.enabled };
		}, id),
	);

const choose = ({ app }: Launched, id: string) =>
	app.evaluate(({ Menu }, id) => {
		Menu.getApplicationMenu()?.getMenuItemById(id)?.click();
	}, id);

const openedServerUrl = (app: ElectronApplication) =>
	app.evaluate(({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows().find(
			(candidate) =>
				!candidate.isDestroyed() &&
				!candidate.isModal() &&
				!candidate.webContents.getURL().startsWith("data:"),
		);
		return win?.webContents.getURL() ?? "";
	});

const httpOrigin = (page: Page) => {
	try {
		const origin = new URL(page.url()).origin;
		return origin.startsWith("http") ? origin : undefined;
	} catch {
		return undefined;
	}
};

const pageAt = async (app: ElectronApplication, origin: string) => {
	let found: Page | undefined;
	await expect
		.poll(() => {
			found = app
				.windows()
				.find((page) => !page.isClosed() && httpOrigin(page) === origin);
			return found !== undefined;
		})
		.toBe(true);
	if (found === undefined) throw new Error(`no window at ${origin}`);
	return found;
};

const pageLeaving = async (app: ElectronApplication, previous: string) => {
	let found: Page | undefined;
	await expect
		.poll(() => {
			found = app.windows().find((page) => {
				if (page.isClosed()) return false;
				const origin = httpOrigin(page);
				return origin !== undefined && origin !== previous;
			});
			return found !== undefined;
		})
		.toBe(true);
	if (found === undefined) throw new Error(`no window left ${previous}`);
	return found;
};

const partitionCookie = (
	app: ElectronApplication,
	partition: string,
	origin: string,
) =>
	app.evaluate(
		async ({ session }, { partition, origin }) => {
			const found = await session.fromPartition(partition).cookies.get({
				url: `${origin}/`,
				name: "pupa_session",
			});
			return found[0]?.value;
		},
		{ partition, origin },
	);

const windowCookie = (app: ElectronApplication, origin: string) =>
	app.evaluate(async ({ BrowserWindow }, origin) => {
		const win = BrowserWindow.getAllWindows().find((candidate) => {
			if (candidate.isDestroyed() || candidate.isModal()) return false;
			try {
				return new URL(candidate.webContents.getURL()).origin === origin;
			} catch {
				return false;
			}
		});
		const found = await win?.webContents.session.cookies.get({
			url: `${origin}/`,
			name: "pupa_session",
		});
		return found?.[0]?.value;
	}, origin);

const quit = async ({ app, child }: Launched) => {
	const exited = once(child, "exit");
	await app.evaluate(({ Menu }) => {
		Menu.sendActionToFirstResponder("terminate:");
	});
	expect(await exited).toEqual([0, null]);
};

const close = async ({ app, child }: Launched) => {
	if (child.exitCode === null && child.signalCode === null) await app.close();
};

test.beforeAll(async () => {
	shared = createProfile("pupa-desktop-e2e-");
	desktop = await launch(shared);
	window = await pickOffline(desktop.app);
	origin = new URL(window.url()).origin;
});

test.afterAll(async () => {
	if (desktop !== undefined) await close(desktop);
	if (shared !== undefined) await removeProfile(shared);
	await stopTestPostgres();
});

test("the first window opens straight into Pupa as this computer's user, with no account, sign-in or setup code", async () => {
	await expectSignedInHere(window);
	expect(window.url()).toBe(`${origin}/`);
	expect(new URL(origin).hostname).toBe("127.0.0.1");
	expect(new URL(origin).port).not.toBe(ambientPort);
	const log = logOf();
	expect(log).toContain(JSON.stringify(origin));
	expect(log).not.toContain("server.setup_code");
	expect(log).not.toContain("pek_");
	expect(log).not.toContain("pmt_");
});

test("with no saved service it opens this computer's own data from one SQLite file in the profile", async () => {
	expect(existsSync(join(shared.dir, "data", "pupa.sqlite"))).toBe(true);
	expect(await menuItem(desktop, dataMenu.thisComputer)).toEqual({
		checked: true,
		enabled: true,
	});
	expect(await menuItem(desktop, dataMenu.server)).toEqual({
		checked: false,
		enabled: true,
	});
});

test("this computer is connected by itself with its programs ready, and no other machine can be added", async ({
	browserName: _browserName,
}, testInfo) => {
	await window.goto(origin);
	const dialog = await openMachinesDialog(window);
	const row = dialog.getByRole("listitem").filter({ hasText: computerName });
	await expect(row.getByText("在线")).toBeVisible();
	const program = (name: string) =>
		row
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: name });
	for (const name of ["Claude Code", "Codex", "Grok CLI", "Antigravity CLI"]) {
		await expect(program(name)).toContainText("可用");
		await expect(program(name)).not.toContainText("还不能用");
	}
	await expect(dialog.getByRole("button", { name: "添加机器" })).toHaveCount(0);
	await expect(dialog.getByLabel("机器名称")).toHaveCount(0);
	await expect(dialog.getByRole("textbox", { name: "令牌" })).toHaveCount(0);
	await dialog.screenshot({ path: testInfo.outputPath("local-machines.png") });
	await dialog.getByRole("button", { name: "完成" }).click();
	expect(logOf()).not.toContain("pmt_");
});

test("another computer cannot connect to the app", async () => {
	const address = networkAddress();
	test.skip(address === undefined, noNetworkAddress);
	const port = Number(new URL(origin).port);
	expect(await connectTo("127.0.0.1", port)).toBe("connected");
	expect(await connectTo(address ?? "", port)).toBe("ECONNREFUSED");
});

test("a request for any host name but this computer's own is refused, PUPA_PUBLIC_URL's included", async () => {
	const { port } = new URL(origin);
	for (const host of [
		"pupa.example.com",
		`${networkAddress() ?? "192.0.2.10"}:${port}`,
	]) {
		expect(await statusUnderHost(origin, host)).toBe(403);
	}
	expect(await statusUnderHost(origin, `localhost:${port}`)).toBe(200);
});

test("the window offers no setup, sign-in, password, users, invites or new machines", async () => {
	await window.goto(origin);
	const deliveryId = await createDeliveryHere(window, "只有这台电脑");
	for (const sent of sharedOnlyRequests(deliveryId)) {
		expect(
			[sent.method, sent.path, await statusFromPage(window, sent)].join(" "),
		).toBe([sent.method, sent.path, 404].join(" "));
	}
	const header = window.locator(".room-header");
	await expect(
		header.getByRole("button", { name: "添加 Agent" }),
	).toBeVisible();
	await expect(header.getByRole("button", { name: "邀请成员" })).toHaveCount(0);
});

test("the person chats in a room with Claude Code and Codex on this computer, and each replies", async ({
	browserName: _browserName,
}, testInfo) => {
	await window.goto(origin);
	await createDeliveryHere(window, "本机的交付");
	await chatWithBothAgents(window);
	await window.screenshot({ path: testInfo.outputPath("local-room.png") });
});

test("adding an agent shows the thinking rows and the saved label in the member list", async () => {
	await window.goto(origin);
	await createDeliveryHere(window, "思考");
	await window
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = window.getByRole("dialog", { name: "添加 Agent" });
	await dialog.getByRole("radio", { name: "Claude Code", exact: true }).check();
	const here = dialog.getByRole("radio", { name: computerName, exact: true });
	await expect(here).toBeChecked();
	await expect(here).toHaveAccessibleDescription(/在线.*可以正常使用/);
	await expect(dialog.getByRole("radio", { name: "服务器" })).toHaveCount(0);
	await expect(dialog.getByText(/我同意交付里的所有人/)).toHaveCount(0);
	const effort = dialog.getByRole("button", { name: /思考强度/ });
	await expect(effort).toHaveAccessibleName("思考强度 medium");
	await expect(
		dialog.getByRole("button", { name: /超级编码/ }),
	).toHaveAccessibleName("超级编码 off");
	await expect(dialog.getByRole("button", { name: /速度/ })).toHaveCount(0);
	await effort.click();
	await dialog.getByRole("radio", { name: "high", exact: true }).check();
	await expect(effort).toHaveAccessibleName("思考强度 high");
	await dialog.getByRole("button", { name: "添加 Agent" }).click();
	await expect(dialog).toBeHidden();
	await expect(timeline(window).getByText("Claude 加入了交付")).toContainText(
		`在「${computerName}」上运行`,
	);
	await window.getByRole("button", { name: /^成员（/ }).click();
	const label = window
		.getByRole("dialog", { name: "成员" })
		.getByRole("listitem")
		.filter({ hasText: "@claude" })
		.locator(".thinking-label");
	await expect(label).toHaveText("high");
	await expect(label.locator('svg use[href$="#gauge"]')).toBeVisible();
});

test("adding Antigravity CLI saves --mode auto on this computer", async () => {
	await window.goto(origin);
	await createDeliveryHere(window, "Antigravity");
	await window
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = window.getByRole("dialog", { name: "添加 Agent" });
	await dialog
		.getByRole("radio", { name: "Antigravity CLI", exact: true })
		.check();
	const here = dialog.getByRole("radio", { name: computerName, exact: true });
	await expect(here).toBeChecked();
	await expect(here).toHaveAccessibleDescription(/在线.*可以正常使用/);
	await expect(dialog.getByRole("radio", { name: "服务器" })).toHaveCount(0);
	await expect(dialog.getByText(/我同意交付里的所有人/)).toHaveCount(0);
	await expect(dialog.getByLabel("名称")).toHaveValue("Antigravity");
	const permissions = dialog.getByRole("group", { name: "运行权限" });
	await expect(
		permissions.getByRole("button", { name: /--mode/ }),
	).toContainText("auto");
	await dialog.getByRole("button", { name: "添加 Agent" }).click();
	await expect(dialog).toBeHidden();
	await expect(
		timeline(window).getByText("Antigravity 加入了交付"),
	).toContainText(`Gemini 4 Hydrogen · 在「${computerName}」上运行`);
	await window.getByRole("button", { name: /^成员（/ }).click();
	const member = window
		.getByRole("dialog", { name: "成员" })
		.getByRole("list", { name: "Agent" })
		.getByRole("listitem")
		.filter({ hasText: "@antigravity" });
	await expect(member).toContainText("Antigravity");
	await expect(member).toContainText("Gemini 4 Hydrogen");
	await expect(member).toContainText(computerName);
});

test("the account menu shows the person's name, their machine and the theme, and no sign-out, password or users", async () => {
	await window.goto(origin);
	const account = await openAccountMenu(window);
	const menu = accountMenu(window);
	await expect(menu).toContainText(personName);
	await expect(account.getByRole("button", { name: "我的机器" })).toBeVisible();
	await expect(menu.getByRole("group", { name: "外观" })).toBeVisible();
	for (const name of ["退出登录", "修改密码", "用户"]) {
		await expect(menu.getByRole("button", { name, exact: true })).toHaveCount(
			0,
		);
	}
	await expect(menu).not.toContainText("@");
	await window.keyboard.press("Escape");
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

const centreY = (box: { y: number; height: number } | null) =>
	box === null ? Number.NaN : box.y + box.height / 2;

const setZoom = (factor: number) =>
	desktop.app.evaluate(({ BrowserWindow }, factor) => {
		BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(factor);
	}, factor);

const setContentWidth = (width: number) =>
	desktop.app.evaluate(({ BrowserWindow }, width) => {
		BrowserWindow.getAllWindows()[0]?.setContentSize(width, 820);
	}, width);

test("a narrow window closes the delivery list from the button in the title bar", async () => {
	await window.goto(origin);
	await createDeliveryHere(window, "窄抽屉");
	await setContentWidth(600);
	try {
		const list = window.locator(".sidebar");
		await window.getByRole("button", { name: "打开交付列表" }).click();
		await expect(list).toBeVisible();
		const close = list.getByRole("button", { name: "关闭交付列表" });
		await expect(close).toBeVisible();
		const bar = await readTitleBar(window);
		expect(bar.covered.join("\n")).not.toContain("nav-close");
		await close.click();
		await expect(list).toBeHidden();
		await expect(window.locator(".app")).toHaveAttribute("data-nav", "closed");
	} finally {
		await setContentWidth(1280);
	}
});

test("this computer still sends when the browser reports it is offline", async () => {
	await window.goto(origin);
	await createDeliveryHere(window, "离线仍能发出");
	await window.evaluate(`window.dispatchEvent(new Event("offline"))`);
	await expect(window.getByText("网络已断开，发送会失败。")).toHaveCount(0);
	const field = window.getByRole("textbox", { name: "消息" });
	await field.fill("本机离线也能发出");
	await field.press("Enter");
	await expect(timeline(window).getByText("本机离线也能发出")).toBeVisible();
	await expect(field).toHaveValue("");
	await window.evaluate(`window.dispatchEvent(new Event("online"))`);
});

test("an unsent draft comes back after a reload and leaves after it is sent", async () => {
	await window.goto(origin);
	await createDeliveryHere(window, "草稿还在");
	const field = window.getByRole("textbox", { name: "消息" });
	await field.fill("还没发出去");
	await window.reload();
	await expect(field).toHaveValue("还没发出去");
	await field.press("Enter");
	await expect(timeline(window).getByText("还没发出去")).toBeVisible();
	await expect(field).toHaveValue("");
	await window.reload();
	await expect(field).toHaveValue("");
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
	await window.goto(origin);
	const deliveryId = await createDeliveryHere(window, "窄窗口");
	await setContentWidth(600);
	const toggle = window.getByRole("button", { name: "打开交付列表" });

	for (const path of ["/", `/d/${deliveryId}`]) {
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
		desktop.app.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows()[0]?.getBackgroundColor().toLowerCase(),
		);
	const setSystemTheme = (theme: "light" | "dark" | "system") =>
		desktop.app.evaluate(({ nativeTheme }, theme) => {
			nativeTheme.themeSource = theme;
		}, theme);
	const pick = async (label: "跟随系统" | "夜间") => {
		await openAccountMenu(window);
		await accountMenu(window)
			.getByRole("group", { name: "外观" })
			.getByTitle(label, { exact: true })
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
	await desktop.app.evaluate(({ shell }) => {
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
				await desktop.app.evaluate(() => Reflect.get(globalThis, "pupaOpened")),
			);
	await window.goto(origin);
	await createDeliveryHere(window, "外部链接");
	const room = window.url();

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

const closeWindow = async () => {
	await desktop.app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0]?.close();
	});
	await expect
		.poll(() =>
			desktop.app.evaluate(
				({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
			),
		)
		.toBe(0);
};

test("closing the window keeps the app serving, and activating it opens the window again", async () => {
	const value = await windowCookie(desktop.app, origin);
	const cookie = value === undefined ? "" : `pupa_session=${value}`;
	await closeWindow();
	const deliveries = await fetch(new URL(paths.deliveries, origin), {
		headers: { ...versionHeaders("web"), cookie },
	});
	expect(deliveries.status).toBe(200);

	const reopened = desktop.app.waitForEvent("window");
	await desktop.app.evaluate(({ app }) => {
		app.emit("activate");
	});
	window = await reopened;
	await expectSignedInHere(window);
	expect(new URL(window.url()).origin).toBe(origin);
});

test("starting Pupa a second time exits at once and brings back the first one's window", async () => {
	await closeWindow();
	const reopened = desktop.app.waitForEvent("window");
	const second = spawn(
		z.string().parse(createRequire(import.meta.url)("electron")),
		launchArgs(shared),
		{ env: launchEnv(), stdio: "ignore" },
	);

	expect(await once(second, "exit")).toEqual([0, null]);
	window = await reopened;
	await expectSignedInHere(window);
	expect(new URL(window.url()).origin).toBe(origin);
});

// Each start gets a profile of its own, and every app started is quit.
const withProfile = async (
	prefix: string,
	body: (open: () => Promise<Launched & { page: Page }>) => Promise<void>,
) => {
	const profile = createProfile(prefix);
	const launched: Launched[] = [];
	const open = async () => {
		const fresh = !existsSync(join(profile.dir, "data-choice.json"));
		const started = await launch(profile);
		launched.push(started);
		const page = fresh
			? await pickOffline(started.app)
			: await started.app.firstWindow();
		await expect(readyButton(page)).toBeVisible();
		return { ...started, page };
	};
	try {
		await body(open);
	} finally {
		for (const started of launched) await close(started);
		await removeProfile(profile);
	}
};

test("a theme picked in the app is still picked after quitting and starting it again", async () => {
	await withProfile("pupa-desktop-e2e-theme-", async (open) => {
		const start = async () => {
			const started = await open();
			const { app, page } = started;
			await app.evaluate(({ nativeTheme }) => {
				nativeTheme.themeSource = "light";
			});
			await openAccountMenu(page);
			return {
				started,
				origin: new URL(page.url()).origin,
				picker: accountMenu(page).getByRole("group", { name: "外观" }),
				theme: () => page.evaluate("document.documentElement.dataset.theme"),
			};
		};
		const first = await start();
		await first.picker.getByTitle("夜间", { exact: true }).click();
		await expect.poll(first.theme).toBe("dark");
		await quit(first.started);

		const second = await start();
		expect(second.origin).not.toBe(first.origin);
		await expect(
			second.picker.getByRole("radio", { name: "夜间" }),
		).toBeChecked();
		expect(await second.theme()).toBe("dark");
		await quit(second.started);
	});
});

test("quitting during a run ends the run, and the next start opens the same room with the run cancelled", async () => {
	await withProfile("pupa-desktop-e2e-quit-", async (open) => {
		const first = await open();
		await createDeliveryHere(first.page, "运行到一半就退出");
		const room = new URL(first.page.url()).pathname;
		await addAgentHere(first.page, "Claude Code");
		await send(first.page, "@claude 写个文件");
		await expect(runCard(first.page)).toHaveAttribute("data-state", "running");
		await quit(first);

		const second = await open();
		await second.page.goto(new URL(room, second.page.url()).href);
		const group = runGroup(second.page);
		await expect(group).toHaveAttribute("data-state", "cancelled");
		await expandRunGroup(group);
		await expect(runCard(second.page)).toHaveAttribute(
			"data-state",
			"cancelled",
		);
		await quit(second);
	});
});

test("更改服务地址 rejects a database address, warns on public http, and opens the chosen service", async () => {
	const databaseUrl = await createTestDatabase();
	const server = await startServer({
		dataDir: mkdtempSync(join(tmpdir(), "pupa-desktop-e2e-address-")),
		port: 0,
		runners: scriptedRunners,
		log: createLogger(() => {}),
		mode: {
			kind: "shared",
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
		},
	});
	const profile = createProfile("pupa-desktop-e2e-address-");
	let started: Launched | undefined;
	try {
		started = await launch(profile);
		const page = await pickOffline(started.app);
		const home = new URL(page.url()).origin;
		const dialogReady = started.app.waitForEvent("window");
		await choose(started, dataMenu.changeServer);
		const dialog = await dialogReady;
		const address = dialog.getByLabel("服务地址");

		await address.fill("postgres://pupa:pupa@db/pupa");
		await dialog.getByRole("button", { name: "连接" }).click();
		await expect(dialog.locator("#error")).not.toBeEmpty();
		expect(new URL(page.url()).origin).toBe(home);

		await address.fill("http://203.0.113.10:8787/x");
		await expect(dialog.locator("#warn")).toBeVisible();
		await expect(dialog.locator("#warn")).toContainText("明文 HTTP");

		await address.fill("https://pupa.example.com/room");
		await expect(dialog.locator("#warn")).toBeHidden();

		await address.fill(server.url);
		await dialog.getByRole("button", { name: "连接" }).click();
		const serviceOrigin = new URL(server.url).origin;
		await pageAt(started.app, serviceOrigin);
		expect(await menuItem(started, dataMenu.server)).toEqual({
			checked: true,
			enabled: true,
		});
		expect(
			JSON.parse(readFileSync(join(profile.dir, "data-choice.json"), "utf8")),
		).toEqual({ data: "server", serverUrl: serviceOrigin });
	} finally {
		if (started !== undefined) await close(started);
		await server.close();
		await removeProfile(profile);
	}
});

test("the bundled UI reloads deep links and keeps the service API session separate from this computer on the same host", async () => {
	const seen: string[] = [];
	const outsideApi: string[] = [];
	const versions = new Set<string | string[] | undefined>();
	let sessions = 0;
	let outdated = false;
	const cookie = "pupa_session=from-the-service";
	const probe = createServer((req, res) => {
		seen.push(req.headers.cookie ?? "");
		if (!req.url?.startsWith("/api/")) {
			outsideApi.push(req.url ?? "");
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<!doctype html><title>service-controlled</title>");
			return;
		}
		if (req.url !== paths.session) {
			res.writeHead(404).end();
			return;
		}
		if (outdated) {
			res.writeHead(426, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					error: { code: "client_outdated", message: "Refresh the page." },
				}),
			);
			return;
		}
		if (sessions === 0) {
			res.setHeader("set-cookie", `${cookie}; Path=/; HttpOnly; SameSite=Lax`);
		} else if (!req.headers.cookie?.split("; ").includes(cookie)) {
			res.writeHead(401).end();
			return;
		}
		sessions++;
		versions.add(req.headers[contractHeader]);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({ state: "anonymous", mode: "shared", orgSignup: false }),
		);
	});
	await new Promise<void>((resolve) => {
		probe.listen(0, "127.0.0.1", () => resolve());
	});
	const address = probe.address();
	if (address === null || typeof address === "string") {
		throw new Error("the probe server has no port");
	}
	const serviceOrigin = `http://127.0.0.1:${address.port}`;
	const profile = createProfile("pupa-desktop-e2e-partition-");
	let started: Launched | undefined;
	try {
		started = await launch(profile);
		const { app } = started;
		const page = await pickOffline(app);
		await expect(readyButton(page)).toBeVisible();
		const home = new URL(page.url()).origin;
		let localValue = "";
		await expect
			.poll(async () => {
				localValue = (await windowCookie(app, home)) ?? "";
				return localValue;
			})
			.not.toBe("");
		const dialogReady = app.waitForEvent("window");
		await choose(started, dataMenu.changeServer);
		const dialog = await dialogReady;
		await dialog.getByLabel("服务地址").fill(serviceOrigin);
		await dialog.getByRole("button", { name: "连接" }).click();
		const service = await pageAt(app, serviceOrigin);
		const marker = service.locator('meta[name="pupa-desktop"]');
		await expect(marker).toHaveAttribute("content", "bundled");
		await expect(signInForm(service)).toBeVisible();

		const deepLink = `${serviceOrigin}/d/dlv_0123456789abcdef`;
		await service.goto(deepLink);
		await expect(signInForm(service)).toBeVisible();
		const win = await app.browserWindow(service);
		const beforeReload = sessions;
		const loaded = service.waitForEvent("domcontentloaded");
		await win.evaluate((window) => window.webContents.reloadIgnoringCache());
		await loaded;
		await expect(service).toHaveURL(deepLink);
		await expect(marker).toHaveAttribute("content", "bundled");
		await expect(signInForm(service)).toBeVisible();
		expect(outsideApi).toEqual([]);
		expect(sessions).toBeGreaterThan(beforeReload);
		expect([...versions]).toEqual([versionHeaders("web")[contractHeader]]);
		expect(seen.join("\n")).not.toContain(localValue);
		const servicePartition = sessionPartition({
			data: "server",
			serverUrl: serviceOrigin,
		});
		await expect
			.poll(() => partitionCookie(app, servicePartition, serviceOrigin))
			.toBe("from-the-service");
		expect(
			await partitionCookie(
				app,
				sessionPartition({ data: "this-computer" }),
				home,
			),
		).toBe(localValue);
		expect(await partitionCookie(app, servicePartition, home)).not.toBe(
			localValue,
		);

		// Missing chunks never fall back to the remote server's HTML, even when
		// a newer server has stopped accepting this app's contract version.
		expect(
			await service.evaluate(
				async () => (await fetch("/assets/missing.js")).status,
			),
		).toBe(404);
		outdated = true;
		await service.reload();
		await expect(
			service.getByRole("heading", { name: "需要更新 Pupa 桌面版" }),
		).toBeVisible();
		await expect(service.getByText(/检查更新/)).toBeVisible();
		await expect(service.getByRole("button", { name: "刷新页面" })).toHaveCount(
			0,
		);
		expect(outsideApi).toEqual([]);

		await choose(started, dataMenu.thisComputer);
		const localPage = await pageLeaving(app, serviceOrigin);
		await expectSignedInHere(localPage);
		expect(await windowCookie(app, new URL(localPage.url()).origin)).not.toBe(
			"from-the-service",
		);
	} finally {
		if (started !== undefined) await close(started);
		await new Promise<void>((resolve, reject) => {
			probe.close((error) => (error ? reject(error) : resolve()));
		});
		await removeProfile(profile);
	}
});

test("bundled image redirects and direct uploads cannot share or overwrite service cookies on another port", async () => {
	const stored: {
		method: string | undefined;
		cookie: string | undefined;
		body: string;
	}[] = [];
	const objects = createServer(async (req, res) => {
		let body = "";
		for await (const bytes of req) body += bytes;
		if (req.method !== "OPTIONS")
			stored.push({ method: req.method, cookie: req.headers.cookie, body });
		res.writeHead(200, {
			"access-control-allow-origin": "*",
			"access-control-allow-methods": "PUT",
			"access-control-allow-headers": "*",
			"set-cookie": "pupa_session=external; Path=/; HttpOnly; SameSite=Lax",
		});
		res.end("payload");
	});
	const listen = async (server: ReturnType<typeof createServer>) => {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("missing server port");
		return `http://127.0.0.1:${address.port}`;
	};
	const objectUrl = `${await listen(objects)}/signed`;
	const image = "/api/deliveries/dlv_file/images/img_file";
	let imageHeaders: IncomingHttpHeaders | undefined;
	const service = createServer((req, res) => {
		if (req.url === paths.session) {
			res.writeHead(200, {
				"content-type": "application/json",
				"set-cookie": "pupa_session=own; Path=/; HttpOnly; SameSite=Lax",
			});
			res.end(
				JSON.stringify({
					state: "anonymous",
					mode: "shared",
					orgSignup: false,
				}),
			);
		} else if (req.url === image) {
			imageHeaders = req.headers;
			res.writeHead(302, { location: objectUrl }).end();
		} else res.writeHead(404).end();
	});
	const serverUrl = await listen(service);
	const profile = createProfile("pupa-desktop-e2e-objects-");
	let started: Launched | undefined;
	try {
		writeFileSync(
			join(profile.dir, "data-choice.json"),
			JSON.stringify({ data: "server", serverUrl }),
		);
		started = await launch(profile);
		const page = await pageAt(started.app, serverUrl);
		await expect(signInForm(page)).toBeVisible();
		const result = await page.evaluate(
			async ({ image, objectUrl }) => {
				const preview = await fetch(image);
				const upload = await fetch(objectUrl, {
					method: "PUT",
					body: new File(["image"], "test.png", { type: "image/png" }),
				});
				return [await preview.text(), upload.status];
			},
			{ image, objectUrl },
		);
		expect(result).toEqual(["payload", 200]);
		expect(imageHeaders).toMatchObject({
			...versionHeaders("web"),
			cookie: "pupa_session=own",
		});
		expect(stored).toEqual([
			{ method: "GET", cookie: undefined, body: "" },
			{ method: "PUT", cookie: undefined, body: "image" },
		]);
		expect(await windowCookie(started.app, serverUrl)).toBe("own");
	} finally {
		if (started) await close(started);
		service.close();
		objects.close();
		await removeProfile(profile);
	}
});

test("a leftover DATABASE_URL and no saved choice asks once, and cancelling stays on this computer", async () => {
	const profile = createProfile("pupa-desktop-e2e-legacy-url-");
	const started = await launch(
		profile,
		"postgres://pupa:pupa@127.0.0.1:5432/pupa",
	);
	try {
		const dialog = await started.app.firstWindow();
		await expect(dialog.getByLabel("服务地址")).toBeVisible();
		const opened = started.app.waitForEvent("window");
		await dialog.getByRole("button", { name: "取消" }).click();
		const page = await opened;
		await expect(readyButton(page)).toBeVisible();
		expect(started.child.exitCode).toBe(null);
		expect(
			JSON.parse(readFileSync(join(profile.dir, "data-choice.json"), "utf8")),
		).toEqual({ data: "this-computer" });
		await close(started);
		const again = await launch(
			profile,
			"postgres://pupa:pupa@127.0.0.1:5432/pupa",
		);
		try {
			const next = await again.app.firstWindow();
			await expect(readyButton(next)).toBeVisible();
			expect(again.app.windows()).toHaveLength(1);
		} finally {
			await close(again);
		}
	} finally {
		if (started.child.exitCode === null) await close(started);
		await removeProfile(profile);
	}
});

test("a database choice that also saved a service address asks with that address filled in", async () => {
	const profile = createProfile("pupa-desktop-e2e-legacy-cached-");
	const cached = "https://pupa.example.com";
	writeFileSync(
		join(profile.dir, "data-choice.json"),
		`${JSON.stringify({ data: "database", serverUrl: cached })}\n`,
	);
	const started = await launch(profile);
	try {
		const dialog = await started.app.firstWindow();
		await expect(dialog.getByLabel("服务地址")).toHaveValue(cached);
		const opened = started.app.waitForEvent("window");
		await dialog.getByRole("button", { name: "取消" }).click();
		const page = await opened;
		await expect(readyButton(page)).toBeVisible();
		expect(new URL(page.url()).origin).not.toBe(cached);
		expect(
			JSON.parse(readFileSync(join(profile.dir, "data-choice.json"), "utf8")),
		).toEqual({ data: "this-computer", serverUrl: cached });
		await close(started);
		const again = await launch(profile);
		try {
			const next = await again.app.firstWindow();
			await expect(readyButton(next)).toBeVisible();
			expect(again.app.windows()).toHaveLength(1);
			expect(new URL(next.url()).origin).not.toBe(cached);
		} finally {
			await close(again);
		}
	} finally {
		if (started.child.exitCode === null) await close(started);
		await removeProfile(profile);
	}
});

test("a remembered database choice asks once, and cancelling stays on this computer", async () => {
	const profile = createProfile("pupa-desktop-e2e-legacy-");
	writeFileSync(
		join(profile.dir, "data-choice.json"),
		`${JSON.stringify({ data: "database" })}\n`,
	);
	const started = await launch(profile);
	try {
		const dialog = await started.app.firstWindow();
		await expect(dialog.getByLabel("服务地址")).toBeVisible();
		const opened = started.app.waitForEvent("window");
		await dialog.getByRole("button", { name: "取消" }).click();
		const page = await opened;
		await expect(readyButton(page)).toBeVisible();
		expect(started.child.exitCode).toBe(null);
		expect(
			JSON.parse(readFileSync(join(profile.dir, "data-choice.json"), "utf8")),
		).toEqual({ data: "this-computer" });
		await close(started);
		const again = await launch(profile);
		try {
			const next = await again.app.firstWindow();
			await expect(readyButton(next)).toBeVisible();
			expect(again.app.windows()).toHaveLength(1);
		} finally {
			await close(again);
		}
	} finally {
		if (started.child.exitCode === null) await close(started);
		await removeProfile(profile);
	}
});

// An administrator and a delivery on a Pupa service this desktop opens by address.
const admin = { email: "desk@example.com", displayName: "Desk Admin" };
const earlierTitle = "以前的交付";

const signInForm = (page: Page) =>
	page.getByRole("region", { name: "登录 Pupa" });

const signInAsAdmin = async (page: Page) => {
	await expect(signInForm(page)).toBeVisible();
	await expect(page.getByLabel("设置码")).toHaveCount(0);
	await page.getByLabel("邮箱").fill(admin.email);
	await page.getByLabel("密码", { exact: true }).fill(e2e.password);
	await page.getByRole("button", { name: "登录" }).click();
	await expect(page.getByRole("region", { name: "当前账号" })).toContainText(
		admin.displayName,
	);
};

const earlierDelivery = (page: Page) =>
	page.getByRole("navigation", { name: "交付" }).getByText(earlierTitle);

test("signing out of a service takes this computer offline and drops pupa_session", async () => {
	const databaseUrl = await createTestDatabase();
	const server = await startServer({
		dataDir: mkdtempSync(join(tmpdir(), "pupa-desktop-e2e-signout-")),
		port: 0,
		runners: scriptedRunners,
		web: { root: fileURLToPath(new URL("../dist/web", import.meta.url)) },
		log: createLogger(() => {}),
		mode: {
			kind: "shared",
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
		},
	});
	const created = await fetch(new URL(paths.setup, server.url), {
		method: "POST",
		headers: {
			...versionHeaders("web"),
			"content-type": "application/json",
		},
		body: JSON.stringify({ ...admin, password: e2e.password }),
	});
	expect(created.status).toBe(201);
	const adminCookie = created.headers.get("set-cookie")?.split(";")[0] ?? "";
	const profile = createProfile("pupa-desktop-e2e-signout-");
	let started: Launched | undefined;
	try {
		started = await launch(profile);
		const { app } = started;
		const home = await pickOffline(app);
		await expect(readyButton(home)).toBeVisible();
		const dialogReady = app.waitForEvent("window");
		await choose(started, dataMenu.changeServer);
		const dialog = await dialogReady;
		await dialog.getByLabel("服务地址").fill(server.url);
		await dialog.getByRole("button", { name: "连接" }).click();
		const serviceOrigin = new URL(server.url).origin;
		const page = await pageAt(app, serviceOrigin);
		await signInAsAdmin(page);
		const machines = await openMachinesDialog(page);
		await expect(
			machines
				.getByRole("listitem")
				.filter({ hasText: computerName })
				.getByText("在线"),
		).toBeVisible();
		await machines.getByRole("button", { name: "完成" }).click();

		await openAccountMenu(page);
		await accountMenu(page).getByRole("button", { name: "退出登录" }).click();
		await expect(signInForm(page)).toBeVisible();
		const partition = sessionPartition({
			data: "server",
			serverUrl: serviceOrigin,
		});
		await expect
			.poll(() => partitionCookie(app, partition, serviceOrigin))
			.toBeUndefined();
		await expect
			.poll(async () => {
				const response = await fetch(new URL(paths.machines, server.url), {
					headers: { ...versionHeaders("web"), cookie: adminCookie },
				});
				const body = (await response.json()) as {
					machines: { name: string; online: boolean }[];
				};
				return (
					body.machines.find((machine) => machine.name === computerName)
						?.online ?? false
				);
			})
			.toBe(false);
	} finally {
		if (started !== undefined) await close(started);
		await server.close();
		await removeProfile(profile);
	}
});

test("联网 opens https://pupa.neosober.tech and the next launch does not ask", async () => {
	const profile = createProfile("pupa-desktop-e2e-online-");
	const started = await launch(profile);
	try {
		const picker = await started.app.firstWindow();
		await expect(picker.getByRole("button", { name: "本地" })).toBeVisible();
		await expect(picker.getByRole("button", { name: "联网" })).toBeVisible();
		await expect(picker.getByText("选择模式")).toHaveCount(0);
		await expect(picker.getByLabel("服务地址")).toHaveCount(0);
		const opened = started.app.waitForEvent("window");
		await picker.getByRole("button", { name: "联网" }).click();
		const page = await opened;
		await expect
			.poll(() => openedServerUrl(started.app))
			.toBe("https://pupa.neosober.tech/");
		await expect(page.getByLabel("服务地址")).toHaveCount(0);
		expect(
			JSON.parse(readFileSync(join(profile.dir, "data-choice.json"), "utf8")),
		).toEqual({ data: "server", serverUrl: "https://pupa.neosober.tech" });
		await close(started);
		const again = await launch(profile);
		try {
			const next = await again.app.firstWindow();
			await expect
				.poll(() => openedServerUrl(again.app))
				.toBe("https://pupa.neosober.tech/");
			await expect(next.getByRole("button", { name: "本地" })).toHaveCount(0);
			expect(again.app.windows()).toHaveLength(1);
		} finally {
			await close(again);
		}
	} finally {
		if (started.child.exitCode === null) await close(started);
		await removeProfile(profile);
	}
});

test("closing 选择模式 without a choice stays on this computer and asks again", async () => {
	const profile = createProfile("pupa-desktop-e2e-dismiss-");
	const started = await launch(profile);
	try {
		const picker = await started.app.firstWindow();
		await expect(picker.getByRole("button", { name: "本地" })).toBeVisible();
		const opened = started.app.waitForEvent("window");
		await picker.close();
		const page = await opened;
		await expect(readyButton(page)).toBeVisible();
		expect(new URL(page.url()).hostname).toBe("127.0.0.1");
		expect(existsSync(join(profile.dir, "data-choice.json"))).toBe(false);
		expect(started.child.exitCode).toBe(null);
		await close(started);
		const again = await launch(profile);
		try {
			const next = await again.app.firstWindow();
			await expect(next.getByRole("button", { name: "本地" })).toBeVisible();
			await expect(next.getByRole("button", { name: "联网" })).toBeVisible();
			const exited = once(again.child, "exit");
			await again.app
				.evaluate(({ app }) => {
					app.quit();
				})
				.catch(() => {});
			expect(await exited).toEqual([0, null]);
		} finally {
			if (again.child.exitCode === null) again.child.kill("SIGKILL");
		}
	} finally {
		if (started.child.exitCode === null) await close(started);
		await removeProfile(profile);
	}
});

test("an existing local database and no saved choice opens this computer", async () => {
	const profile = createProfile("pupa-desktop-e2e-upgrade-");
	const started = await launch(profile);
	try {
		const page = await pickOffline(started.app);
		await expect(readyButton(page)).toBeVisible();
		expect(existsSync(join(profile.dir, "data", "pupa.sqlite"))).toBe(true);
		await close(started);
		unlinkSync(join(profile.dir, "data-choice.json"));
		const again = await launch(profile);
		try {
			const next = await again.app.firstWindow();
			await expect(readyButton(next)).toBeVisible();
			await expect(next.getByRole("button", { name: "本地" })).toHaveCount(0);
			expect(existsSync(join(profile.dir, "data-choice.json"))).toBe(false);
		} finally {
			await close(again);
		}
	} finally {
		if (started.child.exitCode === null) await close(started);
		await removeProfile(profile);
	}
});

test("连接到服务 with no saved address opens https://pupa.neosober.tech without the address dialog", async () => {
	const profile = createProfile("pupa-desktop-e2e-connect-");
	const started = await launch(profile);
	try {
		await pickOffline(started.app);
		const opened = started.app.waitForEvent("window");
		await choose(started, dataMenu.server);
		const page = await opened;
		await expect
			.poll(() => openedServerUrl(started.app))
			.toBe("https://pupa.neosober.tech/");
		await expect(page.getByLabel("服务地址")).toHaveCount(0);
		const titles = await started.app.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows()
				.filter((win) => !win.isDestroyed())
				.map((win) => win.getTitle()),
		);
		expect(titles).not.toContain("连接到服务");
	} finally {
		await close(started);
		await removeProfile(profile);
	}
});

test("更改服务地址 is available before a service is saved and starts from https://pupa.neosober.tech", async () => {
	const profile = createProfile("pupa-desktop-e2e-change-");
	const started = await launch(profile);
	try {
		const page = await pickOffline(started.app);
		await expect(readyButton(page)).toBeVisible();
		expect(await menuItem(started, dataMenu.changeServer)).toEqual({
			checked: false,
			enabled: true,
		});
		const dialogReady = started.app.waitForEvent("window");
		await choose(started, dataMenu.changeServer);
		const dialog = await dialogReady;
		await expect(dialog.getByLabel("服务地址")).toHaveValue(
			"https://pupa.neosober.tech",
		);
	} finally {
		await close(started);
		await removeProfile(profile);
	}
});

test.describe("a service address", () => {
	test.describe.configure({ mode: "serial" });

	let profile: Profile;
	let serverUrl: string;
	let closeServer: (() => Promise<void>) | undefined;
	const launched: Launched[] = [];
	const open = async () => {
		const started = await launch(profile);
		launched.push(started);
		return { ...started, page: await started.app.firstWindow() };
	};

	test.beforeAll(async () => {
		const databaseUrl = await createTestDatabase();
		const server = await startServer({
			dataDir: mkdtempSync(join(tmpdir(), "pupa-desktop-e2e-service-")),
			port: 0,
			runners: scriptedRunners,
			web: {
				root: fileURLToPath(new URL("../dist/web", import.meta.url)),
			},
			log: createLogger(() => {}),
			mode: {
				kind: "shared",
				databaseUrl,
				host: "127.0.0.1",
				publicUrl: undefined,
			},
		});
		serverUrl = server.url;
		closeServer = server.close;
		const created = await fetch(new URL(paths.setup, server.url), {
			method: "POST",
			headers: {
				...versionHeaders("web"),
				"content-type": "application/json",
			},
			body: JSON.stringify({ ...admin, password: e2e.password }),
		});
		expect(created.status).toBe(201);
		const cookie = created.headers.get("set-cookie")?.split(";")[0] ?? "";
		const delivery = await fetch(new URL(paths.deliveries, server.url), {
			method: "POST",
			headers: {
				...versionHeaders("web"),
				"content-type": "application/json",
				cookie,
			},
			body: JSON.stringify({ title: earlierTitle }),
		});
		expect(delivery.status).toBe(201);
		profile = createProfile("pupa-desktop-e2e-service-");
		writeFileSync(
			join(profile.dir, "data-choice.json"),
			`${JSON.stringify({ data: "server", serverUrl })}\n`,
		);
	});

	test.afterAll(async () => {
		for (const started of launched) await close(started);
		await closeServer?.();
		if (profile !== undefined) await removeProfile(profile);
	});

	test("a saved service address opens that service, not a database in this app", async () => {
		const started = await open();
		const { page } = started;
		expect(new URL(page.url()).origin).toBe(new URL(serverUrl).origin);
		expect(await menuItem(started, dataMenu.server)).toEqual({
			checked: true,
			enabled: true,
		});
		await signInAsAdmin(page);
		await expect(earlierDelivery(page)).toBeVisible();

		await openAccountMenu(page);
		await expect(
			accountMenu(page).getByRole("button", { name: "退出登录" }),
		).toBeVisible();
		await page.keyboard.press("Escape");
		const machines = await openMachinesDialog(page);
		await expect(
			machines
				.getByRole("listitem")
				.filter({ hasText: computerName })
				.getByText("在线"),
		).toBeVisible();
		await machines.getByRole("button", { name: "完成" }).click();

		const pageOrigin = new URL(page.url()).origin;
		const value = await windowCookie(started.app, pageOrigin);
		const cookie = value === undefined ? "" : `pupa_session=${value}`;
		const api = await request.newContext({
			baseURL: pageOrigin,
			extraHTTPHeaders: { ...versionHeaders("web"), cookie },
		});
		const room = await createRoomWithAgent(api, "桌面里的交付");
		await api.dispose();
		await page.goto(`${pageOrigin}/d/${room.id}`);
		await send(page, "@claude 写个文件");
		await expect(
			timeline(page).locator('article[data-author="agent"]'),
		).toContainText("hello.txt");
		await quit(started);
	});

	test("switching between this computer and the service works, and the app remembers the pick", async () => {
		const first = await open();
		await expect(earlierDelivery(first.page)).toBeVisible();
		const serviceOrigin = new URL(first.page.url()).origin;

		await choose(first, dataMenu.thisComputer);
		const localPage = await pageLeaving(first.app, serviceOrigin);
		await expectSignedInHere(localPage);
		expect(new URL(localPage.url()).origin).not.toBe(serviceOrigin);
		await expect(earlierDelivery(localPage)).toHaveCount(0);
		expect(await menuItem(first, dataMenu.thisComputer)).toEqual({
			checked: true,
			enabled: true,
		});
		await createDeliveryHere(localPage, "只在这台电脑上");
		await quit(first);

		const second = await open();
		await expectSignedInHere(second.page);
		await expect(
			second.page
				.getByRole("navigation", { name: "交付" })
				.getByText("只在这台电脑上"),
		).toBeVisible();
		await expect(earlierDelivery(second.page)).toHaveCount(0);

		const here = new URL(second.page.url()).origin;
		await choose(second, dataMenu.server);
		const servicePage = await pageLeaving(second.app, here);
		await expect(earlierDelivery(servicePage)).toBeVisible();
		expect((await menuItem(second, dataMenu.server)).checked).toBe(true);
		await quit(second);

		const third = await open();
		expect((await menuItem(third, dataMenu.server)).checked).toBe(true);
		await expect(earlierDelivery(third.page)).toBeVisible();
		await quit(third);
	});
});

test("background update check stages a signed release and Pupa -> 重启以更新 swaps the bundle on exit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-desktop-e2e-update-"));
	const profile = createProfile("pupa-desktop-e2e-update-profile-");
	const arch = ReleaseArch.parse(process.arch);
	const archiveName = releaseArchiveName("0.2.0", arch);

	const writeBundle = (bundlePath: string, version: string) => {
		const contents = join(bundlePath, "Contents");
		const macOs = join(contents, "MacOS");
		const resources = join(contents, "Resources");
		mkdirSync(macOs, { recursive: true });
		mkdirSync(resources, { recursive: true });
		writeFileSync(
			join(macOs, desktopIdentity.executable),
			`#!/bin/sh\necho "${version}"\n`,
			{ mode: 0o755 },
		);
		writeFileSync(join(resources, "version.txt"), version);
		writeFileSync(
			join(contents, "Info.plist"),
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
				'<plist version="1.0"><dict></dict></plist>',
			].join("\n"),
		);
		for (const [key, value] of Object.entries(bundleInfo(version))) {
			execFileSync("plutil", [
				"-replace",
				key,
				"-string",
				value,
				join(contents, "Info.plist"),
			]);
		}
		execFileSync("codesign", ["--force", "--deep", "--sign", "-", bundlePath]);
	};

	const appsDir = join(dir, "Applications");
	const targetBundle = join(appsDir, "Pupa.app");
	writeBundle(targetBundle, "0.1.5");

	const releaseBuildDir = join(dir, "release-build");
	const releaseBundle = join(releaseBuildDir, "Pupa.app");
	writeBundle(releaseBundle, "0.2.0");
	const zipPath = join(releaseBuildDir, archiveName);
	execFileSync(
		"ditto",
		["-c", "-k", "--sequesterRsrc", "--keepParent", "Pupa.app", zipPath],
		{ cwd: releaseBuildDir },
	);
	const zipBytes = readFileSync(zipPath);
	const zipSha256 = createHash("sha256").update(zipBytes).digest("hex");
	const manifest: ReleaseManifest = {
		version: "0.2.0",
		assets: {
			[`darwin-${arch}`]: {
				name: archiveName,
				sha256: zipSha256,
				size: zipBytes.length,
			},
		},
	};
	const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);

	const binDir = join(dir, "bin");
	const openedPath = join(dir, "opened.txt");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "open"),
		`#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(openedPath)}\n`,
		{ mode: 0o755 },
	);

	let serverOrigin = "";
	const releaseServer = createServer((req, res) => {
		if (req.url === "/releases/latest") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					tag_name: "v0.2.0",
					draft: false,
					assets: [
						{
							name: releaseManifestName,
							url: `${serverOrigin}/assets/manifest`,
							browser_download_url: `${serverOrigin}/download/manifest`,
							size: manifestBytes.length,
						},
						{
							name: archiveName,
							url: `${serverOrigin}/assets/zip`,
							browser_download_url: `${serverOrigin}/download/zip`,
							size: zipBytes.length,
							digest: `sha256:${zipSha256}`,
						},
					],
				}),
			);
			return;
		}
		if (req.url === "/download/manifest") {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(manifestBytes);
			return;
		}
		if (req.url === "/download/zip") {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(zipBytes);
			return;
		}
		res.writeHead(404).end();
	});
	await new Promise<void>((resolve) => {
		releaseServer.listen(0, "127.0.0.1", () => resolve());
	});
	const address = releaseServer.address();
	if (address === null || typeof address === "string") {
		throw new Error("release server has no port");
	}
	serverOrigin = `http://127.0.0.1:${address.port}`;

	let started: Launched | undefined;
	try {
		const app = await _electron.launch({
			args: launchArgs(profile),
			colorScheme: null,
			env: {
				...launchEnv(),
				PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				PUPA_E2E_UPDATE_BUNDLE: targetBundle,
				PUPA_UPDATE_URL: `${serverOrigin}/releases/latest`,
			},
		});
		started = { app, child: app.process() };
		const page = await pickOffline(app);
		await expectSignedInHere(page);

		const updateLabel = () =>
			app.evaluate(({ Menu }, id) => {
				const item = Menu.getApplicationMenu()?.getMenuItemById(id);
				return item ? { label: item.label, enabled: item.enabled } : undefined;
			}, updateMenuId);

		await expect.poll(updateLabel).toEqual({
			label: "重启以更新到 v0.2.0",
			enabled: true,
		});

		const exited = once(started.child, "exit");
		await choose(started, updateMenuId);
		expect(await exited).toEqual([0, null]);

		await expect
			.poll(() => {
				try {
					return readFileSync(
						join(targetBundle, "Contents", "Resources", "version.txt"),
						"utf8",
					);
				} catch {
					return "";
				}
			})
			.toBe("0.2.0");
		await expect
			.poll(() =>
				existsSync(openedPath) ? readFileSync(openedPath, "utf8") : "",
			)
			.toBe(realpathSync(targetBundle));
	} finally {
		if (started !== undefined) await close(started);
		await new Promise<void>((resolve) => releaseServer.close(() => resolve()));
		await removeProfile(profile);
		await rm(dir, { recursive: true, force: true, maxRetries: 25 });
	}
});

test("sandbox preload preserves isolation, writes exact 16 KB UTF-8 via IPC, rejects oversized payloads, and copies redacted diagnostics from Account and Pupa menus", async () => {
	await window.goto(origin);
	await expectSignedInHere(window);

	const sandboxCheck = z
		.object({
			hasProcess: z.boolean(),
			hasRequire: z.boolean(),
			hasWriteClipboard: z.boolean(),
			hasGetDesktopDiag: z.boolean(),
			browserClipboardRejected: z.boolean(),
		})
		.parse(
			await window.evaluate(`(async () => {
				const bridge = window.pupaDesktopDiag;
				let browserClipboardRejected = false;
				try {
					await navigator.clipboard.writeText("denied-by-sandbox");
				} catch {
					browserClipboardRejected = true;
				}
				return {
					hasProcess: window.process !== undefined,
					hasRequire: window.require !== undefined,
					hasWriteClipboard: typeof bridge?.writeClipboardText === "function",
					hasGetDesktopDiag:
						typeof bridge?.getDesktopDiagnostics === "function",
					browserClipboardRejected,
				};
			})()`),
		);
	expect(sandboxCheck).toEqual({
		hasProcess: false,
		hasRequire: false,
		hasWriteClipboard: true,
		hasGetDesktopDiag: true,
		browserClipboardRejected: true,
	});

	const clearClipboard = () =>
		desktop.app.evaluate(({ clipboard }) => {
			clipboard.writeText("");
		});
	const readClipboard = () =>
		desktop.app.evaluate(({ clipboard }) => clipboard.readText());

	const head = "=== PUPA DIAGNOSTIC REPORT v1 ===\n中文沙箱多行剪贴板校验\n";
	const row = "event=desktop.e2e 详情=多行UTF8 0123456789\n";
	let payload16k = head;
	while (
		Buffer.byteLength(payload16k, "utf8") + Buffer.byteLength(row, "utf8") <=
		16_384
	) {
		payload16k += row;
	}
	payload16k += "z".repeat(16_384 - Buffer.byteLength(payload16k, "utf8"));
	expect(Buffer.byteLength(payload16k, "utf8")).toBe(16_384);
	const expectedSha256 = createHash("sha256").update(payload16k).digest("hex");

	await clearClipboard();
	const writeOk = await window.evaluate(async (text) => {
		const bridge = (
			window as unknown as {
				pupaDesktopDiag: {
					writeClipboardText: (
						value: string,
					) => Promise<{ ok: boolean; bytes?: number; reason?: string }>;
				};
			}
		).pupaDesktopDiag;
		return bridge.writeClipboardText(text);
	}, payload16k);
	expect(writeOk).toEqual({ ok: true, bytes: 16_384 });
	const roundTripped = await readClipboard();
	expect(Buffer.byteLength(roundTripped, "utf8")).toBe(16_384);
	expect(createHash("sha256").update(roundTripped).digest("hex")).toBe(
		expectedSha256,
	);

	const oversizedResult = await window.evaluate(async () => {
		const bridge = (
			window as unknown as {
				pupaDesktopDiag: {
					writeClipboardText: (
						value: string,
					) => Promise<{ ok: boolean; bytes?: number; reason?: string }>;
				};
			}
		).pupaDesktopDiag;
		return bridge.writeClipboardText("x".repeat(65_537));
	});
	expect(oversizedResult).toEqual({ ok: false, reason: "payload_too_large" });
	expect(await readClipboard()).toBe(payload16k);

	const machinesDialog = await openMachinesDialog(window);
	await clearClipboard();
	const dialogWriteOk = await window.evaluate(async (text) => {
		const bridge = (
			window as unknown as {
				pupaDesktopDiag: {
					writeClipboardText: (
						value: string,
					) => Promise<{ ok: boolean; bytes?: number; reason?: string }>;
				};
			}
		).pupaDesktopDiag;
		return bridge.writeClipboardText(text);
	}, payload16k);
	expect(dialogWriteOk).toEqual({ ok: true, bytes: 16_384 });
	expect(
		createHash("sha256")
			.update(await readClipboard())
			.digest("hex"),
	).toBe(expectedSha256);
	await machinesDialog.getByRole("button", { name: "完成" }).click();
	await expect(machinesDialog).toBeHidden();

	await clearClipboard();
	await openAccountMenu(window);
	const copyBtn = accountMenu(window).locator('button[data-diag-copy="menu"]');
	await expect(copyBtn).toBeVisible();
	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");
	await window.keyboard.press("Escape");

	const accountReport = await readClipboard();
	expect(accountReport).toContain("=== PUPA DIAGNOSTIC REPORT v1 ===");
	expect(Buffer.byteLength(accountReport, "utf8")).toBeLessThanOrEqual(16_384);
	expect(findLeakedSecrets(accountReport)).toEqual([]);
	expect(accountReport).toContain("[slice:desktop]");
	expect(accountReport).toContain("shellEnvMode:");
	expect(accountReport).toContain("pathEntries:");

	await clearClipboard();
	expect(await menuItem(desktop, copyDiagnosticsMenuId)).toEqual({
		checked: false,
		enabled: true,
	});
	await choose(desktop, copyDiagnosticsMenuId);
	await expect
		.poll(readClipboard)
		.toContain("=== PUPA DIAGNOSTIC REPORT v1 ===");
	const menuReport = await readClipboard();
	expect(Buffer.byteLength(menuReport, "utf8")).toBeLessThanOrEqual(16_384);
	expect(findLeakedSecrets(menuReport)).toEqual([]);
	expect(menuReport).toContain("surface: desktop-local");
	expect(menuReport).toContain("[slice:desktop PRIMARY]");
	expect(menuReport).toContain("shellEnvMode:");
	expect(menuReport).toContain("pathEntries:");

	const snapshotPair = z
		.object({
			routineIncluded: z.boolean(),
			severeIncluded: z.boolean(),
			severeTailLines: z.number().int().positive(),
			severeTailText: z.string(),
		})
		.parse(
			await window.evaluate(`(async () => {
				const bridge = window.pupaDesktopDiag;
				const routine = await bridge.getDesktopDiagnostics({
					faultKind: "http",
					httpStatus: 400,
				});
				const severe = await bridge.getDesktopDiagnostics({
					faultKind: "http",
					httpStatus: 503,
				});
				const tail = Array.isArray(severe?.logTail) ? severe.logTail : [];
				return {
					routineIncluded: Boolean(routine?.logTailIncluded),
					severeIncluded: Boolean(severe?.logTailIncluded),
					severeTailLines: tail.length,
					severeTailText: tail.join("\\n"),
				};
			})()`),
		);
	expect(snapshotPair.routineIncluded).toBe(false);
	expect(snapshotPair.severeIncluded).toBe(true);
	expect(findLeakedSecrets(snapshotPair.severeTailText)).toEqual([]);
});
