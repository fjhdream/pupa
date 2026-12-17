import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { expect, test } from "@playwright/test";
import { openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { shot } from "./room.ts";

test("the first visitor creates a team and lands in the app", async ({
	page,
}) => {
	await page.goto("/");
	const signIn = page.getByRole("region", { name: "登录" });
	await expect(signIn).toBeVisible();
	await signIn.getByRole("button", { name: "创建团队" }).click();

	const signup = page.getByRole("region", { name: "创建团队" });
	await expect(signup).toBeVisible();
	const wordmark = page.getByRole("img", { name: "Pupa", exact: true });
	await expect(wordmark).toHaveCSS("width", "84px");
	await expect(page.getByLabel("邮箱")).toBeEditable();

	await page.getByLabel("团队名称").fill("默认团队");
	await page.getByLabel("邮箱").fill(e2e.ana.email);
	await page.getByLabel("名字", { exact: true }).fill(e2e.ana.displayName);
	await page.getByLabel("密码", { exact: true }).fill("short");
	await page.getByRole("button", { name: "创建团队并进入" }).click();
	await expect(signup.getByRole("alert")).toHaveText(
		"密码要有 8 到 200 个字符。",
	);
	await shot(page, "auth-01-first-run");

	await page.getByLabel("密码", { exact: true }).fill(e2e.password);
	await page.getByRole("button", { name: "创建团队并进入" }).click();

	await expect(page.getByRole("heading", { name: "还没有交付" })).toBeVisible();
	const account = page.getByRole("region", { name: "当前账号" });
	await expect(account).toContainText(e2e.ana.displayName);
	await expect(account.getByText(e2e.ana.email)).not.toBeVisible();
	await expect(
		(await openAccountMenu(page)).getByText(e2e.ana.email),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(
		page.getByRole("heading", { name: "每一步，都算数。" }),
	).toBeVisible();
	const art = page.getByRole("img", { name: /七张金黄/ });
	await expect(art).toHaveJSProperty("complete", true);
	await expect(art).not.toHaveJSProperty("naturalWidth", 0);
	await expect(wordmark).toHaveCSS("width", "60px");
	await expect(wordmark).toHaveCSS("height", "20px");
	const main = page.getByRole("main");
	await expect(main.locator("p:visible")).toHaveCount(0);
	const create = main.getByRole("button", { name: "新建交付" });
	await expect(create).toBeVisible();
	await shot(page, "auth-02-welcome");
	const story = page.getByRole("button", { name: "七张半煎饼的故事" });
	await expect(story.locator("svg use")).toBeVisible();
	await story.click();
	await expect(
		page.getByRole("dialog", { name: "七张半煎饼的故事" }),
	).toContainText("前面的草稿");
	await page.keyboard.press("Escape");
	await expect(story).toBeFocused();
	await page.setViewportSize({ width: 320, height: 640 });
	await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
	await expect(wordmark).toHaveCSS("width", "60px");
	await expect(wordmark).toHaveCSS("height", "20px");
	await expect(create).toBeInViewport();
	await expect(story).toBeInViewport();
	await expect
		.poll(() => main.evaluate((el) => el.scrollWidth - el.clientWidth))
		.toBe(0);
	await shot(page, "auth-03-welcome-phone");

	mkdirSync(dirname(e2e.anaState), { recursive: true });
	await page.context().storageState({ path: e2e.anaState });
});
