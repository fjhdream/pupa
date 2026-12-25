import { expect, test } from "@playwright/test";
import { createDelivery, send, timeline } from "./room.ts";

test("review versions beside the conversation and return from mobile proof", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "Pupa 2.0 发布说明");
	// Don’t let the test harness supply the version missing from a native link.
	await page.context().setExtraHTTPHeaders({});
	await page.goto(`/d/${delivery.id}`);
	const directory = page.getByRole("navigation", { name: "交付", exact: true });
	const files = page.getByRole("region", { name: "房间产物" });
	const upload = async (version: number, text: string) => {
		await files.getByRole("button", { name: /交付文件/ }).click();
		await files.getByLabel("选择要上传的房间产物文件").setInputFiles({
			name: "发布说明.md",
			mimeType: "text/markdown",
			buffer: Buffer.from(text),
		});
		const name = `预览 发布说明.md v${version}`;
		await expect(files.getByRole("button", { name })).toBeVisible();
		await page.getByRole("button", { name: "讨论", exact: true }).click();
		await timeline(page).getByRole("button", { name }).click();
	};
	const status = (key: string) =>
		directory.locator(`[data-review="${key}"] [aria-current="page"]`);
	await expect(status("working")).toHaveText(delivery.title);
	await upload(
		1,
		"# 初稿\n\n请在开幕前[报名](https://example.com/1)。\n\n![示例](a.png)",
	);
	const proof = page.getByRole("complementary", { name: /文件预览/ });
	await expect(proof.getByRole("heading", { name: "初稿" })).toBeVisible();
	await expect(proof.locator(".proof-content p").first()).toHaveText(
		/^请在开幕前报名1。链接1/,
	);
	await expect(proof.locator(".proof-reference > bdi")).toHaveText([
		"https://example.com/1",
		"a.png",
	]);
	await expect(
		proof.locator(".proof-content a, .proof-content img"),
	).toHaveCount(0);
	await expect(status("review")).toBeVisible();
	await proof.getByRole("button", { name: "仅设 v1 为文件终稿" }).click();
	await expect(status("final")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(proof).not.toBeAttached();
	await upload(
		2,
		"# Pupa 2.0\n\n下班前，在电脑上交给 Agent 的任务，回家路上就能用手机看稿。\n\n## 换台设备，接着做\n\n打开同一个房间，就能查看进度、补充要求。\n\n## 把选中的一版定为终稿\n\n之前的版本和讨论都会保留。",
	);
	await expect(status("review")).toBeVisible();
	await expect(proof.getByRole("heading", { name: "Pupa 2.0" })).toBeVisible();
	await page.screenshot({ path: "e2e/screenshots/print-review.png" });
	const select = proof.getByLabel("选择文件版本");
	await select.selectOption({ index: 1 });
	await expect(
		timeline(page).getByRole("button", { name: "预览 发布说明.md v1" }),
	).toHaveAttribute("aria-current", "true");
	await expect(proof.getByRole("heading", { name: "初稿" })).toBeVisible();
	await expect(proof.getByText("终稿", { exact: true })).toBeVisible();
	await select.selectOption({ index: 0 });
	await expect(proof.getByText("终稿", { exact: true })).not.toBeVisible();
	await page.setViewportSize({ width: 320, height: 640 });
	const modal = page.getByRole("dialog", { name: /文件预览/ });
	await expect(modal.getByRole("heading", { name: "Pupa 2.0" })).toBeVisible();
	await expect
		.poll(() => modal.evaluate((el) => el.scrollWidth - el.clientWidth))
		.toBe(0);
	await modal.getByRole("button", { name: "查看当前终稿 v1" }).click();
	await expect(modal.locator(".proof-stamp")).toBeVisible();
	await modal.getByLabel("选择文件版本").selectOption({ index: 0 });
	const change = modal.getByRole("button", { name: "仅设 v2 为文件终稿" });
	const finalize = modal.getByRole("button", { name: "采纳 v2 并定稿交付" });
	await expect(change).toHaveCount(1);
	await expect(finalize).toBeVisible();
	const fileBox = await change.boundingBox();
	const bothBox = await finalize.boundingBox();
	const download = await modal
		.getByRole("link", { name: /下载/ })
		.boundingBox();
	if (!fileBox || !bothBox || !download) throw new Error("缺少预览操作");
	expect(download.y + download.height).toBeLessThanOrEqual(fileBox.y);
	expect(fileBox.y + fileBox.height).toBeLessThanOrEqual(bothBox.y);
	expect([fileBox.x, fileBox.width]).toEqual([bothBox.x, bothBox.width]);
	expect(Math.min(fileBox.height, bothBox.height)).toBeGreaterThanOrEqual(44);
	await expect(modal.locator(".proof-actions .button-primary")).toHaveCount(1);
	await finalize.click();
	const seal = page.getByRole("dialog", { name: "定稿第 1 版？" });
	await expect(seal).toContainText(/文件终稿.*v1.*v2/);
	await expect(seal.getByRole("button", { name: "取消" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(finalize).toBeFocused();
	await change.click();
	const confirm = page.getByRole("dialog", { name: "将 v2 设为终稿？" });
	await expect(confirm).toContainText(/当前终稿 v1.*新终稿 v2.*原版本仍可回看/);
	await confirm.getByRole("button", { name: "取消" }).click();
	await expect(change).toBeFocused();
	await change.click();
	await confirm.getByRole("button", { name: "设为终稿 v2" }).click();
	await expect(modal.getByText("终稿", { exact: true })).toBeVisible();
	await page.screenshot({ path: "e2e/screenshots/print-phone.png" });
	await page.keyboard.press("Escape");
	await expect(modal).not.toBeAttached();
	await expect(timeline(page)).toBeVisible();
	await page.setViewportSize({ width: 1280, height: 820 });
	await page.reload();
	await expect(status("final")).toHaveText(delivery.title);
	await expect(timeline(page)).toContainText("采纳了《发布说明.md》v1");
	await expect(timeline(page)).toContainText(
		"将《发布说明.md》的终稿从 v1 改为 v2",
	);
	await timeline(page)
		.getByRole("button", { name: "预览 发布说明.md v2" })
		.click();
	await expect(proof.getByText("终稿", { exact: true })).toBeVisible();
	await page.emulateMedia({ colorScheme: "dark" });
	await expect(proof.getByRole("heading", { name: "Pupa 2.0" })).toBeVisible();
	await page.screenshot({ path: "e2e/screenshots/print-dark.png" });
});

test("built Markdown keeps table alignment, task lists and accessible footnotes", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "排版核对");
	await page.goto(`/d/${delivery.id}`);
	await send(
		page,
		[
			"| 版本 |",
			"| ---: |",
			"| v2 |",
			"",
			"- [x] 已核对",
			"",
			"依据[^1] <b>保留原文</b>",
			"",
			"[^1]: 编辑约定",
		].join("\n"),
	);
	const text = page.locator(".message .prose").last();
	await expect(text.locator("td")).toHaveCSS("text-align", "right");
	await expect(text.locator(".task-list-item input")).toBeChecked();
	await expect(text.locator("[data-footnote-ref]")).toHaveAttribute(
		"aria-describedby",
		"footnote-label",
	);
	await expect(text.locator("[data-footnote-backref]")).toHaveAttribute(
		"aria-label",
		/.+/,
	);
	await expect(text).toContainText("<b>保留原文</b>");
	await expect(text.locator("b")).toHaveCount(0);
});

