import type { Page } from "@playwright/test";
import {
	CreatedMachine,
	MachineList,
	paths,
	Session,
} from "../src/shared/api.ts";
import {
	accountMenu,
	accountRegion,
	openAccountMenu,
	openMachinesDialog,
} from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import {
	addAgent,
	createDelivery,
	expandRunGroup,
	runCard,
	runGroup,
	send,
	shot,
	timeline,
} from "./room.ts";

const account = accountRegion;

const signIn = async (page: Page, email: string, password: string) => {
	await page.getByLabel("邮箱").fill(email);
	await page.getByLabel("密码").fill(password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
};

const refused = (page: Page) =>
	expect(
		page.getByRole("region", { name: "登录 Pupa" }).getByRole("alert"),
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
		"用户",
		"修改密码",
		"退出登录",
	]);
	const openRow = await boxOf(row);
	const menuBox = await boxOf(menu);
	expect(menuBox.y + menuBox.height).toBeLessThan(openRow.y);
	expect(Math.abs(menuBox.width - openRow.width)).toBeLessThan(2);
	expect(menuBox.y).toBeGreaterThanOrEqual(0);
	const users = menu.getByRole("button", { name: "用户", exact: true });
	const rule = menu.getByRole("separator").first();
	const password = menu.getByRole("button", { name: "修改密码" });
	const usersBox = await boxOf(users);
	const ruleBox = await boxOf(rule);
	const passwordBox = await boxOf(password);
	expect(usersBox.y).toBeLessThan(ruleBox.y);
	expect(ruleBox.y).toBeLessThan(passwordBox.y);

	await page.keyboard.press("Escape");
	await expect(menu).toBeHidden();
	await row.click();
	await page
		.getByRole("complementary")
		.getByText("Pupa", { exact: true })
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
	await picker.getByText("夜间", { exact: true }).click();
	await expect(picker.getByRole("radio", { name: "夜间" })).toBeChecked();
	await expect.poll(theme).toBe("dark");

	await page.reload();
	await expect.poll(theme).toBe("dark");
	await page.emulateMedia({ colorScheme: "dark" });
	await page.emulateMedia({ colorScheme: "light" });
	await expect.poll(theme).toBe("dark");

	await openAccountMenu(page);
	await picker.getByText("跟随系统", { exact: true }).click();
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
	await picker.getByText("夜间", { exact: true }).click();
	await expect.poll(themeOf(other)).toBe("dark");
	await picker.getByText("跟随系统", { exact: true }).click();
	await expect.poll(themeOf(other)).toBe("light");
	await other.close();
});

test("an administrator resets a member's password, the member signs in with it and changes it, and the old ones stop working", async ({
	page,
	request,
	people,
}) => {
	const ben = await people.join(
		await createDelivery(request, "重置密码"),
		"Ben Okafor",
	);

	await page.goto("/");
	await openAccountMenu(page);
	await account(page)
		.getByRole("button", { name: "用户", exact: true })
		.click();
	const users = page.getByRole("dialog", { name: "用户" });
	const row = users.getByRole("listitem").filter({ hasText: ben.email });
	await row.getByRole("button", { name: "重置 Ben Okafor 的密码" }).click();
	await expect(row).toContainText("的旧密码立即失效");
	await row.getByRole("button", { name: "确认重置" }).click();
	const shown = row.getByRole("textbox", { name: "Ben Okafor 的临时密码" });
	await expect(shown).toHaveValue(/\S{8,}/);
	const temporary = await shown.inputValue();
	await expect(row).toContainText("临时密码只显示这一次。Pupa 不发邮件");
	await shot(page, "users-01-temporary-password");
	await row.getByRole("button", { name: "我已记下" }).click();
	await expect(shown).toHaveCount(0);
	await expect(users).not.toContainText(temporary);

	await ben.page.reload();
	await expect(
		ben.page.getByRole("region", { name: "登录 Pupa" }),
	).toBeVisible();
	await signIn(ben.page, ben.email, e2e.password);
	await refused(ben.page);
	await signIn(ben.page, ben.email, temporary);
	const benAccount = await openAccountMenu(ben.page);
	await expect(benAccount.getByText(ben.email)).toBeVisible();

	await benAccount.getByRole("button", { name: "修改密码" }).click();
	const change = ben.page.getByRole("dialog", { name: "修改密码" });
	await change.getByLabel("当前密码").fill(temporary);
	await change.getByLabel("新密码").fill("a password Ben chose");
	await change.getByRole("button", { name: "修改密码" }).click();
	await expect(change.getByRole("status")).toContainText("密码已经改好了");
	await shot(ben.page, "users-02-password-changed");
	await change.getByRole("button", { name: "完成" }).click();
	await expect(change).toBeHidden();

	const later = await people.open();
	await later.goto("/");
	await signIn(later, ben.email, temporary);
	await refused(later);
	await signIn(later, ben.email, "a password Ben chose");
	await expect(
		(await openAccountMenu(later)).getByText(ben.email),
	).toBeVisible();
});

