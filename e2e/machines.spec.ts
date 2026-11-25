import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import {
	createDelivery,
	expandRunGroup,
	runCard,
	runGroup,
	send,
	shot,
	timeline,
} from "./room.ts";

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
		/^pnpm machine --server http\S+ --dir <你的项目目录>$/,
	);
	await expect(command).not.toContainText(token);
	await expect(dialog).toContainText(
		"程序显示 Machine token 时，粘贴下面的令牌并按回车。",
	);
	await expect(dialog).toContainText("令牌只显示这一次");
	const row = dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" });
	await expect(row).toContainText("离线");
	await shot(ben.page, "machines-01-created");

	const machine = machines.start((await command.textContent()) ?? "", token);
	await expect(row).toContainText("在线");
	await expect(row).toContainText("可以正常使用");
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
	const consent = addAgent.getByRole("checkbox", {
		name: "我同意交付里的所有人让它在「Ben 的笔记本」上运行命令",
	});
	await expect(addAgent).toContainText(
		"交付里的每个人，包括以后加入的人，都能 @ 它在这台电脑上运行命令，花的是你的 Claude 额度。",
	);
	await expect(consent).not.toBeChecked();
	const submit = addAgent.getByRole("button", { name: "添加 Agent" });
	await expect(submit).toBeDisabled();
	await shot(ben.page, "machines-04-add-agent");
	await consent.check();
	await expect(submit).toBeEnabled();
	await shot(ben.page, "machines-04b-add-agent-consented");
	await submit.click();
	await expect(addAgent).toBeHidden();

	await page.goto(`/d/${delivery.id}`);
	const joined =
		"Ben 的 Claude 加入了交付 · Opus 5.5 · 在「Ben 的笔记本」上运行";
	await expect(timeline(page).getByText(joined)).toBeVisible();
	await expect(timeline(ben.page).getByText(joined)).toBeVisible();

	await send(ben.page, "@ben-claude 看一下项目目录");
	for (const viewer of [ben.page, page]) {
		const group = runGroup(viewer);
		await expect(group).toHaveAttribute("data-state", "succeeded");
		await expandRunGroup(group);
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
		const group = runGroup(viewer).last();
		await expect(group).toHaveAttribute("data-state", "failed");
		await expandRunGroup(group);
		const failed = runCard(viewer, "Ben 的 Claude").last();
		await expect(failed).toHaveAttribute("data-state", "failed");
		await expect(failed).toContainText(
			"「Ben 的笔记本」没有连接。请这台机器的主人在上面启动 Pupa 机器程序，然后再 @ 这个 Agent。",
		);
	}
	await shot(ben.page, "machines-06-offline-run");
});
