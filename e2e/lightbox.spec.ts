import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { createDelivery, timeline } from "./room.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

const sendImages = async (page: Page, names: readonly string[]) => {
	await page
		.locator('form.composer input[type="file"]')
		.setInputFiles(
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
	await expect(page.getByRole("dialog", { name: "添加 Agent" })).toHaveCount(0);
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
	await expect(page.getByRole("dialog", { name: "添加 Agent" })).toHaveCount(0);

	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
	await expect(thumb).toBeFocused();
	await expect(page.getByRole("dialog", { name: "添加 Agent" })).toHaveCount(0);
});

test("failed photos keep their slot, retry and download target the current image", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "看图恢复");
	await page.goto(`/d/${delivery.id}`);
	await sendImages(page, ["one.png", "two.png"]);
	const thumb = timeline(page).getByRole("button", {
		name: "one.png",
		exact: true,
	});
	const url = await thumb.locator("img").getAttribute("src");
	if (!url) throw new Error("Expected a loaded image");
	await page.route(`**${url}`, (route) => route.abort());
	await page.reload();
	await expect(timeline(page).getByText("图片加载失败")).toBeVisible();
	await thumb.click();
	const box = lightbox(page);
	await expect(box.getByRole("link", { name: "下载 one.png" })).toHaveAttribute(
		"href",
		url,
	);
	await page.keyboard.press("ArrowRight");
	await expect(box).toContainText("two.png");
	await page.keyboard.press("ArrowLeft");
	await page.unroute(`**${url}`);
	await box.getByRole("button", { name: "重试" }).click();
	await expect(box.locator("img")).toHaveAttribute("alt", "one.png");
	await expect(box.getByRole("button", { name: "关闭" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(thumb).toBeFocused();
});

test("a cited photo stays ahead of a new upload and an added result opens its version", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "保留图序");
	await page.goto(`/d/${delivery.id}`);
	await sendImages(page, ["a.png"]);
	const first = timeline(page).locator(".msg-thumb-card").first();
	await first.getByRole("button", { name: "再次引用" }).click();
	await page
		.locator("form.composer input[type=file]")
		.setInputFiles({ name: "b.png", mimeType: "image/png", buffer: png });
	await expect(page.locator('.thumb[data-status="ready"]')).toHaveCount(2);
	await page.getByRole("button", { name: "发送", exact: true }).click();
	await expect(
		timeline(page).locator(".msg-thumbs").last().locator(".thumb-name"),
	).toHaveText(["a.png", "b.png"]);
	const posts: string[] = [];
	page.on("request", (req) => {
		if (req.url().endsWith("/promote")) posts.push(req.url());
	});
	const hold = Promise.withResolvers<void>();
	await page.route(
		"**/promote",
		async (route) => {
			await hold.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	const second = timeline(page).locator(".msg-thumb-card").nth(1);
	try {
		await first.getByRole("button", { name: "收录为交付文件" }).click();
		await expect(first.getByRole("button", { name: "收录中…" })).toBeDisabled();
		await second.getByRole("button", { name: "收录为交付文件" }).click();
		await expect(
			second.getByRole("button", { name: "已收录 v1" }),
		).toBeEnabled();
	} finally {
		hold.resolve();
	}
	await first.getByRole("button", { name: "已收录 v1" }).click();
	await expect(page.getByRole("button", { name: "再发布一版" })).toHaveCount(2);
	await page.reload();
	await first.getByRole("button", { name: "已收录 v1" }).click();
	await expect(first.getByRole("button", { name: "再发布一版" })).toBeVisible();
	expect(posts).toHaveLength(2);
	await first.getByRole("button", { name: "再发布一版" }).click();
	await expect(first.getByRole("button", { name: "已收录 v2" })).toBeEnabled();
});
