import { expect, test } from "@playwright/test";
import { createDelivery, send } from "./room.ts";

test("窄屏逐张重试，关闭预览后完整显示原缩略图", async ({ page, request }) => {
	const delivery = await createDelivery(request, "截图校对");
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto(`/d/${delivery.id}`);
	const input = page.locator(".composer input[type=file]");
	await expect(input).toBeAttached();
	const route = "**/images/uploads";
	await page.route(route, (request) => request.abort());
	const files = [];
	for (const [name, width, height] of [
		["横图.png", 320, 12],
		["长图.png", 12, 320],
	] as const) {
		files.push({
			name,
			mimeType: "image/png",
			buffer: await page.screenshot({ clip: { x: 0, y: 0, width, height } }),
		});
	}
	await input.setInputFiles(files);
	await expect(page.locator(".thumb-name")).toHaveText(
		files.map((f) => f.name),
	);
	await expect(page.locator(".thumb-status .st")).toHaveText([
		"上传失败",
		"上传失败",
	]);
	await expect(page.locator(".composer-error")).toHaveCount(0);
	const tray = page.locator(".attach-tray");
	expect(await tray.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
		true,
	);
	const rows = tray.locator(".thumb-wrap");
	expect(
		await rows.evaluateAll(
			([a, b]) =>
				a &&
				b &&
				a.getBoundingClientRect().bottom <= b.getBoundingClientRect().top,
		),
	).toBe(true);
	await expect(tray.getByRole("button")).toHaveCount(4);
	for (const button of await tray.getByRole("button").all()) {
		await expect(button).toBeInViewport({ ratio: 1 });
		const box = await button.boundingBox();
		expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(
			44,
		);
	}
	await expect(tray.locator("img").first()).toHaveCSS("object-fit", "contain");
	await page.unroute(route);
	for (const file of files) {
		const retry = page.getByRole("button", {
			name: `重试上传「${file.name}」`,
		});
		await retry.press("Enter");
		await expect(
			page.getByRole("button", { name: `移除图片「${file.name}」` }),
		).toBeFocused();
	}
	await expect(page.locator('.thumb[data-status="ready"]')).toHaveCount(2);
	await send(page, "逐行核对\n".repeat(30));
	const thumb = page.locator(".msg-thumb").first();
	await expect(thumb.locator("img")).toHaveCSS("object-fit", "contain");
	await thumb.press("Enter");
	const controls = page.locator(".lightbox-frame").getByRole("button");
	await expect(controls).toHaveCount(3);
	for (const button of await controls.all()) {
		await expect(button).toBeFocused();
		await expect(button).toHaveCSS("outline-style", "solid");
		await expect(button).toHaveCSS("outline-offset", "-4px");
		await page.keyboard.press("Tab");
	}
	for (const image of files) {
		const preview = page.locator(".lightbox-frame");
		await expect(preview.locator("img")).toHaveAttribute("alt", image.name);
		await expect(preview.locator("img")).toBeInViewport({ ratio: 1 });
		for (const button of await controls.all()) {
			await expect(button).toBeInViewport({ ratio: 1 });
			const bounds = await button.boundingBox();
			expect(bounds && bounds.x + bounds.width).toBeLessThanOrEqual(312);
			expect(bounds?.x).toBeGreaterThanOrEqual(8);
			expect(bounds?.width).toBeGreaterThanOrEqual(44);
			expect(bounds?.height).toBeGreaterThanOrEqual(44);
		}
		await page.locator(".lightbox-next").click();
	}
	await page.locator(".lightbox-prev").click();
	await expect(page.locator(".lightbox-frame img")).toHaveAttribute(
		"alt",
		"长图.png",
	);
	await page.locator(".lightbox-close").click();
	await expect(thumb).toBeFocused();
	await thumb.press("Enter");
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.locator(".timeline").evaluate((el) => el.scrollTo(0, 0));
	await page.keyboard.press("Escape");
	await expect(thumb).toBeFocused();
	await expect(thumb).toHaveCSS("outline-style", "solid");
	await expect
		.poll(() =>
			thumb.evaluate((el) => {
				const rect = el.getBoundingClientRect();
				const pane = el.closest(".timeline")?.getBoundingClientRect();
				return (
					pane && rect.top >= pane.top + 4 && rect.bottom <= pane.bottom - 4
				);
			}),
		)
		.toBe(true);
	await input.setInputFiles(files);
	const buttons = tray.locator(".thumb-remove");
	await buttons.first().press("Enter");
	await expect(buttons).toHaveCount(1);
	await expect(buttons.first()).toBeFocused();
	await buttons.first().press("Enter");
	await expect(page.getByRole("textbox", { name: "消息" })).toBeFocused();
});

test("paste reports unsupported files and permanent upload errors require replacement", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "粘贴失败");
	await page.goto(`/d/${delivery.id}`);
	const field = page.getByRole("textbox", { name: "消息" });
	await field.waitFor();
	await page.evaluate(`(() => {
		const element = document.querySelector(".composer textarea");
		const data = new DataTransfer();
		data.items.add(new File(["bad"], "bad.zip", { type: "application/zip" }));
		element.dispatchEvent(
			new ClipboardEvent("paste", {
				clipboardData: data,
				bubbles: true,
				cancelable: true,
			}),
		);
	})()`);
	await expect(page.locator(".composer-error")).toContainText("bad.zip");
	await page.route("**/images/uploads", (route) =>
		route.fulfill({
			status: 400,
			json: { error: { code: "invalid_request", message: "Invalid image" } },
		}),
	);
	await page.locator(".composer input[type=file]").setInputFiles({
		name: "invalid.png",
		mimeType: "image/png",
		buffer: Buffer.from("invalid"),
	});
	await expect(page.locator(".attach-tray")).toContainText("请换个文件");
	await expect(page.getByRole("button", { name: /重试上传/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /移除图片/ })).toBeEnabled();
});
