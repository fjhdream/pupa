import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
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
import type { DeliveryId } from "../packages/contract/src/ids.ts";
import {
	contractHeader,
	versionHeaders,
} from "../packages/contract/src/version.ts";
import { MachineList, paths } from "../packages/contract/src/web-api.ts";
import { bundleInfo, desktopIdentity } from "../src/desktop/identity.ts";
import {
	changeServerMenuId,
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
import {
	createFakeServiceManager,
	signedInClaude,
} from "../src/machine/fake-service-manager.ts";
import { createLogger } from "../src/runtime/log.ts";
import { startServer } from "../src/server/start.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../src/server/test-postgres.ts";
import { accountMenu, openAccountMenu, openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import { createRoomWithAgent, roomTitle, send, timeline } from "./room.ts";
import { scriptedRunners } from "./runners.ts";

type Profile = { dir: string };
type Launched = { app: ElectronApplication; child: ChildProcess };

const computerName = hostname().trim().slice(0, 60) || "这台电脑";
const admin = { email: "desk@example.com", displayName: "Desk Admin" };
const earlierTitle = "以前的交付";

let desktop: Launched;
let window: Page;
let origin: string;
let shared: Profile;
let sharedServerClose: (() => Promise<void>) | undefined;
const ambientPort = "45123";

test.skip(process.platform !== "darwin", "The desktop app is a macOS app.");

const createProfile = (
	prefix: string,
	language: "zh-CN" | "system" = "zh-CN",
): Profile => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	if (language !== "system") writeFileSync(join(dir, "language"), language);
	return { dir };
};

const removeProfile = (profile: Profile) =>
	rm(profile.dir, { recursive: true, force: true, maxRetries: 25 });

const launchArgs = (profile: Profile) => [
	"e2e/desktop-main.ts",
	`--user-data-dir=${profile.dir}`,
];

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
	env: Record<string, string> = {},
): Promise<Launched> => {
	const app = await _electron.launch({
		args: launchArgs(profile),
		colorScheme: null,
		env: {
			...launchEnv(),
			...(databaseUrl === undefined ? {} : { DATABASE_URL: databaseUrl }),
			...env,
		},
	});
	return { app, child: app.process() };
};

const writeServerChoice = (profile: Profile, serverUrl: string) => {
	writeFileSync(
		join(profile.dir, "data-choice.json"),
		`${JSON.stringify({ serverUrl })}\n`,
	);
};

const readyButton = (page: Page) =>
	page.getByRole("complementary").getByRole("button", { name: "新建交付" });

const deliveryIdOf = (page: Page) => {
	const id = /\/d\/([^/?#]+)/.exec(page.url())?.[1];
	if (id === undefined) throw new Error(`${page.url()} is not a room.`);
	return id as DeliveryId;
};

const createDeliveryHere = async (page: Page, title: string) => {
	await readyButton(page).click();
	const dialog = page.getByRole("dialog", { name: "新建交付" });
	await dialog.getByLabel("标题").fill(title);
	await dialog.getByRole("button", { name: "创建交付" }).click();
	await expect(roomTitle(page, title)).toBeVisible();
	return deliveryIdOf(page);
};

const signInForm = (page: Page) => page.getByRole("region", { name: "登录" });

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
		const candidate = new URL(page.url()).origin;
		return candidate.startsWith("http") ? candidate : undefined;
	} catch {
		return undefined;
	}
};

const pageAt = async (app: ElectronApplication, targetOrigin: string) => {
	let found: Page | undefined;
	await expect
		.poll(() => {
			found = app
				.windows()
				.find((page) => !page.isClosed() && httpOrigin(page) === targetOrigin);
			return found !== undefined;
		})
		.toBe(true);
	if (found === undefined) throw new Error(`no window at ${targetOrigin}`);
	return found;
};

const partitionCookie = (
	app: ElectronApplication,
	partition: string,
	targetOrigin: string,
) =>
	app.evaluate(
		async ({ session }, { partition, origin: urlOrigin }) => {
			const found = await session.fromPartition(partition).cookies.get({
				url: `${urlOrigin}/`,
				name: "pupa_session",
			});
			return found[0]?.value;
		},
		{ partition, origin: targetOrigin },
	);

