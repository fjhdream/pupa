import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import { composer, createDelivery, timeline } from "./room.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const mp3 = Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00");

const audioRefusal =
	"「Antigravity Claude」不支持音频，这条没有发出去。请去掉音频，或改用一个支持音频的 Agent。";

test("Antigravity cannot be added until agy models lists a row", async ({
	page,
	request,
	machines,
}) => {
	const delivery = await createDelivery(request, "Antigravity 还不能用");
	await page.goto(`/d/${delivery.id}`);
	const dialog = await openMachinesDialog(page);
	// Machines stay on the user. thinking.spec.ts also adds「这台笔记本」.
	const machineName = "Antigravity 未登录";
	await dialog.getByLabel("机器名称").fill(machineName);
	await dialog.getByRole("button", { name: "添加机器" }).click();
	const token = await dialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command =
		(await dialog
			.getByRole("figure", { name: "启动命令" })
			.locator("pre")
			.textContent()) ?? "";
	expect(process.env.PUPA_E2E_AGY_READY).toBeUndefined();
	await machines.start(command, token);
	const row = dialog.getByRole("listitem").filter({ hasText: machineName });
	const program = (name: string) =>
		row
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: name });
	await expect(program("Codex")).toContainText("可用");
	await expect(program("Grok CLI")).toContainText("还不能用");
	await expect(program("Antigravity CLI")).toContainText("还不能用");
	await expect(program("Antigravity CLI")).toContainText(
		"Antigravity CLI 还没登录。请在这台电脑上运行 agy 完成登录，然后再重新连接。",
	);
	await dialog.getByRole("button", { name: "完成" }).click();

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const add = page.getByRole("dialog", { name: "添加 Agent" });
	await add
		.getByRole("radio", { name: "Antigravity CLI", exact: true })
		.check();
	await expect(add.getByRole("button", { name: "添加 Agent" })).toBeDisabled();
	await expect(add).toContainText("还不能用");
	await add.getByRole("radio", { name: "Grok CLI", exact: true }).check();
	await add.getByText("高级设置").click();
	await expect(add.getByRole("button", { name: /思考强度/ })).toHaveCount(0);
	await expect(add.getByRole("button", { name: /速度/ })).toHaveCount(0);
	await expect(add.getByRole("button", { name: /超级编码/ })).toHaveCount(0);
});

