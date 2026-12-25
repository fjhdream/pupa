import type { Page } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { artifactNameHeader } from "../packages/contract/src/workspaces.ts";
import { e2e } from "./contract.ts";
import { expect, inviteLink, test, uniqueEmail } from "./people.ts";
import {
	composer,
	createDelivery,
	createRoomWithAgent,
	send,
	timeline,
} from "./room.ts";

function picker(page: Page) {
	return page.getByRole("combobox", { name: /^(语言|Language)$/ });
}
function button(page: Page, name: string) {
	return page.getByRole("button", { name, exact: true });
}
async function switchTo(page: Page, language: "en" | "zh-CN" | "system") {
	await page.locator(".account-trigger").click();
	await picker(page).focus();
	await picker(page).selectOption(language);
	await expect(picker(page)).toBeFocused();
	await page.keyboard.press("Escape");
}

test("sign-in keeps validation, input and local preference across language changes", async ({
	people,
}) => {
	const page = await people.open();
	await page.goto("/");
	await expect(picker(page)).toHaveValue("system");
	await page.getByLabel("邮箱").fill(e2e.ana.email);
	await page.getByLabel("密码", { exact: true }).fill("invalid-password");
	await button(page, "登录").click();
	await expect(page.getByRole("alert")).toHaveText("邮箱或密码不对。");
	await picker(page).selectOption("en");
	await expect(page.locator("html")).toHaveAttribute("lang", "en");
	await expect(page.getByLabel("Email")).toHaveValue(e2e.ana.email);
	await expect(page.getByLabel("Password", { exact: true })).toHaveValue(
		"invalid-password",
	);
	await expect(page.getByRole("alert")).toHaveText(
		"Incorrect email or password.",
	);
	await page.reload();
	await expect(picker(page)).toHaveValue("en");
	await page.getByLabel("Email").fill(e2e.ana.email);
	await page.getByLabel("Password", { exact: true }).fill(e2e.password);
	await button(page, "Sign in").click();
	await expect(
		page.getByRole("region", { name: "Current account" }),
	).toBeVisible();
	await switchTo(page, "system");
	await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
	await page.reload();
	await expect(page.getByRole("region", { name: "当前账号" })).toBeVisible();
});

test("system preference follows the browser and a blocked store keeps the in-page choice", async ({
	browser,
}) => {
	const page = await browser.newPage({
		locale: "en-GB",
		storageState: { cookies: [], origins: [] },
	});
	try {
		await page.addInitScript(
			`Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Denied','SecurityError')}})`,
		);
		await page.goto("/");
		await expect(button(page, "Sign in")).toBeVisible();
		await page.evaluate(
			`Object.defineProperty(navigator,'languages',{value:['fr','zh-Hans']}); window.dispatchEvent(new Event("languagechange"))`,
		);
		await expect(button(page, "登录")).toBeVisible();
		await picker(page).selectOption("en");
		await page.evaluate(`window.dispatchEvent(new Event("languagechange"))`);
		await expect(button(page, "Sign in")).toBeVisible();
		await picker(page).selectOption("system");
		await expect(button(page, "登录")).toBeVisible();
	} finally {
		await page.close();
	}
});

test("translated upload errors keep placeholder-like file names intact", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "文件名");
	await page.goto(`/d/${delivery.id}`);
	const name = "$&{0}.exe";
	await page.locator(".composer input[type=file]").setInputFiles({
		name,
		mimeType: "application/octet-stream",
		buffer: Buffer.from("test"),
	});
	await expect(page.getByRole("alert")).toContainText(name);
	await switchTo(page, "en");
	await expect(page.getByRole("alert")).toContainText(
		`“${name}” is not supported`,
	);
});

test("the compact agent dialog focuses the name once and keeps the handle being edited across languages", async ({
	page,
	request,
	context,
}) => {
	const delivery = await createDelivery(request, "翻译");
	const other = await context.newPage();
	await other.goto("/");
	await switchTo(other, "en");
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto(`/d/${delivery.id}`);
	await button(page, "Members (1)").click();
	await button(page, "Add agent").click();
	const dialog = page.getByRole("dialog", { name: "Add agent" });
	await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
	await dialog.getByLabel("Handle", { exact: true }).fill("translator");
	await switchTo(other, "zh-CN");
	const handle = page
		.getByRole("dialog", { name: "添加 Agent" })
		.getByLabel("提及名");
	await expect(handle).toBeFocused();
	await expect(handle).toHaveValue("translator");
});

