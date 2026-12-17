import { expect, test } from "@playwright/test";
import { createDelivery } from "./room.ts";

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
