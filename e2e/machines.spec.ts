import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openAccountMenu } from "./account.ts";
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
	baseURL,
}) => {
	const delivery = await createDelivery(request, "在我的电脑上跑");
	const ben = await people.join(delivery, "Ben Okafor");
	const openMachines = async () => {
		await openAccountMenu(ben.page);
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
		`pnpm -C <Pupa 的代码目录> machine --server ${baseURL}`,
	);
	await expect(command).not.toContainText(token);
	await expect(dialog).toContainText(
		"在那台电脑上运行下面的命令。Agent 在交付的工作目录里工作，这个目录要在那台电脑上。先把 <Pupa 的代码目录> 换成那台电脑上 Pupa 代码所在的目录，那里要先运行过 pnpm install。",
	);
	await expect(dialog).toContainText(
		"程序显示 Machine token 时，粘贴下面的令牌并按回车。",
	);
	await expect(dialog).toContainText("令牌只显示这一次");
	const row = dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" });
	await expect(row).toContainText("离线");
	await shot(ben.page, "machines-01-created");

	const machine = await machines.start(
		(await command.textContent()) ?? "",
		token,
	);
	await expect(row).toContainText("在线");
	const program = (name: string) =>
		row
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: name });
	await expect(program("Claude Code")).toContainText("可以正常使用");
	await expect(program("Codex")).toContainText("可以正常使用");
	await expect(program("Cursor")).toContainText("还不能用");
	await expect(program("Cursor")).toContainText(
		"Cursor 还没登录。请在这台电脑上运行 agent login，然后再重新连接。",
	);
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
	await expect(addAgent).toContainText(
		"交付里的每个人，包括以后加入的人，都能 @ 它在这台电脑上运行命令，花的是你的 Claude 额度。",
	);
	await addAgent.getByRole("radio", { name: "Codex", exact: true }).check();
	await expect(
		addAgent.getByRole("radio", { name: "Ben 的笔记本" }),
	).toHaveAccessibleDescription(/可以正常使用.*在这个交付的工作目录里工作/);
	await expect(addAgent).toContainText(
		"交付里的每个人，包括以后加入的人，都能 @ 它在这台电脑上运行命令，花的是你的 Codex 额度。",
	);
	await addAgent.getByLabel("名称").fill("Ben 的 Codex");
	await expect(addAgent.getByLabel("提及名")).toHaveValue("ben-codex");
	const consent = addAgent.getByRole("checkbox", {
		name: "我同意交付里的所有人让它在「Ben 的笔记本」上运行命令",
	});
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
		"Ben 的 Codex 加入了交付 · GPT-6.2 Sol · 在「Ben 的笔记本」上运行";
	await expect(timeline(page).getByText(joined)).toBeVisible();
	await expect(timeline(ben.page).getByText(joined)).toBeVisible();

	await send(ben.page, "@ben-codex 在项目目录里写一份说明");
	for (const viewer of [ben.page, page]) {
		const group = runGroup(viewer);
		await expect(group).toHaveAttribute("data-state", "succeeded");
		await expandRunGroup(group);
		await expect(runCard(viewer, "Ben 的 Codex")).toHaveAttribute(
			"data-state",
			"succeeded",
		);
		await expect(timeline(viewer)).toContainText(e2e.machineReply);
	}
	await shot(page, "machines-05-ana-sees-the-machine-run");
	if (delivery.workspaceDir === null) {
		throw new Error("The delivery has no workspace directory.");
	}
	expect(
		readFileSync(join(delivery.workspaceDir, e2e.machineFile.name), "utf8"),
	).toBe(e2e.machineFile.text);
	expect(existsSync(join(machine.projectDir, e2e.machineFile.name))).toBe(
		false,
	);

	await machine.stop();
	expect(machine.output()).not.toContain("ELIFECYCLE");
	const again = await openMachines();
	await expect(
		again.getByRole("listitem").filter({ hasText: "Ben 的笔记本" }),
	).toContainText("离线");
	await again.getByRole("button", { name: "完成" }).click();

	await send(ben.page, "@ben-codex 再写一次");
	for (const viewer of [ben.page, page]) {
		const group = runGroup(viewer).last();
		await expect(group).toHaveAttribute("data-state", "failed");
		await expect(group).toHaveAttribute("data-expanded", "false");
		await expect(timeline(viewer).locator(".run-conclusion")).toContainText(
			"「Ben 的笔记本」没有连接。请这台机器的主人在上面启动 Pupa 机器程序，然后再 @ 这个 Agent。",
		);
		await expandRunGroup(group);
		const failed = runCard(viewer, "Ben 的 Codex").last();
		await expect(failed).toHaveAttribute("data-state", "failed");
	}
	await shot(ben.page, "machines-06-offline-run");
});