test("a running agent, selection, draft and folded context survive a change in another tab", async ({
	page,
	request,
	context,
}) => {
	const delivery = await createRoomWithAgent(request, "讨论");
	await page.goto(`/d/${delivery.id}`);
	const other = await context.newPage();
	await other.goto("/");
	await send(page, `@claude ${e2e.holdTrigger} 请保持原文`);
	await expect(button(page, "停止")).toBeVisible();
	await button(page, "完整约定").click();
	await button(page, "修改眼前这一步").click();
	const draft = "保持原文 · Draft";
	await page.getByRole("textbox", { name: "眼前这一步" }).fill(draft);
	await button(page, "收起").click();
	await composer(page).fill("消息 · Next question");
	await composer(page).press("Home");
	await composer(page).press("Shift+ArrowRight");
	await switchTo(other, "en");
	const message = page.getByRole("textbox", { name: "Message", exact: true });
	await expect(message).toHaveValue("消息 · Next question");
	await expect(message).toBeFocused();
	await expect(message).toHaveJSProperty("selectionEnd", 1);
	await expect(button(page, "Stop")).toBeEnabled();
	await expect(
		page.getByRole("log", { name: "Delivery activity" }),
	).toContainText("请保持原文");
	await page.setViewportSize({ width: 320, height: 640 });
	for (const colorScheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
		await expect(page.locator("html")).toHaveAttribute(
			"data-theme",
			colorScheme,
		);
		const controls = page.locator(".context-slot button:visible");
		await expect(controls).toHaveCount(4);
		let edge = 0;
		for (const item of await controls.all()) {
			const box = await item.boundingBox();
			expect(box).toBeTruthy();
			if (!box) continue;
			expect(box.height).toBeGreaterThanOrEqual(44);
			expect(box.width).toBeGreaterThanOrEqual(44);
			expect(box.x).toBeGreaterThanOrEqual(edge);
			edge = box.x + box.width;
		}
		expect(edge).toBeLessThanOrEqual(320);
	}
	await button(page, "Resume editing shared context").click();
	await expect(
		page.getByRole("textbox", { name: "Current focus" }),
	).toHaveValue(draft);
	await button(page, "Collapse shared context").click();
	await button(page, "Stop").click();
	await expect(page.getByRole("log")).toContainText("1 agent · 1 stopped");
	await switchTo(other, "zh-CN");
	await expect(composer(page)).toHaveValue("消息 · Next question");
	await expect(timeline(page)).toContainText("已停止");
});

test("two languages share one delivery, original agent replies and a sealed discussion", async ({
	page,
	request,
	people,
}) => {
	const delivery = await createRoomWithAgent(request, "Deliverables");
	const guest = await people.open();
	await guest.goto(
		await inviteLink(request, delivery.id, uniqueEmail("Robin")),
	);
	await picker(guest).selectOption("en");
	await guest.getByLabel("Name", { exact: true }).fill("Robin");
	await guest.getByLabel("Password", { exact: true }).fill(e2e.password);
	await button(guest, "Create account and join").click();
	await page.goto(`/d/${delivery.id}`);
	await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
	const question = "交付印本 · Who rolls back?";
	await send(page, question);
	const feed = guest.getByRole("log", { name: "Delivery activity" });
	await expect(feed).toContainText(question);
	const message = guest.getByRole("textbox", { name: "Message", exact: true });
	await message.fill(`@claude ${e2e.contextReadTrigger}`);
	await message.press("Enter");
	await expect(feed).toContainText("我看到的眼前这一步：Deliverables");
	await expect(timeline(page)).toContainText(
		"我看到的眼前这一步：Deliverables",
	);
	for (const data of ["# 草稿", "# 交付文件"]) {
		const response = await request.post(paths.uploadArtifact(delivery.id), {
			headers: {
				[artifactNameHeader]: "release.md",
				"content-type": "text/markdown",
			},
			data,
		});
		expect(response.status()).toBe(201);
	}
	await guest
		.getByRole("button", { name: "Preview release.md v2" })
		.first()
		.click();
	await expect(guest.getByRole("heading", { name: "交付文件" })).toBeVisible();
	await button(guest, "Approve v2 and sign off").click();
	await expect(guest.locator(".room-status")).toHaveText(
		"Signed off · Edition 1",
	);
	await expect(page.locator(".room-status")).toHaveText("已定稿 · 第 1 版");
	const later = "Only after sign-off";
	await send(page, later);
	await expect(feed).toContainText(later);
	await page.getByRole("button", { name: /第 1 版定稿/ }).click();
	for (const client of [page, guest]) {
		const edition = client.getByRole("complementary", {
			name: /交付印本|Delivery edition/,
		});
		await expect(edition).toContainText("release.md");
		await expect(edition).toContainText("v2");
		await edition
			.locator("summary")
			.filter({ hasText: e2e.ana.displayName })
			.click();
		await expect(edition.locator(".colophon-quotes")).toContainText(question);
		await expect(edition).not.toContainText(later);
	}
	await switchTo(guest, "zh-CN");
	await expect(
		guest
			.getByRole("complementary", { name: /交付印本/ })
			.locator(".colophon-quotes"),
	).toContainText(question);
	await expect(guest.locator(".room-status")).toHaveText("已定稿 · 第 1 版");
});

test("a missing language catalog offers a reload and the recovered page can switch offline", async ({
	people,
}) => {
	const page = await people.open();
	await page.route("**/assets/interface-*.json", (route) =>
		route.fulfill({ json: [] }),
	);
	await page.goto("/");
	await expect(page.getByRole("alert")).toContainText("无法载入界面文字");
	await page.unroute("**/assets/interface-*.json");
	await button(page, "刷新页面").click();
	await expect(button(page, "登录")).toBeVisible();
	await page.context().setOffline(true);
	await picker(page).selectOption("en");
	await expect(button(page, "Sign in")).toBeVisible();
});
