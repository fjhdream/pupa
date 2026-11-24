import { machineOffline } from "../src/server/machines.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import { createDelivery, runCard, send, shot, timeline } from "./room.ts";

test("a member runs an agent on their own machine, and a stopped machine fails the run", async ({
	page,
	request,
	people,
	machines,
}) => {
	const delivery = await createDelivery(request, "在我的电脑上跑");
	const ben = await people.join(delivery, "Ben Okafor");
	const openMachines = async () => {
		await ben.page
			.getByRole("region", { name: "当前账号" })
			.getByRole("button", { name: "我的机器" })
			.click();
		return ben.page.getByRole("dialog", { name: "我的机器" });
	};

	const dialog = await openMachines();
	await expect(dialog).toContainText("还没有机器。");
	await dialog.getByLabel("机器名称").fill("Ben 的笔记本");
	await dialog.getByRole("button", { name: "添加机器" }).click();
	const token = await dialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command = dialog
		.getByRole("figure", { name: "启动命令" })
		.locator("pre");
	await expect(command).toHaveText(
		new RegExp(
			`^pnpm machine --server http\\S+ --token ${token} --dir <你的项目目录>$`,
		),
	);
	await expect(dialog).toContainText("令牌只显示这一次");
	const row = dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" });
	await expect(row).toContainText("离线");
	await shot(ben.page, "machines-01-created");

	const machine = machines.start((await command.textContent()) ?? "");
	await expect(row).toContainText("在线");
	await shot(ben.page, "machines-02-online");
	await ben.page.emulateMedia({ colorScheme: "dark" });
	await shot(ben.page, "machines-03-online-dark");
	await ben.page.emulateMedia({ colorScheme: "light" });
	await dialog.getByRole("button", { name: "完成" }).click();
	await expect(dialog).toBeHidden();

	await ben.page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = ben.page.getByRole("dialog", { name: "添加 Agent" });
	await expect(addAgent.getByRole("radio", { name: "服务器" })).toHaveCount(0);
	await expect(
		addAgent.getByRole("radio", { name: "Ben 的笔记本" }),
	).toBeChecked();
	await expect(
		addAgent.getByRole("radio", { name: "Ben 的笔记本" }),
	).toHaveAccessibleDescription(/在线/);
	await addAgent.getByLabel("名称").fill("Ben 的 Claude");
	await expect(addAgent.getByLabel("提及名")).toHaveValue("ben-claude");
	await shot(ben.page, "machines-04-add-agent");
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toBeHidden();

	await page.goto(`/d/${delivery.id}`);
	const joined =
		"Ben 的 Claude 加入了交付 · Opus 5.5 · 在「Ben 的笔记本」上运行";
	await expect(timeline(page).getByText(joined)).toBeVisible();
	await expect(timeline(ben.page).getByText(joined)).toBeVisible();

	await send(ben.page, "@ben-claude 看一下项目目录");
	for (const viewer of [ben.page, page]) {
		await expect(runCard(viewer, "Ben 的 Claude")).toHaveAttribute(
			"data-state",
			"succeeded",
		);
		await expect(timeline(viewer)).toContainText(e2e.machineReply);
	}
	await shot(page, "machines-05-ana-sees-the-machine-run");

	await machine.stop();
	const again = await openMachines();
	await expect(
		again.getByRole("listitem").filter({ hasText: "Ben 的笔记本" }),
	).toContainText("离线");
	await again.getByRole("button", { name: "完成" }).click();

	await send(ben.page, "@ben-claude 再看一次");
	for (const viewer of [ben.page, page]) {
		const failed = runCard(viewer, "Ben 的 Claude").last();
		await expect(failed).toHaveAttribute("data-state", "failed");
		await expect(failed).toContainText(machineOffline);
	}
	await shot(ben.page, "machines-06-offline-run");
});
