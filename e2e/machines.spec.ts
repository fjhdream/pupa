import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { idPrefix } from "../packages/contract/src/ids.ts";
import { openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import {
	composer,
	createDelivery,
	expandRunGroup,
	expectUnmentionable,
	runCard,
	runGroup,
	send,
	shot,
	timeline,
} from "./room.ts";

test("a member runs an agent on their own machine, and an agent on a stopped machine cannot be mentioned", async ({
	page,
	request,
	people,
	machines,
	baseURL,
}) => {
	const delivery = await createDelivery(request, "在我的电脑上跑");
	const ben = await people.join(delivery, "Ben Okafor");
	const openMachines = () => openMachinesDialog(ben.page);

	const dialog = await openMachines();
	await expect(dialog).toContainText("还没有机器");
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
		"在目标电脑的 Pupa 目录先运行 pnpm install，再替换命令中的目录。",
	);
	await expect(dialog).toContainText(
		"看到 Machine token 时粘贴令牌并回车，输入不会显示。",
	);
	await expect(dialog).toContainText("--mount 名称=路径");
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
	await expect(program("Claude Code")).toContainText("可用");
	await expect(program("Codex")).toContainText("可用");
	await expect(program("Grok CLI")).toContainText("还不能用");
	await expect(program("Grok CLI")).toContainText(
		"Grok CLI 还没登录。请在这台电脑上运行 grok login，然后再重新连接。",
	);
	await shot(ben.page, "machines-02-online");
	await ben.page.emulateMedia({ colorScheme: "dark" });
	await shot(ben.page, "machines-03-online-dark");
	await ben.page.emulateMedia({ colorScheme: "light" });
	await dialog.getByRole("button", { name: "完成" }).click();
	await expect(dialog).toBeHidden();

	const addButton = ben.page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" });
	await addButton.click();
	const addAgent = ben.page.getByRole("dialog", { name: "添加 Agent" });
	await expect(addAgent.getByRole("radio", { name: "服务器" })).toHaveCount(0);
	await expect(
		addAgent.getByRole("radio", { name: "Ben 的笔记本" }),
	).toBeChecked();
	await expect(
		addAgent.getByRole("radio", { name: "Ben 的笔记本" }),
	).toHaveAccessibleDescription(/在线/);
	await expect(addAgent).toContainText(
		"所有成员（含以后加入者）都能在此机执行命令，消耗你的 Claude 额度。",
	);
	await addAgent.getByRole("radio", { name: "Codex", exact: true }).check();
	await expect(
		addAgent.getByRole("radio", { name: "Ben 的笔记本" }),
	).toHaveAccessibleDescription(/在线.*可以正常使用/);
	await expect(addAgent).toContainText(
		"所有成员（含以后加入者）都能在此机执行命令，消耗你的 Codex 额度。",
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
		"Ben 的 Codex 加入了交付 · GPT-6.3 Astra · 在「Ben 的笔记本」上运行";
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
	const workspaceIds = readdirSync(machine.workspacesRoot).filter((entry) =>
		entry.startsWith(`${idPrefix.workspace}_`),
	);
	expect(workspaceIds).toHaveLength(1);
	expect(
		readFileSync(
			join(machine.workspacesRoot, workspaceIds[0] ?? "", e2e.machineFile.name),
			"utf8",
		),
	).toBe(e2e.machineFile.text);
	expect(existsSync(join(machine.projectDir, e2e.machineFile.name))).toBe(
		false,
	);

	await expect(composer(ben.page)).toHaveAttribute(
		"placeholder",
		"用 @ben-codex 交办",
	);
	await machine.stop();
	expect(machine.output()).not.toContain("ELIFECYCLE");
	const again = await openMachines();
	await expect(
		again.getByRole("listitem").filter({ hasText: "Ben 的笔记本" }),
	).toContainText("离线");
	await again.getByRole("button", { name: "完成" }).click();

	await expectUnmentionable(ben.page, delivery.id, {
		handle: "ben-codex",
		badge: "离线",
		hint: "「Ben 的笔记本」还没连上。请先在那台电脑上启动机器程序，连上后再试。",
	});
	await expect(composer(ben.page)).toHaveAttribute("placeholder", "写消息…");
	await shot(ben.page, "machines-06-offline-agent");
	await addButton.click();
	await expect(
		addAgent.getByRole("radio", { name: "Ben 的笔记本" }),
	).toHaveAccessibleDescription("离线");
});
