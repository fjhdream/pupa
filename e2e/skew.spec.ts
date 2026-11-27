import { expect, test } from "./people.ts";
import { messageFrom, roomTitle, send } from "./room.ts";

// pnpm e2e:skew runs this spec from the previous release, with that
// release's page and this checkout's server. Keep it to the core flow, and
// drive it through the page so it tests what an unrefreshed tab sends.

// Part of the scripted agent's reply, as the page renders it.
const reply = "共 13 个字节";

test("the core flow works through the page", async ({ page }) => {
	const title = "旧页面连新服务";
	await page.goto("/");
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const newDelivery = page.getByRole("dialog", { name: "新建交付" });
	await newDelivery.getByLabel("标题").fill(title);
	await newDelivery.getByRole("button", { name: "创建交付" }).click();
	await expect(roomTitle(page, title)).toBeVisible();

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toBeHidden();

	await send(page, "@claude 看一下工作目录");
	await expect(messageFrom(page, reply).first()).toBeVisible();
	await page.reload();
	await expect(roomTitle(page, title)).toBeVisible();
	await expect(messageFrom(page, reply).first()).toBeVisible();
});
