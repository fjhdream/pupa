import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { createDelivery, timeline } from "./room.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

const sendImages = async (page: Page, names: readonly string[]) => {
	await page.locator('form.composer input[type="file"]').setInputFiles(
		names.map((name) => ({ name, mimeType: "image/png", buffer: png })),
	);
	await expect(page.locator('.thumb[data-status="ready"]')).toHaveCount(
		names.length,
	);
	await page.getByRole("button", { name: "发送" }).click();
	for (const name of names) {
		await expect(
			timeline(page).getByRole("button", { name, exact: true }),
		).toBeVisible();
	}
};

const lightbox = (page: Page) => page.locator(".lightbox");

const addAgent = (page: Page) =>
	page.locator("header").getByRole("button", { name: "添加 Agent" });

test("one image keeps Tab and Enter inside the lightbox", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "单图灯箱");
	await page.goto(`/d/${delivery.id}`);
	await sendImages(page, ["one.png"]);

	const thumb = timeline(page).getByRole("button", { name: "one.png" });
	await thumb.click();
	const close = lightbox(page).getByRole("button", {
		name: "关闭",
		description: "关闭",
	});
	await expect(close).toBeFocused();

	await page.keyboard.press("Tab");
	await expect(close).toBeFocused();
	await expect(addAgent(page)).not.toBeFocused();

	await page.keyboard.press("Enter");
	await expect(page.getByRole("dialog", { name: "添加 Agent" })).toHaveCount(
		0,
	);
	await expect(lightbox(page)).toHaveCount(0);
	await expect(thumb).toBeFocused();
});

test("several images cycle focus and return it to the opened thumbnail", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "多图灯箱");
	await page.goto(`/d/${delivery.id}`);
	await sendImages(page, ["one.png", "two.png"]);

	const thumb = timeline(page).getByRole("button", { name: "one.png" });
	await thumb.click();
	const box = lightbox(page);
	const close = box.getByRole("button", {
		name: "关闭",
		description: "关闭",
	});
	const previous = box.getByRole("button", { name: "上一张" });
	const next = box.getByRole("button", { name: "下一张" });
	await expect(close).toBeFocused();
	await expect(box).toContainText("one.png");

	const closeBox = await close.boundingBox();
	const nextBox = await next.boundingBox();
	expect(closeBox).not.toBeNull();
	expect(nextBox).not.toBeNull();
	if (closeBox !== null && nextBox !== null) {
		expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(nextBox.y);
	}

	await page.keyboard.press("Tab");
	await expect(previous).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(next).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(close).toBeFocused();
	await expect(addAgent(page)).not.toBeFocused();

	await page.keyboard.press("Shift+Tab");
	await expect(next).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(box).toContainText("two.png");
	await expect(page.getByRole("dialog", { name: "添加 Agent" })).toHaveCount(
		0,
	);

	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
	await expect(thumb).toBeFocused();
	await expect(page.getByRole("dialog", { name: "添加 Agent" })).toHaveCount(
		0,
	);
});