test("an administrator revokes a member's machines, the machine program exits, and the member's agent on it fails as offline", async ({
	page,
	request,
	people,
	machines,
	baseURL,
}) => {
	const delivery = await createDelivery(request, "撤销机器");
	const ben = await people.join(delivery, "Ben Okafor");
	const created = await ben.page.request.post(paths.machines, {
		data: { name: "Ben 的笔记本" },
	});
	expect(created.status()).toBe(201);
	const { machine, token } = CreatedMachine.parse(await created.json());
	const program = await machines.start(
		`pnpm -C <Pupa 的代码目录> machine --server ${baseURL}`,
		token,
	);
	await expect
		.poll(async () => {
			const listed = MachineList.parse(
				await (await ben.page.request.get(paths.machines)).json(),
			);
			return listed.machines.find((item) => item.id === machine.id)?.programs[
				"claude-code"
			].state;
		})
		.toBe("ready");
	await addAgent(ben.page.request, delivery.id, {
		handle: "ben-claude",
		displayName: "Ben 的 Claude",
		host: { kind: "machine", machineId: machine.id, acceptsRoomCommands: true },
	});
	const openMachines = () => openMachinesDialog(ben.page);
	const before = await openMachines();
	await expect(
		before.getByRole("listitem").filter({ hasText: "Ben 的笔记本" }),
	).toContainText("在线");
	await before.getByRole("button", { name: "完成" }).click();

	await page.goto("/");
	await openAccountMenu(page);
	await account(page)
		.getByRole("button", { name: "用户", exact: true })
		.click();
	const users = page.getByRole("dialog", { name: "用户" });
	const me = users.getByRole("listitem").filter({ hasText: "（你）" });
	await expect(me.getByRole("button")).toHaveCount(0);
	const row = users.getByRole("listitem").filter({ hasText: ben.email });
	await row.getByRole("button", { name: "撤销 Ben Okafor 的机器" }).click();
	await expect(row).toContainText(
		"撤销后，Ben Okafor 名下所有机器的令牌立即失效，正在运行的机器程序会退出。放在这些机器上的 Agent 还留在交付里，但运行都会失败，直到 TA 重新添加机器，再添加一个放在新机器上的 Agent。这一步不能撤回。",
	);
	await expect(
		row.getByRole("button", { name: "重置 Ben Okafor 的密码" }),
	).toHaveCount(0);
	await shot(page, "users-03-revoke-machines-confirm");
	await row.getByRole("button", { name: "确认撤销" }).click();
	await expect(row.getByRole("status")).toHaveText(
		"已撤销 Ben Okafor 的 1 台机器。",
	);
	await shot(page, "users-04-machines-revoked");
	await row.getByRole("button", { name: "知道了" }).click();
	await expect(row.getByRole("status")).toHaveCount(0);
	expect(await program.exited).toBe(1);
	expect(program.output()).toContain("rejected this machine token");

	await row.getByRole("button", { name: "撤销 Ben Okafor 的机器" }).click();
	await row.getByRole("button", { name: "确认撤销" }).click();
	await expect(row.getByRole("status")).toHaveText(
		"Ben Okafor 名下没有机器，没有可撤销的。",
	);
	await shot(page, "users-05-no-machines-to-revoke");

	const after = await openMachines();
	await expect(after).toContainText("还没有机器。");
	await expect(after.getByRole("listitem")).toHaveCount(0);
	await after.getByRole("button", { name: "完成" }).click();

	await send(ben.page, "@ben-claude 还在吗");
	const group = runGroup(ben.page).last();
	await expect(group).toHaveAttribute("data-state", "failed");
	await expect(group).toHaveAttribute("data-expanded", "false");
	await expect(timeline(ben.page).locator(".run-conclusion")).toContainText(
		"「Ben 的笔记本」没有连接。请这台机器的主人在上面启动 Pupa 机器程序，然后再 @ 这个 Agent。",
	);
	await expandRunGroup(group);
	const failed = runCard(ben.page, "Ben 的 Claude").last();
	await expect(failed).toHaveAttribute("data-state", "failed");
	await shot(ben.page, "users-06-agent-on-revoked-machine");
});

test("a person who is not an administrator has no 用户 entry and cannot revoke machines", async ({
	request,
	people,
}) => {
	const ben = await people.join(
		await createDelivery(request, "不是管理员"),
		"Ben Okafor",
	);

	const benAccount = await openAccountMenu(ben.page);
	await expect(
		benAccount.getByRole("button", { name: "Ben Okafor" }),
	).toBeVisible();
	await expect(accountMenu(ben.page).getByRole("button")).toHaveText([
		"我的机器",
		"修改密码",
		"退出登录",
	]);
	await expect(
		benAccount.getByRole("button", { name: "用户", exact: true }),
	).toHaveCount(0);
	const machines = benAccount.getByRole("button", { name: "我的机器" });
	const rule = accountMenu(ben.page).getByRole("separator").first();
	const password = benAccount.getByRole("button", { name: "修改密码" });
	const machinesBox = await machines.boundingBox();
	const ruleBox = await rule.boundingBox();
	const passwordBox = await password.boundingBox();
	expect(machinesBox && ruleBox && passwordBox).toBeTruthy();
	if (machinesBox && ruleBox && passwordBox) {
		expect(machinesBox.y).toBeLessThan(ruleBox.y);
		expect(ruleBox.y).toBeLessThan(passwordBox.y);
	}
	expect((await ben.page.request.get(paths.users)).status()).toBe(403);
	const session = Session.parse(
		await (await ben.page.request.get(paths.session)).json(),
	);
	if (session.state !== "signed-in") throw new Error("Ben is signed out.");
	expect(
		(
			await ben.page.request.post(paths.revokeMachinesOf(session.user.id), {
				data: {},
			})
		).status(),
	).toBe(403);
});
