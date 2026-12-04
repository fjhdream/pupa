import type { Page } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, signedOut, test } from "./people.ts";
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
	// The e2e server takes sign-ups, so the card also offers 创建团队.
	await expect(card).toContainText("也可以打开别人发给你的邀请链接加入");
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
	await expect(card.getByRole("status")).toHaveText(
		"Pupa 正在核对密码。同一个邮箱连续输错几次后，每次核对最多要等 8 秒。",
	);
	await shot(page, "auth-06-checking");
	await expect(
		(await openAccountMenu(page)).getByText(wen.email),
	).toBeVisible();
});

test("when other computers can reach the server, first run asks for the setup code and sends it", async ({
	page,
}) => {
	await page.route(paths.session, (route) =>
		route.fulfill({ json: { state: "setup", needsCode: true } }),
	);
	const sent: unknown[] = [];
	await page.route(paths.setup, async (route) => {
		sent.push(route.request().postDataJSON());
		await route.fulfill({
			status: 403,
			json: { error: { code: "forbidden", message: "Wrong setup code." } },
		});
	});

	await page.goto("/");
	const setup = page.getByRole("region", { name: "创建管理员账号" });
	await expect(setup).toContainText("server.setup_code");
	await page.getByLabel("邮箱").fill("first@example.com");
	await page.getByLabel("名字", { exact: true }).fill("First Admin");
	await page.getByLabel("密码", { exact: true }).fill(e2e.password);
	const submit = page.getByRole("button", { name: "创建并进入" });
	await expect(submit).toBeDisabled();

	await page.getByLabel("设置码").fill("ABCD-EFGH-JKLM");
	await submit.click();
	await expect(setup.getByRole("alert")).toHaveText(
		"设置码不对。请从服务器日志里 server.setup_code 那一行重新复制，注意用最近一次启动时的那个。",
	);
	expect(sent).toEqual([
		expect.objectContaining({
			email: "first@example.com",
			code: "ABCD-EFGH-JKLM",
		}),
	]);
	await shot(page, "auth-07-setup-code");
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
