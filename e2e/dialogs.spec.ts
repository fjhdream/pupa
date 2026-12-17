import { expect, test } from "@playwright/test";
import { createDelivery, timeline } from "./room.ts";

test("opening another dialog replaces the one already open", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "对话框不叠放");
	await page.goto(`/d/${delivery.id}`);
	const addAgentButton = page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" });
	await addAgentButton.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await addAgent.getByRole("button", { name: "管理我的机器" }).click();

	const machines = page.getByRole("dialog", { name: "我的机器" });
	await expect(machines).toBeVisible();
	await expect(addAgent).toBeHidden();
	await expect(page.locator("dialog[open]")).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(page.locator("dialog[open]")).toHaveCount(0);
	await expect(addAgentButton).toBeFocused();

	await addAgentButton.click();
	await addAgent.getByRole("button", { name: "管理我的机器" }).click();
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.evaluate((button) => {
			button.click();
		});
	await expect(page.getByRole("dialog", { name: "新建交付" })).toBeVisible();
	await expect(machines).toBeHidden();
	await expect(addAgent).toBeHidden();
	await expect(page.locator("dialog[open]")).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(page.locator("dialog[open]")).toHaveCount(0);
});

test("a phone preview can open again after another dialog replaces it", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "预览让位");
	await page.goto(`/d/${delivery.id}`);
	const files = page.getByRole("region", { name: "房间产物" });
	await files.getByRole("button", { name: /交付文件/ }).click();
	await files.getByLabel("选择要上传的房间产物文件").setInputFiles({
		name: "说明.md",
		mimeType: "text/markdown",
		buffer: Buffer.from("# 稿\n\n一句。"),
	});
	const preview = timeline(page).getByRole("button", {
		name: "预览 说明.md v1",
	});
	await preview.click();
	await page.setViewportSize({ width: 320, height: 640 });
	const proof = page.getByRole("dialog", { name: /文件预览/ });
	await expect(proof).toBeVisible();
	await page
		.getByRole("button", { name: "添加 Agent", includeHidden: true })
		.evaluate((button) => {
			button.click();
		});
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await expect(addAgent).toBeVisible();
	await expect(addAgent.getByLabel("名称")).toBeFocused();
	await expect(page.locator("dialog[open]")).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(addAgent).toBeHidden();
	await preview.click();
	await expect(proof).toBeVisible();
});
