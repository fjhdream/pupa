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
			.getByRole("figure", { name: "启动命令" })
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
			name: "我同意交付里的所有人让它在「Ben 的笔记本」上运行命令",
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
	const returned = await machines.start(command, token);
	await expect(runGroup(ben.page)).toHaveAttribute("data-state", "succeeded", {
		timeout: 25_000,
	});
	await expect(timeline(ben.page)).not.toContainText("没能恢复");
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
	const card = timeline(ben.page).getByRole("region", { name: "无法恢复" });
	await expect(card).toBeVisible({ timeout: 15_000 });
	await expect(card).toContainText("断开后没有在两分钟内恢复");
	await expect(card).toContainText("还没连上");
	const reconnect = card.getByRole("button", { name: "立即重试连接" });
	await expect(reconnect).toBeEnabled();
	await reconnect.click();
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
		card.getByRole("button", { name: "重新发起全部" }),
	).toBeDisabled();
	await expect(
		ben.page.getByRole("button", { name: "重新连接这台电脑" }),
	).toHaveCount(0);
});

test("重新发起 queues one new run and a second click does not", async ({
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
	await send(ben.page, "@ben-codex 再来一次");
	await expectWaiting(ben.page);
	const card = timeline(ben.page).getByRole("region", { name: "无法恢复" });
	await expect(card).toBeVisible({ timeout: 20_000 });
	const returned = await machines.start(command, token);
	const dialog = await openMachinesDialog(ben.page);
	await expect(
		dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" }),
	).toContainText("可用", { timeout: 20_000 });
	await dialog.getByRole("button", { name: "完成" }).click();
	await expandRunGroup(runGroup(ben.page));
	const row = runCard(ben.page, "Ben 的 Codex");
	const retry = row.getByRole("button", { name: "重新发起这条任务" });
	await expect(row).not.toContainText("正在检查", { timeout: 20_000 });
	await expect(row).not.toContainText("还没连上");
	await expect(retry).toBeEnabled();
	await retry.click();
	await expect(runGroup(ben.page)).toContainText("2 个 Agent", {
		timeout: 20_000,
	});
	await expect(retry).toBeHidden();
	const all = card.getByRole("button", { name: "重新发起全部" });
	await expect(all).toBeDisabled();
	await all.click({ force: true });
	await expect(runGroup(ben.page)).toContainText("2 个 Agent");
	await expect(runGroup(ben.page)).not.toContainText("3 个 Agent");
	await returned.stop();
});