test("preview actions stay in place from loading through failure and retry", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "预览位置");
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto(`/d/${id}`);
	const files = page.locator(".artifact-card");
	await files.locator(".artifact-compact-toggle").click();
	await files.locator("input[type=file]").setInputFiles({
		name: "one.md",
		mimeType: "text/markdown",
		buffer: Buffer.from("# 正文"),
	});
	const first = Promise.withResolvers<void>();
	await page.route(
		"**/artifacts/*",
		async (route) => {
			await first.promise;
			await route.abort("connectionfailed");
		},
		{ times: 1 },
	);
	await files.getByRole("button", { name: "预览 one.md v1" }).click();
	const proof = page.locator(".artifact-proof");
	function positions() {
		return proof.locator(".proof-actions > .button").evaluateAll((buttons) =>
			buttons.map((button) => {
				const { x, y, width, height } = button.getBoundingClientRect();
				return { x, y, width, height };
			}),
		);
	}
	const sign = proof.getByRole("button", { name: "采纳 v1 并定稿交付" });
	await expect(sign).toBeDisabled();
	await expect(
		proof.getByRole("button", { name: "打开交付印本" }),
	).toBeEnabled();
	const initial = await positions();
	expect(initial).toHaveLength(4);
	expect(
		initial.every(({ width, height }) => width >= 44 && height >= 44),
	).toBe(true);
	first.resolve();
	const retry = proof.getByRole("button", { name: "重新加载" });
	await expect(retry).toBeVisible();
	await expect(sign).toBeDisabled();
	expect(await positions()).toEqual(initial);
	await retry.click();
	await expect(sign).toBeEnabled();
	expect(await positions()).toEqual(initial);
	await proof.getByRole("button", { name: "打开交付印本" }).click();
	await expect(page.getByLabel("交付摘要")).toBeVisible();
	await expect(page.locator(".proof-stamp")).toHaveCount(0);
});
