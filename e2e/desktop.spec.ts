import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	_electron,
	type ElectronApplication,
	expect,
	type Page,
	test,
} from "@playwright/test";
import { z } from "zod";
import { paths } from "../packages/contract/src/web-api.ts";
import { accountMenu, openAccountMenu, openMachinesDialog } from "./account.ts";
import { expandRunGroup, runCard, runGroup, send, timeline } from "./room.ts";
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
	postgresFor,
	readyButton,
	sharedOnlyRequests,
	statusFromPage,
	statusUnderHost,
} from "./this-computer.ts";

type Profile = { dir: string; dataDirs: string[] };
type Launched = { app: ElectronApplication; child: ChildProcess };

let desktop: Launched;
let window: Page;
let origin: string;
let shared: Profile;
const ambientPort = "45123";
const remoteDatabase = "postgres://pupa:pupa@db.example.invalid:5432/pupa";

const logOf = () => readFileSync(join(shared.dir, "logs", "pupa.log"), "utf8");

test.skip(process.platform !== "darwin", "The desktop app is a macOS app.");

const createProfile = (prefix: string): Profile => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return {
		dir,
		dataDirs: [join(dir, "data"), join(realpathSync(dir), "data")],
	};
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
	const { PUPA_DATA_DIR: _dataDir, ...inherited } = process.env;
	return {
		...inherited,
		PORT: ambientPort,
		PUPA_HOST: "0.0.0.0",
		PUPA_PUBLIC_URL: "https://pupa.example.com",
		DATABASE_URL: remoteDatabase,
	};
};

const launch = async (profile: Profile): Promise<Launched> => {
	const app = await _electron.launch({
		args: launchArgs(profile),
		colorScheme: null,
		env: launchEnv(),
	});
	return { app, child: app.process() };
};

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
	window = await desktop.app.firstWindow();
	origin = new URL(window.url()).origin;
});

test.afterAll(async () => {
	if (desktop !== undefined) await close(desktop);
	if (shared !== undefined) await removeProfile(shared);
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

test("it never uses the remote DATABASE_URL it was given and runs its own database inside the profile", async () => {
	expect(existsSync(join(shared.dir, "data", "postgres", "PG_VERSION"))).toBe(
		true,
	);
	expect(postgresFor(shared.dataDirs)).toHaveLength(1);
	expect(logOf()).not.toContain("db.example.invalid");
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
	for (const name of ["Claude Code", "Codex", "Cursor"]) {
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
	const cookie = (await desktop.app.context().cookies(origin))
		.map(({ name, value }) => `${name}=${value}`)
		.join("; ");
	await closeWindow();
	const deliveries = await fetch(new URL(paths.deliveries, origin), {
		headers: { cookie },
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

// Each start gets a profile of its own, and every app started is quit, so
// no database outlives the test.
const withProfile = async (
	prefix: string,
	body: (open: () => Promise<Launched & { page: Page }>) => Promise<void>,
) => {
	const profile = createProfile(prefix);
	const launched: Launched[] = [];
	const open = async () => {
		const started = await launch(profile);
		launched.push(started);
		const page = await started.app.firstWindow();
		await expect(readyButton(page)).toBeVisible();
		return { ...started, page };
	};
	try {
		await body(open);
	} finally {
		for (const started of launched) await close(started);
		expect(postgresFor(profile.dataDirs)).toEqual([]);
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
		await first.picker.getByText("夜间", { exact: true }).click();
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

test("quitting the app stops the database it started", async () => {
	expect(postgresFor(shared.dataDirs)).toHaveLength(1);
	await quit(desktop);
	expect(postgresFor(shared.dataDirs)).toEqual([]);
});
