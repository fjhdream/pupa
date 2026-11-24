import { expect, type Page, test } from "@playwright/test";
import { paths } from "../src/shared/api.ts";
import { e2e } from "./contract.ts";
import { signedOut } from "./people.ts";
import { composer, createDelivery, roomTitle, shot } from "./room.ts";

test.use({ storageState: signedOut });

const signInCard = (page: Page) =>
	page.getByRole("region", { name: "登录 Pupa" });

const signIn = async (page: Page, email: string, password: string) => {
	await page.getByLabel("邮箱").fill(email);
	await page.getByLabel("密码").fill(password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
};

test("a wrong password is refused, the right one signs in, and signing out returns to the form", async ({
	page,
}) => {
	await page.goto("/");
	const card = signInCard(page);
	await expect(card).toBeVisible();
	await expect(card).toContainText("打开邀请链接就能创建账号并加入");
	await shot(page, "auth-03-sign-in");

	await signIn(page, e2e.ana.email, "not the password");
	await expect(card.getByRole("alert")).toHaveText("邮箱或密码不对。");
	await shot(page, "auth-04-wrong-password");
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 390, height: 844 });
	await shot(page, "auth-05-wrong-password-dark-narrow");
	await page.emulateMedia({ colorScheme: "light" });
	await page.setViewportSize({ width: 1280, height: 820 });

	await page.getByLabel("密码").fill(e2e.password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
	const account = page.getByRole("region", { name: "当前账号" });
	await expect(account).toContainText(e2e.ana.displayName);
	await expect(account).toContainText(e2e.ana.email);

	await account.getByRole("button", { name: "退出登录" }).click();
	await expect(signInCard(page)).toBeVisible();
	await expect(page).toHaveURL("/");
	await page.reload();
	await expect(signInCard(page)).toBeVisible();
});

test("too many failed sign-ins for one email are refused for a while", async ({
	page,
}) => {
	await page.goto("/");
	const alert = signInCard(page).getByRole("alert");
	await page.getByLabel("邮箱").fill("mallory@example.com");
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		await page.getByLabel("密码").fill(`guess number ${attempt}`);
		await page.getByRole("button", { name: "登录", exact: true }).click();
		await expect(alert).toHaveText("邮箱或密码不对。");
	}
	await page.getByLabel("密码").fill("one more guess");
	await page.getByRole("button", { name: "登录", exact: true }).click();
	await expect(alert).toHaveText(
		"这个邮箱登录失败的次数太多了，请 10 分钟后再试。",
	);
});

test("a session that ends elsewhere sends the next action back to sign-in", async ({
	page,
}) => {
	await page.goto("/");
	await signIn(page, e2e.ana.email, e2e.password);
	await expect(page.getByRole("region", { name: "当前账号" })).toBeVisible();
	const delivery = await createDelivery(page.request, "会话在别处结束");
	await page.goto(`/d/${delivery.id}`);
	await expect(roomTitle(page, delivery.title)).toBeVisible();

	expect((await page.request.post(paths.logout, { data: {} })).status()).toBe(
		204,
	);
	await composer(page).fill("这条消息发不出去");
	await composer(page).press("Enter");

	await expect(signInCard(page)).toBeVisible();
	await expect(page).toHaveURL(`/d/${delivery.id}`);
	await signIn(page, e2e.ana.email, e2e.password);
	await expect(roomTitle(page, delivery.title)).toBeVisible();
});
