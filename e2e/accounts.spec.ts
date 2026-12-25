import type { Page } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { accountMenu, accountRegion, openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import { createDelivery, shot } from "./room.ts";

const account = accountRegion;

const signIn = async (page: Page, email: string, password: string) => {
	await page.getByLabel("邮箱").fill(email);
	await page.getByLabel("密码").fill(password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
};

const refused = (page: Page) =>
	expect(
		page.getByRole("region", { name: "登录" }).getByRole("alert"),
	).toHaveText("邮箱或密码不对。");

const boxOf = async (locator: ReturnType<Page["locator"]>) => {
	const box = await locator.boundingBox();
	expect(box).not.toBeNull();
	if (box === null) throw new Error("missing box");
	return box;
};

test("the account footer is one row, and its menu opens upward", async ({
	page,
}) => {
	await page.goto("/");
	const mine = account(page);
	const row = mine.getByRole("button", { name: e2e.ana.displayName });
	await expect(row).toContainText(e2e.ana.displayName);
	await expect(mine.getByText(e2e.ana.email)).not.toBeVisible();
	await expect(mine.getByRole("button", { name: "我的机器" })).toHaveCount(0);
	await expect(mine.getByRole("button", { name: "退出登录" })).toHaveCount(0);

	const sidebar = page.getByRole("complementary");
	const closedRow = await boxOf(row);
	const closedAccount = await boxOf(mine);
	const sidebarBox = await boxOf(sidebar);
	expect(closedRow.height).toBeLessThan(56);
	expect(closedAccount.height).toBeLessThan(72);
	expect(
		sidebarBox.y + sidebarBox.height - (closedRow.y + closedRow.height),
	).toBeLessThan(20);

	await row.click();
	const menu = accountMenu(page);
	await expect(menu.getByText(e2e.ana.displayName)).toBeVisible();
	await expect(menu.getByText(e2e.ana.email)).toBeVisible();
	await expect(menu.getByRole("button")).toHaveText([
		"我的机器",
		"复制诊断信息",
		"修改密码",
		"退出登录",
	]);
	const openRow = await boxOf(row);
	const menuBox = await boxOf(menu);
	expect(menuBox.y + menuBox.height).toBeLessThan(openRow.y);
	expect(Math.abs(menuBox.width - openRow.width)).toBeLessThan(2);
	expect(menuBox.y).toBeGreaterThanOrEqual(0);
	const machinesButton = menu.getByRole("button", { name: "我的机器" });
	const rule = menu.getByRole("separator").first();
	const password = menu.getByRole("button", { name: "修改密码" });
	const machinesBox = await boxOf(machinesButton);
	const ruleBox = await boxOf(rule);
	const passwordBox = await boxOf(password);
	expect(machinesBox.y).toBeLessThan(ruleBox.y);
	expect(ruleBox.y).toBeLessThan(passwordBox.y);

	await page.keyboard.press("Escape");
	await expect(menu).toBeHidden();
	await row.click();
	await page
		.getByRole("complementary")
		.getByRole("img", { name: "Pupa", exact: true })
		.click();
	await expect(menu).toBeHidden();

	await row.focus();
	await page.keyboard.press("Enter");
	await expect(menu).toBeVisible();
	await page.keyboard.press("Tab");
	await expect(menu.getByRole("button", { name: "我的机器" })).toBeFocused();
	await page.keyboard.press("Enter");
	const machines = page.getByRole("dialog", { name: "我的机器" });
	await expect(machines).toBeVisible();
	await expect(menu).toBeHidden();
	await page.keyboard.press("Escape");
	await expect(machines).toBeHidden();

	await page.setViewportSize({ width: 390, height: 700 });
	await page.getByRole("button", { name: "打开交付列表" }).click();
	await row.click();
	const narrowMenu = await boxOf(menu);
	const narrowRow = await boxOf(row);
	expect(narrowMenu.y + narrowMenu.height).toBeLessThan(narrowRow.y);
	expect(narrowMenu.x).toBeGreaterThanOrEqual(0);
	expect(narrowMenu.x + narrowMenu.width).toBeLessThanOrEqual(390);
	expect(narrowMenu.width).toBeGreaterThan(160);
	for (const action of await menu.locator("button, .segmented-option").all()) {
		const target = await boxOf(action);
		expect(target.height).toBeGreaterThanOrEqual(44);
		expect(target.width).toBeGreaterThanOrEqual(44);
	}
	const change = await boxOf(password);
	const divider = await boxOf(menu.getByRole("separator").last());
	const exit = await boxOf(menu.getByRole("button", { name: "退出登录" }));
	expect(change.y + change.height).toBeLessThan(divider.y);
	expect(divider.y + divider.height).toBeLessThan(exit.y);
	await expect(menu.getByRole("button", { name: "退出登录" })).toBeInViewport();
	await page.keyboard.press("Escape");

	await page.setViewportSize({ width: 1280, height: 640 });
	await row.click();
	const shortMenu = await boxOf(menu);
	expect(shortMenu.y).toBeGreaterThanOrEqual(0);
	expect(shortMenu.y + shortMenu.height).toBeLessThanOrEqual(640);
});

test("the theme follows the system until someone picks 日间 or 夜间, and the pick survives a reload", async ({
	page,
}) => {
	const theme = () => page.evaluate("document.documentElement.dataset.theme");
	await page.emulateMedia({ colorScheme: "dark" });
	await page.goto("/");
	await expect.poll(theme).toBe("dark");
	await page.emulateMedia({ colorScheme: "light" });
	await expect.poll(theme).toBe("light");

	await openAccountMenu(page);
	const picker = accountMenu(page).getByRole("group", { name: "外观" });
	await expect(picker.getByRole("radio", { name: "跟随系统" })).toBeChecked();
	await picker.getByTitle("夜间", { exact: true }).click();
	await expect(picker.getByRole("radio", { name: "夜间" })).toBeChecked();
	await expect.poll(theme).toBe("dark");

	await page.reload();
	await expect.poll(theme).toBe("dark");
	await page.emulateMedia({ colorScheme: "dark" });
	await page.emulateMedia({ colorScheme: "light" });
	await expect.poll(theme).toBe("dark");

	await openAccountMenu(page);
	await picker.getByTitle("跟随系统", { exact: true }).click();
	await expect.poll(theme).toBe("light");
	await page.reload();
	await expect.poll(theme).toBe("light");
});

test("a theme picked in one tab turns the other open tabs too", async ({
	page,
}) => {
	const other = await page.context().newPage();
	const themeOf = (tab: Page) => () =>
		tab.evaluate("document.documentElement.dataset.theme");
	for (const tab of [page, other]) {
		await tab.emulateMedia({ colorScheme: "light" });
		await tab.goto("/");
		await expect.poll(themeOf(tab)).toBe("light");
	}

	await openAccountMenu(page);
	const picker = accountMenu(page).getByRole("group", { name: "外观" });
	await picker.getByTitle("夜间", { exact: true }).click();
	await expect.poll(themeOf(other)).toBe("dark");
	await picker.getByTitle("跟随系统", { exact: true }).click();
	await expect.poll(themeOf(other)).toBe("light");
	await other.close();
});

test("a user changes their password, other sessions are signed out, and the old password stops working", async ({
	request,
	people,
}) => {
	const ben = await people.join(
		await createDelivery(request, "修改密码"),
		"Ben Okafor",
	);
	const other = await people.open();
	await other.goto("/");
	await signIn(other, ben.email, e2e.password);
	await expect(account(other)).toContainText("Ben Okafor");

	const benAccount = await openAccountMenu(ben.page);
	await expect(benAccount.getByText(ben.email)).toBeVisible();
	await benAccount.getByRole("button", { name: "修改密码" }).click();
	const change = ben.page.getByRole("dialog", { name: "修改密码" });
	await expect(change).toContainText("修改后，其他设备和浏览器将退出登录");
	await change.getByLabel("当前密码").fill(e2e.password);
	await change.getByLabel("新密码").fill("a password Ben chose");
	const gate = Promise.withResolvers<void>();
	await ben.page.route(paths.password, async (route) => {
		await gate.promise;
		await route.continue();
	});
	await change.getByRole("button", { name: "修改密码" }).click();
	try {
		await ben.page.keyboard.press("Escape");
		await expect(change).toHaveAttribute("aria-busy", "true");
		await expect(change.getByLabel("当前密码")).not.toBeEditable();
		await expect(change.getByLabel("新密码")).not.toBeEditable();
		await expect(change.getByRole("button", { name: "取消" })).toBeDisabled();
	} finally {
		gate.resolve();
	}
	await expect(change.getByRole("status")).toContainText(
		"密码已修改，其他设备和浏览器均已退出登录",
	);
	await expect(change.getByRole("button", { name: "完成" })).toBeFocused();
	await shot(ben.page, "users-02-password-changed");
	await change.getByRole("button", { name: "完成" }).click();
	await expect(change).toBeHidden();

	await other.reload();
	await expect(other.getByRole("region", { name: "登录" })).toBeVisible();
	await signIn(other, ben.email, e2e.password);
	await refused(other);
	await signIn(other, ben.email, "a password Ben chose");
	await expect(
		(await openAccountMenu(other)).getByText(ben.email),
	).toBeVisible();
});
