import { expect, test } from "@playwright/test";
import { createDelivery, send } from "./room.ts";

test("Escape closes the image and keeps the agreement draft", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "约定配图");
	await page.context().setExtraHTTPHeaders({});
	await page.goto(`/d/${delivery.id}`);
	await page.locator('.composer-frame input[type="file"]').setInputFiles({
		name: "示意图.png",
		mimeType: "image/png",
		buffer: Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
			"base64",
		),
	});
	await expect(page.locator('.thumb[data-status="ready"]')).toBeVisible();
	await send(page, "请看配图");
	const card = page.getByRole("region", { name: "共享约定" });
	await card.getByRole("button", { name: "完整约定" }).click();
	await card.getByRole("button", { name: "修改眼前这一步" }).click();
	const draft = card.getByRole("textbox", { name: "眼前这一步" });
	await draft.fill("保留这份草稿");
	const thumb = page.locator(".msg-thumb");
	await expect(thumb.locator("img")).toHaveJSProperty("naturalWidth", 1);
	await thumb.click();
	await expect(page.locator(".lightbox-close")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(thumb).toBeFocused();
	await expect(draft).toHaveValue("保留这份草稿");
});

test("the drawer wraps focus, yields to menus and resets on resize", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "交付列表键盘操作");
	await page.setViewportSize({ width: 390, height: 800 });
	await page.goto(`/d/${delivery.id}`);
	const toggle = page.getByRole("button", { name: "打开交付列表" });
	const drawer = page.getByRole("dialog", { name: "交付列表" });
	const close = drawer.getByRole("button", { name: "关闭交付列表" });
	const account = drawer.locator(".account-trigger");
	await toggle.click();
	await expect(close).toBeFocused();
	await expect(page.locator("main")).toHaveJSProperty("inert", true);
	await page.keyboard.press("Shift+Tab");
	await expect(account).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(close).toBeFocused();
	await account.click();
	const menu = page.getByRole("dialog", { name: "账号菜单" });
	await expect(menu).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(menu).toBeHidden();
	await expect(account).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(toggle).toBeFocused();
	await toggle.click();
	await page.mouse.click(380, 400);
	await expect(toggle).toBeFocused();
	await toggle.click();
	await account.click();
	await page.setViewportSize({ width: 1200, height: 800 });
	await expect(page.locator("main")).toHaveJSProperty("inert", false);
	await expect(menu).toBeHidden();
	await page.setViewportSize({ width: 390, height: 800 });
	await expect(page.locator(".sidebar")).toBeHidden();
});
