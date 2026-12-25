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

test("creation stays bound to the current team and submits once even when the list lags", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "原交付");
	await page.goto(`/d/${delivery.id}`);
	await expect(
		page.locator('.delivery-link[aria-current="page"]'),
	).toBeVisible();
	const org = await page.locator(".org-trigger").textContent();
	expect(org).toBeTruthy();
	await page.locator(".sidebar > .nav-button").click();
	const dialog = page.getByRole("dialog", { name: "新建交付" });
	await expect(dialog).toContainText(org?.trim() ?? "");
	const title = dialog.getByLabel("标题");
	await title.fill("同一次决定");
	let posts = 0;
	const pending = Promise.withResolvers<void>();
	await page.route("**/api/orgs/*/deliveries", async (route) => {
		if (route.request().method() === "POST") {
			posts++;
			const response = await route.fetch();
			await pending.promise;
			await route.fulfill({ response });
		} else {
			await route.abort();
		}
	});
	await title.press("Enter");
	await expect(dialog).toHaveAttribute("aria-busy", "true");
	await expect(title).not.toBeEditable();
	await title.press("Enter");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeVisible();
	pending.resolve();
	await expect(dialog).toBeHidden();
	await expect(page.locator(".room-header")).toContainText("同一次决定");
	await expect(
		page.locator(".sidebar").getByRole("button", { name: "重试" }),
	).toBeVisible();
	await page.unroute("**/api/orgs/*/deliveries");
	await page.locator(".sidebar").getByRole("button", { name: "重试" }).click();
	await expect(page.locator('.delivery-link[aria-current="page"]')).toHaveText(
		"同一次决定",
	);
	expect(posts).toBe(1);
});

test("a late creation updates the list after Back without closing another draft", async ({
	page,
	request,
}) => {
	const a = await createDelivery(request, "退回的交付");
	const b = await createDelivery(request, "切换后的交付");
	await page.goto(`/d/${a.id}`);
	await page.locator(`.delivery-link[href="/d/${b.id}"]`).click();
	await expect(page.locator(".room-header")).toContainText(b.title);
	const pending = Promise.withResolvers<void>();
	const created = Promise.withResolvers<void>();
	await page.route("**/api/orgs/*/deliveries", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		const response = await route.fetch();
		created.resolve();
		await pending.promise;
		await route.fulfill({ response });
	});
	const create = page.locator(".sidebar > .nav-button");
	const dialog = page.getByRole("dialog", { name: "新建交付" });
	const title = dialog.getByLabel("标题");
	await create.click();
	await title.fill("晚到的交付");
	await title.press("Enter");
	await created.promise;
	await page.goBack();
	await expect(dialog).toBeHidden();
	await create.click();
	await title.fill("下一份草稿");
	pending.resolve();
	await expect(
		page.locator(".delivery-link").filter({ hasText: "晚到的交付" }),
	).toHaveCount(1);
	await expect(title).toHaveValue("下一份草稿");
	await expect(page).toHaveURL(`/d/${a.id}`);
});
