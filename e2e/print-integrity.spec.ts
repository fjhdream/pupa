import { expect } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { test } from "./people.ts";
import { composer, createDelivery } from "./room.ts";

test("same tab, same delivery, different account: drafts stay with the author", async ({
	request,
	people,
}) => {
	const delivery = await createDelivery(request, "同窗换号");
	const alice = await people.join(delivery, "Lin");
	const bob = await people.join(delivery, "Chen");
	const { page } = alice;
	const switchTo = async (email: string) => {
		await openAccountMenu(page);
		await page.getByRole("button", { name: "退出登录" }).click();
		await page.getByLabel("邮箱").fill(email);
		await page.getByLabel("密码", { exact: true }).fill(e2e.password);
		await page.getByRole("button", { name: "登录", exact: true }).click();
		await expect(page.locator(".account-trigger")).toBeVisible();
		await page.goto(`/d/${delivery.id}`);
	};
	await composer(page).fill("小林的私人草稿");
	await switchTo(bob.email);
	await expect(composer(page)).toHaveValue("");
	await composer(page).fill("小陈的草稿");
	await switchTo(alice.email);
	await expect(composer(page)).toHaveValue("小林的私人草稿");
});

test("a late replacement cannot overwrite another window's decision", async ({
	request,
	page,
	context,
}) => {
	const delivery = await createDelivery(request, "终稿冲突");
	const other = await createDelivery(request, "另一个交付");
	await page.goto(`/d/${delivery.id}`);
	const files = page.locator(".artifact-card");
	await files.locator(".artifact-compact-toggle").click();
	const name = "授权.md";
	for (const version of [1, 2, 3]) {
		await files.locator("input[type=file]").setInputFiles({
			name,
			mimeType: "text/markdown",
			buffer: Buffer.from(`第${version}版`),
		});
		const row = files
			.locator(".artifact-row")
			.filter({ hasText: `v${version}` });
		await expect(row).toBeVisible();
		if (version === 1) {
			await row.getByRole("button", { name: "采纳为终稿" }).click();
			await expect(row.locator(".badge-accepted")).toBeVisible();
		}
	}
	await page.getByRole("button", { name: "讨论", exact: true }).click();
	await page
		.getByRole("log")
		.getByRole("button", { name: `预览 ${name} v2` })
		.click();
	const proof = page.locator(".artifact-proof");
	await proof.getByRole("button", { name: "将 v2 设为终稿" }).click();
	const peer = await context.newPage();
	await peer.goto(`/d/${delivery.id}`);
	await peer
		.getByRole("log")
		.getByRole("button", { name: `预览 ${name} v3` })
		.click();
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/artifacts/*/accept", async (route) => {
		await wait;
		await route.continue();
	});
	const pending = page.waitForRequest((r) => r.url().endsWith("/accept"));
	await page.getByRole("button", { name: "设为终稿 v2" }).click();
	await pending;
	try {
		await peer.getByRole("button", { name: "仅设 v3 为文件终稿" }).click();
		await peer.getByRole("button", { name: "设为终稿 v3" }).click();
		await expect(page.getByRole("log")).toContainText("从 v1 改为 v3");
	} finally {
		release();
	}
	await expect(proof.getByRole("alert")).toContainText("终稿已变更");
	await expect(
		proof.getByRole("button", { name: "将 v2 设为终稿" }),
	).toBeEnabled();
	await expect(
		proof.getByRole("button", { name: "查看当前终稿 v3" }),
	).toBeVisible();
	await peer.goto(`/d/${other.id}`);
	await composer(peer).fill("断线不能清空");
	const status = (value: string) =>
		peer.locator(`[data-review="${value}"] a[href="/d/${delivery.id}"]`);
	await expect(status("final")).toBeVisible();
	await proof.getByRole("button", { name: "将 v2 设为终稿" }).click();
	await page.getByRole("button", { name: "设为终稿 v2" }).click();
	await expect(page.getByRole("log")).toContainText("从 v3 改为 v2");
	await request.post(e2e.dropStreamsPath);
	await expect(status("review")).toBeVisible({ timeout: 12000 });
	await expect(composer(peer)).toHaveValue("断线不能清空");
	await peer.close();
});

test("two failed uploads keep separate retry and removal targets", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "图片重试");
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto(`/d/${delivery.id}`);
	const route = "**/images/uploads";
	await page.route(route, (r) => r.abort());
	const image = {
		mimeType: "image/png",
		buffer: await page.locator(".room-header").screenshot(),
	};
	await composer(page).fill("待发送");
	await page
		.locator(".composer input[type=file]")
		.setInputFiles(
			["封面.png", "目录.png"].map((name) => ({ ...image, name })),
		);
	const retry = page.getByRole("button", { name: "重试上传「封面.png」" });
	const remove = page.getByRole("button", { name: "移除图片「封面.png」" });
	await expect(page.locator(".thumb-retry")).toHaveCount(2);
	for (const control of [retry, remove]) {
		const box = await control.boundingBox();
		expect(box?.width).toBeGreaterThanOrEqual(44);
		expect(box?.height).toBeGreaterThanOrEqual(44);
	}
	await page.unroute(route);
	await retry.click();
	await expect(page.locator('.thumb[data-status="ready"]')).toHaveCount(1);
	await page.getByRole("button", { name: "移除图片「目录.png」" }).click();
	await expect(remove).toBeVisible();
	await expect(composer(page)).toHaveValue("待发送");
});

test("same-name contributors have distinct handles and quote paging focuses the first added post", async ({
	page,
	request,
	people,
}) => {
	const delivery = await createDelivery(request, "讨论溯源");
	const peer = await people.join(delivery, e2e.ana.displayName);
	for (let index = 1; index <= 11; index++) {
		await expect(
			await request.post(paths.messages(delivery.id), {
				data: { body: `意见 ${index}` },
			}),
		).toBeOK();
	}
	await expect(
		await peer.page.request.post(paths.messages(delivery.id), {
			data: { body: "另一位的发言" },
		}),
	).toBeOK();
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto(`/d/${delivery.id}`);
	await page.getByRole("button", { name: "交付印本", exact: true }).click();
	const sheet = page.locator(".colophon-sheet");
	const summaries = sheet.locator("summary .colophon-contrib-name");
	await expect(summaries).toHaveCount(2);
	const names = await summaries.allTextContents();
	expect(new Set(names).size).toBe(2);
	expect(names.every((name) => name.includes("@"))).toBe(true);
	const speaker = sheet.locator("summary").filter({ hasText: "11 条" });
	expect((await speaker.boundingBox())?.height).toBeGreaterThanOrEqual(44);
	await speaker.click();
	await sheet.getByRole("button", { name: "查看更多原话" }).click();
	const last = sheet.locator(".colophon-quotes > li").last();
	await expect(last).toContainText("意见 11");
	await expect(last).toBeFocused();
});
