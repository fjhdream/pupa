import type { Page } from "@playwright/test";
import {
	contractHeader,
	contractVersion,
} from "../packages/contract/src/version.ts";
import { openMachinesDialog } from "./account.ts";
import { expect, test } from "./people.ts";
import {
	composer,
	createDelivery,
	expandRunGroup,
	runCard,
	runGroup,
	send,
	timeline,
} from "./room.ts";

type Machine = { stop(): Promise<void> };

const codexOnBensLaptop = async (
	page: Page,
	machines: {
		start(command: string, token: string): Promise<Machine>;
	},
) => {
	const dialog = await openMachinesDialog(page);
	await dialog.getByLabel("机器名称").fill("Ben 的笔记本");
	await dialog.getByRole("button", { name: "添加机器" }).click();
	const token = await dialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command =
		(await dialog
			.getByRole("figure", { name: "在目标电脑的终端运行" })
			.locator("pre")
			.textContent()) ?? "";
	const machine = await machines.start(command, token);
	const row = dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" });
	await expect(row).toContainText("在线");
	await dialog.getByRole("button", { name: "完成" }).click();

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await addAgent.getByRole("radio", { name: "Codex", exact: true }).check();
	await addAgent.getByLabel("名称").fill("Ben 的 Codex");
	await addAgent
		.getByRole("checkbox", {
			name: "同意现有及后续成员在「Ben 的笔记本」上运行命令",
		})
		.check();
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toBeHidden();
	return { machine, command, token };
};

const expectWaiting = async (page: Page) => {
	const group = runGroup(page);
	await expect(group).toBeVisible();
	await expandRunGroup(group);
	await expect(runCard(page, "Ben 的 Codex")).toHaveAttribute(
		"data-state",
		"waiting",
	);
};

test("a machine that returns during the grace period resumes without a failure card", async ({
	request,
	people,
	machines,
}) => {
	test.setTimeout(90_000);
	const delivery = await createDelivery(request, "安静恢复");
	const ben = await people.join(delivery, "Ben Okafor");
	const { machine, command, token } = await codexOnBensLaptop(
		ben.page,
		machines,
	);

	await machine.stop();
	await send(ben.page, "@ben-codex 等机器回来");
	await expectWaiting(ben.page);
	const returned = await machines.start(command, token, {
		useSavedToken: true,
	});
	await expect(runGroup(ben.page)).toHaveAttribute("data-state", "succeeded", {
		timeout: 25_000,
	});
	await expect(timeline(ben.page)).not.toContainText("未恢复");
	await expect(composer(ben.page)).toBeVisible();
	await returned.stop();
});

test("a machine that stays away shows a failure card and retry actions", async ({
	request,
	people,
	machines,
}) => {
	test.setTimeout(90_000);
	const delivery = await createDelivery(request, "无法恢复");
	const ben = await people.join(delivery, "Ben Okafor");
	const { machine, token } = await codexOnBensLaptop(ben.page, machines);

	await machine.stop();
	await send(ben.page, "@ben-codex 这次等不到");
	await expectWaiting(ben.page);
	await expect(
		runGroup(ben.page).getByRole("button", { name: /等待连接/ }),
	).toBeVisible();
	const card = timeline(ben.page).getByRole("region", { name: "无法恢复" });
	await expect(card).toBeVisible({ timeout: 15_000 });
	await expect(card).toContainText("1 条任务未恢复");
	await expect(card).toContainText("可能重复之前的修改。");
	await expect(card).not.toContainText("两分钟");
	await expect(card).toContainText("未连接");
	await expect(card.locator("summary")).toHaveText("@ben-codex 这次等不到");
	const reconnect = card.getByRole("button", { name: "重连机器" });
	await expect(reconnect).toBeEnabled();
	const reconnectGate = Promise.withResolvers<void>();
	await ben.page.route("**/api/machines/*/reconnect", async (route) => {
		await reconnectGate.promise;
		await route.continue();
	});
	const confirmed = ben.page.waitForResponse("**/api/machines/*/reconnect");
	await reconnect.click();
	await expect(
		card.getByRole("button", { name: "请求重连中…" }),
	).toBeDisabled();
	await expect(card.getByRole("button", { name: "请求重连中…" })).toBeFocused();
	reconnectGate.resolve();
	await expect(card.getByRole("status")).toHaveText("已请求重连");
	expect((await confirmed).ok()).toBeTruthy();
	const hurry = await request.post("/api/machine/hurry", {
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			[contractHeader]: contractVersion.machine,
		},
		data: {},
	});
	expect(hurry.ok()).toBeTruthy();
	expect(await hurry.json()).toEqual({ hurry: true });
	await expect(
		card.getByRole("button", { name: "重新发起本组（1 条）" }),
	).toBeDisabled();
	await expect(
		ben.page.getByRole("button", { name: "重连此电脑" }),
	).toHaveCount(0);
});

