import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
	contractHeader,
	contractVersion,
} from "../packages/contract/src/version.ts";
import { createDelivery } from "./room.ts";

const notes = "hello-from-clean-room";

const uploadNotes = async (page: Page) => {
	await page.getByLabel("选择要上传的房间产物文件").setInputFiles({
		name: "notes.txt",
		mimeType: "text/plain",
		buffer: Buffer.from(notes),
	});
	await expect(
		page.getByRole("article", { name: "产物 notes.txt" }),
	).toContainText("v1");
};

const dropContractHeader = async (page: Page) => {
	await page.route(
		/\/api\/deliveries\/[^/]+\/artifacts\/art_/,
		async (route) => {
			if (route.request().method() !== "GET") {
				await route.continue();
				return;
			}
			const headers = { ...route.request().headers() };
			delete headers[contractHeader];
			await route.continue({ headers });
		},
	);
};

const savedText = async (page: Page, click: Promise<void>) => {
	const [download] = await Promise.all([page.waitForEvent("download"), click]);
	expect(await download.failure()).toBeNull();
	const path = await download.path();
	expect(path).not.toBeNull();
	return readFileSync(path ?? "", "utf8");
};

test("点击下载保存和上传一致的房间产物", async ({ page, request }) => {
	const delivery = await createDelivery(request, "下载房间产物");
	await page.goto(`/d/${delivery.id}`);
	await uploadNotes(page);
	await dropContractHeader(page);

	const card = page.getByRole("article", { name: "产物 notes.txt" });
	const cardLink = card.getByRole("link", { name: "下载" });
	expect(await savedText(page, cardLink.click())).toBe(notes);
	await expect(cardLink).toHaveAttribute(
		"href",
		new RegExp(
			`[?&]contract=${contractVersion.web.replaceAll(".", "\\.")}(?:&|$)`,
		),
	);

	await page.getByRole("button", { name: /^房间产物/ }).click();
	const panel = page.getByRole("list", { name: "最新产物列表" });
	await expect(panel).toBeVisible();
	expect(
		await savedText(page, panel.getByRole("link", { name: "下载" }).click()),
	).toBe(notes);
});

test("下载失败时在产物卡片上显示错误", async ({ page, request }) => {
	const delivery = await createDelivery(request, "下载失败要看得见");
	await page.goto(`/d/${delivery.id}`);
	await uploadNotes(page);
	await page.route(
		/\/api\/deliveries\/[^/]+\/artifacts\/art_/,
		async (route) => {
			if (route.request().method() !== "GET") {
				await route.continue();
				return;
			}
			await route.fulfill({
				status: 404,
				contentType: "application/json",
				body: JSON.stringify({
					error: { code: "not_found", message: "missing" },
				}),
			});
		},
	);

	const card = page.getByRole("article", { name: "产物 notes.txt" });
	await card.getByRole("link", { name: "下载" }).click();
	await expect(card.getByRole("alert")).toHaveText(
		"找不到这个交付，或者你不是它的成员。",
	);
});