const windowCookie = (app: ElectronApplication, targetOrigin: string) =>
	app.evaluate(async ({ BrowserWindow }, urlOrigin) => {
		const win = BrowserWindow.getAllWindows().find((candidate) => {
			if (candidate.isDestroyed() || candidate.isModal()) return false;
			try {
				return new URL(candidate.webContents.getURL()).origin === urlOrigin;
			} catch {
				return false;
			}
		});
		const found = await win?.webContents.session.cookies.get({
			url: `${urlOrigin}/`,
			name: "pupa_session",
		});
		return found?.[0]?.value;
	}, targetOrigin);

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

const startTestService = async (prefix: string) => {
	const databaseUrl = await createTestDatabase();
	const server = await startServer({
		dataDir: mkdtempSync(join(tmpdir(), prefix)),
		port: 0,
		runners: scriptedRunners,
		web: { root: fileURLToPath(new URL("../dist/web", import.meta.url)) },
		log: createLogger(() => {}),
		databaseUrl,
		host: "127.0.0.1",
		publicUrl: undefined,
	});
	const created = await fetch(new URL(paths.signup, server.url), {
		method: "POST",
		headers: {
			...versionHeaders("web"),
			"content-type": "application/json",
		},
		body: JSON.stringify({
			...admin,
			password: e2e.password,
			orgName: "Desk Team",
		}),
	});
	expect(created.status).toBe(201);
	const cookie = created.headers.get("set-cookie")?.split(";")[0] ?? "";
	return { server, cookie };
};

test.beforeAll(async () => {
	const { server } = await startTestService("pupa-desktop-e2e-shared-");
	sharedServerClose = server.close;
	origin = new URL(server.url).origin;
	shared = createProfile("pupa-desktop-e2e-");
	writeServerChoice(shared, origin);
	desktop = await launch(shared);
	window = await pageAt(desktop.app, origin);
	await signInAsAdmin(window);
});