test("重新发起本组 queues only the remaining request, preserving the agent count and the first failure", async ({
	request,
	people,
	machines,
}) => {
	test.setTimeout(90_000);
	const delivery = await createDelivery(request, "重新发起");
	const ben = await people.join(delivery, "Ben Okafor");
	const { machine, command, token } = await codexOnBensLaptop(
		ben.page,
		machines,
	);
	await machine.stop();
	await send(ben.page, "@ben-codex 甲\n先核对说明");
	await send(ben.page, "@ben-codex 乙");
	const cards = timeline(ben.page).getByRole("region", { name: "无法恢复" });
	await expect(cards.locator("summary")).toHaveCount(2, { timeout: 20_000 });
	const first = cards.locator("summary").filter({ hasText: "@ben-codex 甲" });
	await expect(first).toHaveText("@ben-codex 甲");
	await first.press("Enter");
	await expect(cards.getByText("先核对说明")).toBeVisible();
	await first.press("Enter");
	await expect(cards.getByText("先核对说明")).toBeHidden();
	const returned = await machines.start(command, token);
	const dialog = await openMachinesDialog(ben.page);
	await expect(
		dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" }),
	).toContainText("可用", { timeout: 20_000 });
	await dialog.getByRole("button", { name: "完成" }).click();
	const groups = runGroup(ben.page);
	await expect(groups).toHaveCount(2);
	await expandRunGroup(groups.nth(0));
	const one = groups.nth(0).getByRole("button", { name: "重新发起" });
	await expect(one).toBeEnabled({ timeout: 20_000 });
	const retryGate = Promise.withResolvers<void>();
	await ben.page.route("**/api/deliveries/*/runs/*/retry", async (route) => {
		await retryGate.promise;
		await route.continue();
	});
	await one.click();
	await expect(
		groups.nth(0).getByRole("button", { name: "发起中…" }),
	).toBeDisabled();
	retryGate.resolve();
	await expect(groups.nth(0)).toContainText("1 个 Agent · 第 2 次", {
		timeout: 20_000,
	});
	await expect(groups.nth(0)).toContainText("运行失败");
	await expect(cards.filter({ hasText: "@ben-codex 甲" })).toContainText(
		"已重新发起",
	);
	const all = ben.page.getByRole("button", {
		name: "重新发起本组（1 条）",
		disabled: false,
	});
	await expect(all).toHaveCount(1);
	await expect(cards.filter({ has: all })).toContainText("@ben-codex 乙");
	await all.evaluate((button) => {
		button.click();
		button.click();
	});
	await expect(groups.filter({ hasText: "1 个 Agent · 第 2 次" })).toHaveCount(
		2,
		{
			timeout: 20_000,
		},
	);
	await expect(all).toHaveCount(0);
	await expect(cards.filter({ hasText: "@ben-codex 乙" })).toBeFocused();
	await expect(groups.filter({ hasText: "第 3 次" })).toHaveCount(0);
	await returned.stop();
});

test("the owner can reconnect even when the first look at their machines fails", async ({
	request,
	people,
	machines,
}) => {
	test.setTimeout(90_000);
	const delivery = await createDelivery(request, "机器列表晚到");
	const ben = await people.join(delivery, "Ben Okafor");
	const { machine } = await codexOnBensLaptop(ben.page, machines);
	await machine.stop();
	let failures = 0;
	await ben.page.route(
		"**/api/machines",
		async (route) => {
			failures += 1;
			await route.abort();
		},
		{ times: 1 },
	);
	await send(ben.page, "@ben-codex 这次等不到");
	const card = timeline(ben.page).getByRole("region", { name: "无法恢复" });
	await expect(card).toBeVisible({ timeout: 25_000 });
	await expect(card.getByRole("button", { name: "重连机器" })).toBeEnabled();
	await expect(card).not.toContainText("只有这台电脑的主人能重试连接");
	expect(failures).toBe(1);
});
