import type { Page } from "@playwright/test";
import { paths } from "../src/shared/api.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import { createDelivery, shot } from "./room.ts";

const account = (page: Page) => page.getByRole("region", { name: "当前账号" });

const signIn = async (page: Page, email: string, password: string) => {
	await page.getByLabel("邮箱").fill(email);
	await page.getByLabel("密码").fill(password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
};

const refused = (page: Page) =>
	expect(
		page.getByRole("region", { name: "登录 Pupa" }).getByRole("alert"),
	).toHaveText("邮箱或密码不对。");

test("an administrator resets a member's password, the member signs in with it and changes it, and the old ones stop working", async ({
	page,
	request,
	people,
}) => {
	const ben = await people.join(
		await createDelivery(request, "重置密码"),
		"Ben Okafor",
	);

	await page.goto("/");
	await account(page).getByRole("button", { name: "用户" }).click();
	const users = page.getByRole("dialog", { name: "用户" });
	const row = users.getByRole("listitem").filter({ hasText: ben.email });
	await row.getByRole("button", { name: "重置 Ben Okafor 的密码" }).click();
	await expect(row).toContainText("的旧密码立即失效");
	await row.getByRole("button", { name: "确认重置" }).click();
	const shown = row.getByRole("textbox", { name: "Ben Okafor 的临时密码" });
	await expect(shown).toHaveValue(/\S{8,}/);
	const temporary = await shown.inputValue();
	await expect(row).toContainText("临时密码只显示这一次。Pupa 不发邮件");
	await shot(page, "users-01-temporary-password");
	await row.getByRole("button", { name: "我已记下" }).click();
	await expect(shown).toHaveCount(0);
	await expect(users).not.toContainText(temporary);

	await ben.page.reload();
	await expect(
		ben.page.getByRole("region", { name: "登录 Pupa" }),
	).toBeVisible();
	await signIn(ben.page, ben.email, e2e.password);
	await refused(ben.page);
	await signIn(ben.page, ben.email, temporary);
	await expect(account(ben.page)).toContainText(ben.email);

	await account(ben.page).getByRole("button", { name: "修改密码" }).click();
	const change = ben.page.getByRole("dialog", { name: "修改密码" });
	await change.getByLabel("当前密码").fill(temporary);
	await change.getByLabel("新密码").fill("a password Ben chose");
	await change.getByRole("button", { name: "修改密码" }).click();
	await expect(change.getByRole("status")).toContainText("密码已经改好了");
	await shot(ben.page, "users-02-password-changed");
	await change.getByRole("button", { name: "完成" }).click();
	await expect(change).toBeHidden();

	const later = await people.open();
	await later.goto("/");
	await signIn(later, ben.email, temporary);
	await refused(later);
	await signIn(later, ben.email, "a password Ben chose");
	await expect(account(later)).toContainText(ben.email);
});

test("a person who is not an administrator has no 用户 entry", async ({
	request,
	people,
}) => {
	const ben = await people.join(
		await createDelivery(request, "不是管理员"),
		"Ben Okafor",
	);

	await expect(
		account(ben.page).getByRole("button", { name: "修改密码" }),
	).toBeVisible();
	await expect(
		account(ben.page).getByRole("button", { name: "用户" }),
	).toHaveCount(0);
	expect((await ben.page.request.get(paths.users)).status()).toBe(403);
});
