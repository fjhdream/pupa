import { expect, test } from "@playwright/test";
import { createDelivery, timeline } from "./room.ts";

const note = {
	name: "note.txt",
	mimeType: "text/plain",
	buffer: Buffer.from("同一份说明\n"),
};

test("a second selection during an upload does not publish another version", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "连选上传");
	await page.goto(`/d/${delivery.id}`);
	const files = page.getByRole("region", { name: "房间产物" });
	await files.getByRole("button", { name: /交付文件/ }).click();
	const input = files.getByLabel("选择要上传的房间产物文件");
	const handle = await input.elementHandle();
	if (handle === null) throw new Error("missing artifact file input");

	const held = Promise.withResolvers<void>();
	await page.route(/\/api\/deliveries\/[^/]+\/artifacts$/, async (route) => {
		if (route.request().method() !== "POST") {
			await route.continue();
			return;
		}
		await held.promise;
		await route.continue();
	});

	await handle.setInputFiles(note);
	await expect(files.getByRole("button", { name: "上传中…" })).toBeVisible();
	await page.waitForTimeout(24);
	await handle.setInputFiles(note);
	await expect(files.getByRole("button", { name: "上传中…" })).toBeVisible();
	held.resolve();

	const history = timeline(page);
	await expect(
		history.getByRole("button", { name: "预览 note.txt v2" }),
	).toHaveCount(0);
	await expect(
		history.getByRole("button", { name: "预览 note.txt v1" }),
	).toBeVisible();
	await expect(
		files.getByRole("button", { name: "预览 note.txt v2" }),
	).toHaveCount(0);
	await expect(
		files.getByRole("button", { name: "预览 note.txt v1" }),
	).toBeVisible();
	await expect(files.locator(".file-count")).toHaveText("1");

	await expect(files.getByRole("button", { name: "上传文件" })).toBeEnabled();
	await input.setInputFiles(note);
	await expect(
		files.getByRole("button", { name: "预览 note.txt v2" }),
	).toBeVisible();
	await expect(
		timeline(page).getByRole("button", { name: "预览 note.txt v1" }),
	).toBeVisible();
	await expect(
		timeline(page).getByRole("button", { name: "预览 note.txt v2" }),
	).toBeVisible();
	await expect(files.locator(".file-count")).toHaveText("1");
});