test.afterAll(async () => {
	if (desktop !== undefined) await close(desktop);
	await sharedServerClose?.();
	if (shared !== undefined) await removeProfile(shared);
	await stopTestPostgres();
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
		await expect(list).toHaveCSS("transform", "none");
		const closeButton = list.getByRole("button", { name: "关闭交付列表" });
		await expect(closeButton).toBeVisible();
		const bar = await readTitleBar(window);
		expect(bar.covered.join("\n")).not.toContain("nav-close");
		await closeButton.click();
		await expect(list).toBeHidden();
		await expect(window.locator(".app")).toHaveAttribute("data-nav", "closed");
	} finally {
		await setContentWidth(1280);
	}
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
		// The loading page has a button of its own, which the room replaces.
		await expect(window.getByText("正在载入交付…")).toBeHidden();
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

test("closing the window keeps the app running, and activating it opens the window again", async () => {
	await closeWindow();
	const reopened = desktop.app.waitForEvent("window");
	await desktop.app.evaluate(({ app }) => {
		app.emit("activate");
	});
	window = await reopened;
	await expect(readyButton(window)).toBeVisible();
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
	await expect(readyButton(window)).toBeVisible();
	expect(new URL(window.url()).origin).toBe(origin);
});

test("language follows the system until selected and survives a restart before sign-in", async () => {
	const profile = createProfile("pupa-desktop-e2e-language-", "system");
	writeServerChoice(profile, origin);
	let started = await launch(profile);
	try {
		const first = await pageAt(started.app, origin);
		const picker = first.getByRole("combobox", { name: /^(语言|Language)$/ });
		await expect(picker).toHaveValue("system");
		await picker.selectOption("en");
		await first.evaluate('window.pupaLanguage.set("fr")');
		await expect(first.getByRole("region", { name: "Sign in" })).toBeVisible();
		expect((await menuItem(started, "language-en")).checked).toBe(true);
		await close(started);
		started = await launch(profile);
		const page = await pageAt(started.app, origin);
		await expect(page.getByRole("combobox", { name: "Language" })).toHaveValue(
			"en",
		);
		await page.getByLabel("Email", { exact: true }).fill(admin.email);
		await choose(started, "language-zh-CN");
		await expect(page.getByLabel("邮箱")).toHaveValue(admin.email);
		await signInAsAdmin(page);
		await createDeliveryHere(page, "关闭");
		const field = page.getByRole("textbox", { name: "消息" });
		await field.fill("关闭");
		const url = page.url();
		const cookie = await windowCookie(started.app, origin);
		expect(cookie).toBeTruthy();
		await choose(started, "language-en");
		await expect(page.locator("html")).toHaveAttribute("lang", "en");
		const draft = page.getByRole("textbox", { name: "Message", exact: true });
		await expect(draft).toBeFocused();
		await expect(draft).toHaveValue("关闭");
		await expect(roomTitle(page, "关闭")).toBeVisible();
		await expect(page).toHaveURL(url);
		expect(await windowCookie(started.app, origin)).toEqual(cookie);
		await page
			.getByRole("region", { name: "Current account" })
			.getByRole("button", { name: admin.displayName })
			.click();
		await page
			.getByRole("combobox", { name: "Language" })
			.selectOption("zh-CN");
		await expect(page.getByRole("combobox", { name: "语言" })).toHaveValue(
			"zh-CN",
		);
		expect((await menuItem(started, "language-zh-CN")).checked).toBe(true);
		await expect(field).toHaveValue("关闭");
		await choose(started, "language-system");
		expect((await menuItem(started, "language-system")).checked).toBe(true);
		for (const language of ["en", "zh-CN"]) {
			await started.app.evaluate(({ app }, language) => {
				app.getPreferredSystemLanguages = () => [language];
				app.emit("did-become-active");
			}, language);
			await expect(page.locator("html")).toHaveAttribute("lang", language);
			await expect(
				page.getByRole("combobox", { name: /^(语言|Language)$/ }),
			).toHaveValue("system");
		}
		await expect(field).toHaveValue("关闭");
	} finally {
		await close(started);
		await removeProfile(profile);
	}
});

test("a theme picked in the app is still picked after quitting and starting it again", async () => {
	const profile = createProfile("pupa-desktop-e2e-theme-");
	writeServerChoice(profile, origin);
	const launched: Launched[] = [];
	const start = async (signIn: boolean) => {
		const started = await launch(profile);
		launched.push(started);
		const page = await pageAt(started.app, origin);
		if (signIn) {
			await signInAsAdmin(page);
		}
		await expect(readyButton(page)).toBeVisible();
		await started.app.evaluate(({ nativeTheme }) => {
			nativeTheme.themeSource = "light";
		});
		await openAccountMenu(page);
		return {
			started,
			picker: accountMenu(page).getByRole("group", { name: "外观" }),
			theme: () => page.evaluate("document.documentElement.dataset.theme"),
		};
	};
	try {
		const first = await start(true);
		await first.picker.getByTitle("夜间", { exact: true }).click();
		await expect.poll(first.theme).toBe("dark");
		await quit(first.started);

		const second = await start(false);
		await expect(
			second.picker.getByRole("radio", { name: "夜间" }),
		).toBeChecked();
		expect(await second.theme()).toBe("dark");
		await quit(second.started);
	} finally {
		for (const started of launched) await close(started);
		await removeProfile(profile);
	}
});

test("更改服务地址 rejects a database address, warns on public http, and opens the chosen service", async () => {
	const { server } = await startTestService("pupa-desktop-e2e-address-");
	const profile = createProfile("pupa-desktop-e2e-address-");
	writeServerChoice(profile, origin);
	let started: Launched | undefined;
	try {
		started = await launch(profile);
		const page = await pageAt(started.app, origin);
		const home = new URL(page.url()).origin;
		const dialogReady = started.app.waitForEvent("window");
		await choose(started, changeServerMenuId);
		const dialog = await dialogReady;
		const address = dialog.getByLabel("服务地址");

		await address.fill("postgres://pupa:pupa@db/pupa");
		await dialog.getByRole("button", { name: "连接" }).click();
		await expect(dialog.locator("#error")).not.toBeEmpty();
		expect(new URL(page.url()).origin).toBe(home);
		await dialog.getByRole("combobox", { name: "语言" }).selectOption("en");
		await expect(dialog.getByRole("alert")).toContainText("Start the address");
		await expect(signInForm(page)).toHaveCount(0);
		await expect(page.getByRole("region", { name: "Sign in" })).toBeVisible();
		const englishAddress = dialog.getByLabel("Server address");
		await expect(englishAddress).toHaveValue("postgres://pupa:pupa@db/pupa");
		await englishAddress.fill("http://203.0.113.10:8787/x");
		await expect(dialog.locator("#warn")).toContainText("Plain HTTP");
		await choose(started, "language-zh-CN");
		await expect(address).toBeFocused();
		await expect(address).toHaveValue("http://203.0.113.10:8787/x");
		await expect(dialog.locator("#warn")).toBeVisible();
		await expect(dialog.locator("#warn")).toContainText("明文 HTTP");

		await address.fill("https://pupa.example.com/room");
		await expect(dialog.locator("#warn")).toBeHidden();

		await address.fill(server.url);
		await expect(dialog.locator("#leave")).toContainText("未发送的消息");
		await dialog.getByRole("button", { name: "连接" }).click();
		const serviceOrigin = new URL(server.url).origin;
		const second = await pageAt(started.app, serviceOrigin);
		expect(
			JSON.parse(readFileSync(join(profile.dir, "data-choice.json"), "utf8")),
		).toEqual({ serverUrl: serviceOrigin });
		await signInAsAdmin(second);
		const cookie = await windowCookie(started.app, serviceOrigin);
		expect(cookie).toBeTruthy();

		const reopen = started.app.waitForEvent("window");
		await choose(started, changeServerMenuId);
		const change = await reopen;
		const next = change.getByLabel("服务地址");
		await expect(next).toHaveValue(serviceOrigin);
		await next.fill(home);
		await change.getByRole("button", { name: "连接" }).click();
		const original = await pageAt(started.app, home);
		await expect(signInForm(original)).toBeVisible();
		expect(await windowCookie(started.app, home)).toBeUndefined();
		expect(
			await partitionCookie(
				started.app,
				sessionPartition(serviceOrigin),
				serviceOrigin,
			),
		).toEqual(cookie);
	} finally {
		if (started !== undefined) await close(started);
		await server.close();
		await removeProfile(profile);
	}
});

test("the bundled UI retries a disconnected server, reloads deep links, keeps per-origin cookies, and directs outdated clients to update", async () => {
	const outsideApi: string[] = [];
	const versions = new Set<string | string[] | undefined>();
	let sessions = 0;
	let unavailable = true;
	let outdated = false;
	const cookie = "pupa_session=from-the-service";
	const probe = createServer((req, res) => {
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
		if (unavailable) {
			req.socket.destroy();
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
		res.end(JSON.stringify({ state: "anonymous", orgSignup: false }));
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
	writeServerChoice(profile, serviceOrigin);
	let started: Launched | undefined;
	try {
		started = await launch(profile);
		const { app } = started;
		const service = await pageAt(app, serviceOrigin);
		const marker = service.locator('meta[name="pupa-desktop"]');
		await expect(marker).toHaveAttribute("content", "bundled");
		await expect(
			service.getByRole("heading", { name: "连不上 Pupa" }),
		).toBeVisible();
		await expect(readyButton(service)).toHaveCount(0);
		await expect(service).toHaveURL(`${serviceOrigin}/`);
		unavailable = false;
		await service.getByRole("button", { name: "重试" }).click();
		await expect(signInForm(service)).toBeVisible();

		const deepLink = `${serviceOrigin}/d/dlv_0123456789abcdef`;
		await service.goto(deepLink);
		await expect(signInForm(service)).toBeVisible();
		const win = await app.browserWindow(service);
		const beforeReload = sessions;
		const loaded = service.waitForEvent("domcontentloaded");
		await win.evaluate((browserWin) =>
			browserWin.webContents.reloadIgnoringCache(),
		);
		await loaded;
		await expect(service).toHaveURL(deepLink);
		await expect(marker).toHaveAttribute("content", "bundled");
		await expect(signInForm(service)).toBeVisible();
		expect(outsideApi).toEqual([]);
		expect(sessions).toBeGreaterThan(beforeReload);
		expect([...versions]).toEqual([versionHeaders("web")[contractHeader]]);
		const servicePartition = sessionPartition(serviceOrigin);
		await expect
			.poll(() => partitionCookie(app, servicePartition, serviceOrigin))
			.toBe("from-the-service");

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
		await choose(started, "language-en");
		await expect(
			service.getByRole("heading", { name: "Update Pupa for Mac" }),
		).toBeVisible();
		await expect(service.getByText(/Check for updates/)).toBeVisible();
		await choose(started, "language-zh-CN");
		await expect(service.getByRole("button", { name: "刷新页面" })).toHaveCount(
			0,
		);
		expect(outsideApi).toEqual([]);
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
		if (req.method !== "OPTIONS") {
			stored.push({ method: req.method, cookie: req.headers.cookie, body });
		}
		res.writeHead(200, {
			"access-control-allow-origin": "*",
			"access-control-allow-methods": "PUT",
			"access-control-allow-headers": "*",
			"set-cookie": "pupa_session=external; Path=/; HttpOnly; SameSite=Lax",
		});
		res.end("payload");
	});
	const listenServer = async (server: ReturnType<typeof createServer>) => {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("missing server port");
		}
		return `http://127.0.0.1:${address.port}`;
	};
	const objectUrl = `${await listenServer(objects)}/signed`;
	const image = "/api/deliveries/dlv_file/images/img_file";
	let imageHeaders: IncomingHttpHeaders | undefined;
	const service = createServer((req, res) => {
		if (req.url === paths.session) {
			res.writeHead(200, {
				"content-type": "application/json",
				"set-cookie": "pupa_session=own; Path=/; HttpOnly; SameSite=Lax",
			});
			res.end(JSON.stringify({ state: "anonymous", orgSignup: false }));
		} else if (req.url === image) {
			imageHeaders = req.headers;
			res.writeHead(302, { location: objectUrl }).end();
		} else {
			res.writeHead(404).end();
		}
	});
	const serverUrl = await listenServer(service);
	const profile = createProfile("pupa-desktop-e2e-objects-");
	let started: Launched | undefined;
	try {
		writeServerChoice(profile, serverUrl);
		started = await launch(profile);
		const page = await pageAt(started.app, serverUrl);
		await expect(signInForm(page)).toBeVisible();
		const result = await page.evaluate(
			async ({ image: imagePath, objectUrl: target }) => {
				const preview = await fetch(imagePath);
				const upload = await fetch(target, {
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

test("upgrading preserves local files and uses a previously configured service directly", async () => {
	const profile = createProfile("pupa-desktop-e2e-upgrade-");
	const preference = join(profile.dir, "data-choice.json");
	const data = join(profile.dir, "data");
	mkdirSync(data);
	const database = join(data, "pupa.sqlite");
	writeFileSync(database, "old local data");
	const saved = JSON.stringify({ data: "database", serverUrl: origin });
	writeFileSync(preference, saved);
	let started: Launched | undefined;
	try {
		started = await launch(profile, "postgres://db/pupa");
		const page = await pageAt(started.app, origin);
		await expect(signInForm(page)).toBeVisible();
		expect(started.app.windows()).toHaveLength(1);
		await close(started);
		expect(readFileSync(database, "utf8")).toBe("old local data");
		expect(readFileSync(preference, "utf8")).toBe(saved);

		const local = JSON.stringify({ data: "this-computer" });
		writeFileSync(preference, local);
		started = await launch(profile);
		await pageAt(started.app, "https://app.pupa-ai.com");
		await close(started);
		expect(readFileSync(database, "utf8")).toBe("old local data");
		expect(readFileSync(preference, "utf8")).toBe(local);
	} finally {
		if (started !== undefined) await close(started);
		await removeProfile(profile);
	}
});

test("signing out of a service takes this computer offline and drops pupa_session", async () => {
	const { server, cookie: adminCookie } = await startTestService(
		"pupa-desktop-e2e-signout-",
	);
	const serviceOrigin = new URL(server.url).origin;
	const profile = createProfile("pupa-desktop-e2e-signout-");
	writeServerChoice(profile, serviceOrigin);
	let started: Launched | undefined;
	try {
		started = await launch(profile);
		const { app } = started;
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
		const partition = sessionPartition(serviceOrigin);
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

test("this computer stays connected after quitting, is not added again on reopening, and leaves on sign-out", async () => {
	const { server, cookie } = await startTestService("pupa-desktop-e2e-stay-");
	const profile = createProfile("pupa-desktop-e2e-stay-");
	writeServerChoice(profile, new URL(server.url).origin);
	const home = mkdtempSync(join(realpathSync(tmpdir()), "pupa-e2e-stay-"));
	const services = createFakeServiceManager(home);
	async function listed() {
		const response = await fetch(new URL(paths.machines, server.url), {
			headers: { ...versionHeaders("web"), cookie },
		});
		return MachineList.parse(await response.json()).machines;
	}
	async function machines() {
		return (await listed()).map(({ name, online }) => ({ name, online }));
	}
	async function hasClaude() {
		return (await listed()).some(
			({ programs }) => programs["claude-code"].state === "ready",
		);
	}
	const connected = [{ name: computerName, online: true }];
	function open() {
		return launch(profile, undefined, { PUPA_E2E_RESIDENT_HOME: home });
	}
	let started: Launched | undefined;
	try {
		started = await open();
		await signInAsAdmin(await pageAt(started.app, new URL(server.url).origin));
		await expect.poll(machines, { timeout: 20_000 }).toEqual(connected);
		await quit(started);
		expect(services.running()).toHaveLength(1);
		expect(await machines()).toEqual(connected);

		const before = services.running();
		services.installCli("claude", signedInClaude);
		started = await open();
		const page = await pageAt(started.app, new URL(server.url).origin);
		await expect(page.getByRole("region", { name: "当前账号" })).toBeVisible();
		await expect.poll(hasClaude, { timeout: 20_000 }).toBe(true);
		expect(services.running()).toEqual(before);
		expect(await machines()).toEqual(connected);

		await openAccountMenu(page);
		await accountMenu(page).getByRole("button", { name: "退出登录" }).click();
		await expect(signInForm(page)).toBeVisible();
		await expect.poll(services.running, { timeout: 20_000 }).toEqual([]);
		await expect
			.poll(machines, { timeout: 20_000 })
			.toEqual([{ name: computerName, online: false }]);
		expect(services.unexpected()).toBe("");
	} finally {
		if (started !== undefined) await close(started);
		await services.stop();
		await server.close();
		await removeProfile(profile);
		await rm(home, { recursive: true, force: true });
	}
});

test("a fresh install opens the default service directly despite unrelated database settings", async () => {
	const profile = createProfile("pupa-desktop-e2e-online-");
	const started = await launch(profile, "postgres://db/pupa");
	try {
		const page = await started.app.firstWindow();
		await expect(page).toHaveURL("https://app.pupa-ai.com/");
		await expect(page.locator('meta[name="pupa-desktop"]')).toHaveAttribute(
			"content",
			"bundled",
		);
		expect(started.app.windows()).toHaveLength(1);
		expect(existsSync(join(profile.dir, "data"))).toBe(false);
	} finally {
		await close(started);
		await removeProfile(profile);
	}
});

test("invalid saved credentials require correction before connecting to any service", async () => {
	const profile = createProfile("pupa-desktop-e2e-invalid-");
	writeServerChoice(profile, "https://user:secret@pupa.example.com");
	const started = await launch(profile);
	try {
		const dialog = await started.app.firstWindow();
		await expect(dialog.getByRole("alert")).toContainText("账号或密码");
		const address = dialog.getByLabel("服务地址");
		await expect(address).toHaveValue("");
		expect(await openedServerUrl(started.app)).toBe("");
		await address.fill(origin);
		await dialog.keyboard.down("Enter");
		const page = await pageAt(started.app, origin);
		await page.keyboard.up("Enter");
		await expect(signInForm(page)).toBeVisible();
		expect(
			JSON.parse(readFileSync(join(profile.dir, "data-choice.json"), "utf8")),
		).toEqual({ serverUrl: origin });
	} finally {
		await close(started);
		await removeProfile(profile);
	}
});

test("a saved service address opens that service, attaches this computer, and runs server and desktop agents", async () => {
	const { server, cookie } = await startTestService(
		"pupa-desktop-e2e-service-",
	);
	const serverUrl = new URL(server.url).origin;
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
	const profile = createProfile("pupa-desktop-e2e-service-");
	writeServerChoice(profile, serverUrl);
	let started: Launched | undefined;
	try {
		started = await launch(profile);
		const page = await pageAt(started.app, serverUrl);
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
		const sessionHeader = value === undefined ? "" : `pupa_session=${value}`;
		const api = await request.newContext({
			baseURL: pageOrigin,
			extraHTTPHeaders: { ...versionHeaders("web"), cookie: sessionHeader },
		});
		const room = await createRoomWithAgent(api, "桌面里的交付");
		await api.dispose();
		await page.goto(`${pageOrigin}/d/${room.id}`);
		await send(page, "@claude 写个文件");
		await expect(
			timeline(page).locator('article[data-author="agent"]'),
		).toContainText("hello.txt");
		await page
			.locator(".room-header")
			.getByRole("button", { name: "添加 Agent" })
			.click();
		const add = page.getByRole("dialog", { name: "添加 Agent" });
		await add.getByRole("radio", { name: "Codex", exact: true }).check();
		await add.getByRole("radio", { name: computerName }).check();
		const consent = add.getByRole("checkbox", {
			name: /我同意交付里的所有人让它在/,
		});
		await expect(consent).not.toBeChecked();
		await consent.check();
		await add.getByRole("button", { name: "添加 Agent" }).click();
		await expect(add).toBeHidden();
		await send(page, "@codex 查看工作目录");
		await expect(timeline(page)).toContainText(e2e.localCodexReply);
		await quit(started);
	} finally {
		if (started !== undefined) await close(started);
		await server.close();
		await removeProfile(profile);
	}
});

test("an update downloaded through the system proxy is staged, and Pupa -> 重启以更新 swaps the bundle on exit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-desktop-e2e-update-"));
	const profile = createProfile("pupa-desktop-e2e-update-profile-");
	writeServerChoice(profile, origin);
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

	// The name resolves nowhere, so only the proxy can answer for it.
	const releaseOrigin = "http://releases.pupa.test";
	const proxy = createServer((req, res) => {
		if (req.url === `${releaseOrigin}/releases/latest`) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					tag_name: "v0.2.0",
					draft: false,
					assets: [
						{
							name: releaseManifestName,
							url: `${releaseOrigin}/assets/manifest`,
							browser_download_url: `${releaseOrigin}/download/manifest`,
							size: manifestBytes.length,
						},
						{
							name: archiveName,
							url: `${releaseOrigin}/assets/zip`,
							browser_download_url: `${releaseOrigin}/download/zip`,
							size: zipBytes.length,
							digest: `sha256:${zipSha256}`,
						},
					],
				}),
			);
			return;
		}
		if (req.url === `${releaseOrigin}/download/manifest`) {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(manifestBytes);
			return;
		}
		if (req.url === `${releaseOrigin}/download/zip`) {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(zipBytes);
			return;
		}
		res.writeHead(404).end();
	});
	await new Promise<void>((resolve) => {
		proxy.listen(0, "127.0.0.1", () => resolve());
	});
	const address = proxy.address();
	if (address === null || typeof address === "string") {
		throw new Error("proxy has no port");
	}

	let started: Launched | undefined;
	try {
		const app = await _electron.launch({
			args: [
				...launchArgs(profile),
				`--proxy-server=http://127.0.0.1:${address.port}`,
			],
			colorScheme: null,
			env: {
				...launchEnv(),
				PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				PUPA_E2E_UPDATE_BUNDLE: targetBundle,
				PUPA_UPDATE_URL: `${releaseOrigin}/releases/latest`,
			},
		});
		started = { app, child: app.process() };
		await pageAt(app, origin);

		const updateLabel = () =>
			app.evaluate(({ Menu }, id) => {
				const item = Menu.getApplicationMenu()?.getMenuItemById(id);
				return item ? { label: item.label, enabled: item.enabled } : undefined;
			}, updateMenuId);

		await expect.poll(updateLabel).toEqual({
			label: "重启以更新到 v0.2.0",
			enabled: true,
		});

		await choose(started, "language-en");
		await expect.poll(updateLabel).toEqual({
			label: "Restart to update to v0.2.0",
			enabled: true,
		});

		const warning = await app.evaluate(async ({ dialog, Menu }, id) => {
			const prompt = Promise.withResolvers<Electron.MessageBoxOptions>();
			dialog.showMessageBox = async (
				...args:
					| [Electron.MessageBoxOptions]
					| [Electron.BaseWindow, Electron.MessageBoxOptions]
			) => {
				prompt.resolve(args.length === 1 ? args[0] : args[1]);
				return { response: 1, checkboxChecked: false };
			};
			Menu.getApplicationMenu()?.getMenuItemById(id)?.click();
			return prompt.promise;
		}, updateMenuId);
		expect(warning.detail).toContain("unsent messages");
		expect(warning.defaultId).toBe(warning.cancelId);
		await app.evaluate(({ dialog }) => {
			dialog.showMessageBox = async () => ({
				response: 0,
				checkboxChecked: false,
			});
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
		await new Promise<void>((resolve) => proxy.close(() => resolve()));
		await removeProfile(profile);
		await rm(dir, { recursive: true, force: true, maxRetries: 25 });
	}
});

test("sandbox preload preserves isolation, writes exact 16 KB UTF-8 via IPC, rejects oversized payloads, and copies redacted diagnostics from Account and Pupa menus", async () => {
	await window.goto(origin);
	await expect(readyButton(window)).toBeVisible();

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
	expect(menuReport).toContain("surface: desktop");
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