test("a ready Antigravity agent keeps base flags, confirms the risky flag, sends images over ACP, and blocks unsupported audio on Claude", async ({
	page,
	request,
	machines,
}) => {
	test.setTimeout(90_000);
	const delivery = await createDelivery(request, "Antigravity 可用");
	await page.setViewportSize({ width: 1280, height: 1800 });
	await page.goto(`/d/${delivery.id}`);
	const machinesDialog = await openMachinesDialog(page);
	const machineName = "Antigravity 的电脑";
	await machinesDialog.getByLabel("机器名称").fill(machineName);
	await machinesDialog.getByRole("button", { name: "添加机器" }).click();
	const token = await machinesDialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command =
		(await machinesDialog
			.getByRole("figure", { name: "启动命令" })
			.locator("pre")
			.textContent()) ?? "";
	process.env.PUPA_E2E_AGY_READY = "1";
	let machine: Awaited<ReturnType<typeof machines.start>>;
	try {
		machine = await machines.start(command, token);
	} finally {
		delete process.env.PUPA_E2E_AGY_READY;
	}
	const row = machinesDialog
		.getByRole("listitem")
		.filter({ hasText: machineName });
	await expect(
		row
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: "Antigravity CLI" }),
	).toContainText("可用");
	await expect(
		row
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: "Grok CLI" }),
	).toContainText("还不能用");
	await machinesDialog.getByRole("button", { name: "完成" }).click();

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	await dialog
		.getByRole("radio", { name: "Antigravity CLI", exact: true })
		.check();
	await expect(dialog.getByLabel("名称")).toHaveValue("Antigravity");
	await expect(dialog.getByLabel("模型")).toContainText(
		"Gemini 4 Hydrogen（默认）",
	);
	await dialog.getByText("高级设置").click();
	await expect(dialog.getByRole("button", { name: /速度/ })).toHaveCount(0);
	await expect(dialog.getByRole("button", { name: /超级编码/ })).toHaveCount(0);
	const permissions = dialog.getByRole("group", { name: "运行权限" });
	await expect(
		permissions.getByRole("button", { name: /运行模式/ }),
	).toContainText("auto");
	await expect(permissions.getByRole("button", { name: /沙箱/ })).toHaveCount(
		0,
	);
	await expect(
		permissions.getByRole("button", { name: /额外授权/ }),
	).toHaveCount(0);

	await dialog.getByLabel("模型").selectOption({ label: "Claude Sonnet 5.5" });
	await expect(dialog.getByLabel("模型")).not.toContainText(
		"Sonnet 5.5（默认）",
	);
	const effort = dialog.getByRole("button", { name: /思考强度/ });
	await effort.click();
	await dialog.getByRole("radio", { name: "high", exact: true }).check();
	await dialog
		.getByLabel("模型")
		.selectOption({ label: "Orchestrator (Carbon)" });
	await expect(dialog).toContainText("这个模型没有high。");
	await expect(dialog.getByRole("button", { name: /思考强度/ })).toHaveCount(0);
	await dialog
		.getByLabel("模型")
		.selectOption({ label: "Gemini 4 Hydrogen（默认）" });
	const hydrogenEffort = dialog.getByRole("button", { name: /思考强度/ });
	if ((await hydrogenEffort.getAttribute("aria-expanded")) !== "true") {
		await hydrogenEffort.click();
	}
	await dialog.getByRole("radio", { name: "xhigh", exact: true }).check();

	await permissions.getByRole("button", { name: /跳过权限检查/ }).click();
	await permissions
		.getByRole("checkbox", { name: /--dangerously-skip-permissions/ })
		.check();
	await expect(dialog.getByText("这是高风险选项。")).toBeVisible();
	await expect(dialog).toContainText(
		"会自动批准每一次工具调用，包括写文件和执行命令。",
	);
	await expect(dialog.getByText("高风险").first()).toBeVisible();
	const submit = dialog.getByRole("button", { name: "添加 Agent" });
	await expect(submit).toBeDisabled();
	await dialog
		.getByRole("checkbox", { name: /我了解放宽或关闭这些限制/ })
		.check();
	await dialog
		.getByRole("radio", { name: machineName, description: /可以正常使用/ })
		.check();
	await dialog
		.getByRole("checkbox", {
			name: `我同意交付里的所有人让它在「${machineName}」上运行命令`,
		})
		.check();
	const sent = page.waitForRequest(
		(call) => call.method() === "POST" && call.url().includes("/agents"),
	);
	await submit.click();
	const body = (await sent).postDataJSON() as {
		runner: string;
		model: string;
		thinking: { runner: string; effort: string };
		permissions: { mode: string; dangerouslySkipPermissions: boolean };
		acceptsRisk?: boolean;
	};
	expect(body.runner).toBe("antigravity");
	expect(body.model).toBe("gemini-4-hydrogen");
	expect(body.thinking).toEqual({ runner: "antigravity", effort: "xhigh" });
	expect(body.permissions).toEqual({
		mode: "auto",
		dangerouslySkipPermissions: true,
	});
	expect(body.acceptsRisk).toBe(true);
	await expect(dialog).toBeHidden();
	await expect(timeline(page)).toContainText(
		`Antigravity 加入了交付 · Gemini 4 Hydrogen · 在「${machineName}」上运行`,
	);

	await page.locator('form.composer input[type="file"]').setInputFiles({
		name: "dot.png",
		mimeType: "image/png",
		buffer: png,
	});
	await expect(page.locator('.thumb[data-status="ready"]')).toBeVisible();
	await composer(page).fill("@antigravity 看这张图");
	await expect(page.getByRole("button", { name: "发送" })).toBeEnabled();
	await composer(page).press("Enter");
	await expect(timeline(page)).toContainText("@antigravity 看这张图");
	await expect(timeline(page)).toContainText(e2e.machineReply);
	const hasMarker = (dir: string, filename: string): boolean => {
		if (!existsSync(dir)) return false;
		if (existsSync(join(dir, filename))) return true;
		return readdirSync(dir, { withFileTypes: true }).some(
			(entry) =>
				entry.isDirectory() && hasMarker(join(dir, entry.name), filename),
		);
	};
	expect(hasMarker(machine.workspacesRoot, "agy-acp-invoked.txt")).toBe(true);

	// Antigravity Claude models do not accept audio; sending audio is blocked before launch.
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const secondDialog = page.getByRole("dialog", { name: "添加 Agent" });
	await secondDialog
		.getByRole("radio", { name: "Antigravity CLI", exact: true })
		.check();
	await secondDialog.getByLabel("名称").fill("Antigravity Claude");
	await secondDialog
		.getByLabel("模型")
		.selectOption({ label: "Claude Sonnet 5.5" });
	await secondDialog
		.getByRole("radio", { name: machineName, description: /可以正常使用/ })
		.check();
	await secondDialog
		.getByRole("checkbox", {
			name: `我同意交付里的所有人让它在「${machineName}」上运行命令`,
		})
		.check();
	await secondDialog.getByRole("button", { name: "添加 Agent" }).click();
	await expect(secondDialog).toBeHidden();

	await page.locator('form.composer input[type="file"]').setInputFiles({
		name: "clip.mp3",
		mimeType: "audio/mpeg",
		buffer: mp3,
	});
	await expect(page.locator('.draft-file[data-status="ready"]')).toBeVisible();
	await composer(page).fill("@antigravity-claude 听这个");
	await expect(page.getByRole("alert")).toContainText(audioRefusal);
	await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();
	await composer(page).press("Enter");
	await expect(timeline(page)).not.toContainText("@antigravity-claude 听这个");
});
