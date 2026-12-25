import type { Page } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, signedOut, test } from "./people.ts";
import { composer, createDelivery, roomTitle, shot } from "./room.ts";

test.use({ storageState: signedOut });

const signInCard = (page: Page) => page.getByRole("region", { name: "登录" });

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
	await expect(card).toContainText("有邀请链接可直接加入");
	await expect(card.getByRole("button", { name: "创建团队" })).toBeVisible();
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
	await expect(account.getByText(e2e.ana.email)).not.toBeVisible();

	const open = await openAccountMenu(page);
	await expect(open.getByText(e2e.ana.email)).toBeVisible();
	await open.getByRole("button", { name: "退出登录" }).click();
	await expect(signInCard(page)).toBeVisible();
	await expect(page).toHaveURL("/");
	await page.reload();
	await expect(signInCard(page)).toBeVisible();
});

test("wrong passwords in a row make the next sign-in wait, the form says it is checking, and the right password still signs in", async ({
	page,
	request,
	people,
}) => {
	const asAna = await request.post(paths.login, {
		data: { email: e2e.ana.email, password: e2e.password },
	});
	expect(asAna.status()).toBe(200);
	const wen = await people.join(
		await createDelivery(request, "登录要等一会儿"),
		"Wen Li",
	);

	await page.goto("/");
	const card = signInCard(page);
	await page.getByLabel("邮箱").fill(wen.email);
	for (let attempt = 1; attempt <= 6; attempt += 1) {
		await page.getByLabel("密码").fill(`guess number ${attempt}`);
		await page.getByRole("button", { name: "登录", exact: true }).click();
		await expect(card.getByRole("alert")).toHaveText("邮箱或密码不对。");
	}

	await page.getByLabel("密码").fill(e2e.password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
	await expect(card.getByRole("button", { name: "正在登录…" })).toBeDisabled();
	await expect(card.getByLabel("邮箱")).not.toBeEditable();
	await expect(card.getByLabel("密码")).not.toBeEditable();
	await expect(card.getByRole("button", { name: "创建团队" })).toBeDisabled();
	await expect(card.getByRole("status")).toHaveText(
		"正在核对密码，连续输错后最多需等 8 秒。",
	);
	await shot(page, "auth-06-checking");
	await expect(
		(await openAccountMenu(page)).getByText(wen.email),
	).toBeVisible();
});

test("when org sign-up is closed, sign-in hides 创建团队 and explains that invites are required", async ({
	page,
}) => {
	await page.route(paths.session, (route) =>
		route.fulfill({ json: { state: "anonymous", orgSignup: false } }),
	);

	await page.goto("/");
	const card = signInCard(page);
	await expect(card).toBeVisible();
	await expect(card.getByRole("button", { name: "创建团队" })).toHaveCount(0);
	await expect(card).toContainText("注册仅限邀请，请联系交付所有者或管理员。");
});

test("a session that ends elsewhere sends the next action back to sign-in", async ({
	page,
}) => {
	await page.goto("/");
	await signIn(page, e2e.ana.email, e2e.password);
	await expect(page.getByRole("region", { name: "当前账号" })).toBeVisible();
	const delivery = await createDelivery(page.request, "会话在别处结束");
	const feedOpened = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === paths.events(delivery.id) &&
			response.status() === 200,
	);
	await page.goto(`/d/${delivery.id}`);
	await expect(roomTitle(page, delivery.title)).toBeVisible();
	await feedOpened;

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
