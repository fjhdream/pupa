import { e2e } from "./contract.ts";
import { expect, inviteLink, test, uniqueEmail } from "./people.ts";
import { createDelivery, roomTitle, shot } from "./room.ts";

test("someone who has an account accepts an invite by signing in, and the link is then used up", async ({
	request,
	people,
}) => {
	const first = await createDelivery(request, "第一次合作");
	const ben = await people.join(first, "Ben Okafor");
	const second = await createDelivery(request, "第二次合作");
	const link = await inviteLink(request, second.id, ben.email);

	const page = await people.open();
	await page.goto(link);
	const card = page.getByRole("region", { name: "加入「第二次合作」" });
	await expect(card).toContainText(`${e2e.ana.displayName} 邀请你加入交付`);
	await expect(card.getByRole("button", { name: "登录并加入" })).toBeVisible();
	await expect(page.getByLabel("邮箱")).toHaveValue(ben.email);
	await expect(page.getByLabel("邮箱")).not.toBeEditable();
	await expect(page.getByLabel("名字")).toHaveCount(0);
	await shot(page, "invite-02-sign-in");

	await page.getByLabel("密码").fill("not his password");
	await page.getByRole("button", { name: "登录并加入" }).click();
	await expect(card.getByRole("alert")).toHaveText("邮箱或密码不对。");
	await page.getByLabel("密码").fill(e2e.password);
	await page.getByRole("button", { name: "登录并加入" }).click();
	await expect(roomTitle(page, second.title)).toBeVisible();
	await expect(
		page.getByRole("navigation", { name: "交付" }).getByRole("link"),
	).toHaveText([/第二次合作/, /第一次合作/]);

	const later = await people.open();
	await later.goto(link);
	await expect(
		later.getByRole("heading", { level: 1, name: "邀请已经用过了" }),
	).toBeVisible();
	for (const named of [
		second.title,
		e2e.ana.displayName,
		e2e.ana.email,
		ben.email,
	]) {
		await expect(later.locator("body")).not.toContainText(named);
	}
	await shot(later, "invite-03-used");
	await later.getByRole("link", { name: "回到首页" }).click();
	await expect(later).toHaveURL("/");
	await expect(later.getByRole("region", { name: "登录" })).toBeVisible();
});

test("a signed-in invitee joins with one button", async ({
	request,
	people,
}) => {
	const first = await createDelivery(request, "先加入的交付");
	const ben = await people.join(first, "Ben Okafor");
	const next = await createDelivery(request, "一键加入的交付");

	await ben.page.goto(await inviteLink(request, next.id, ben.email));
	const card = ben.page.getByRole("region", { name: "加入「一键加入的交付」" });
	await expect(card).toContainText(`你现在登录的是 ${ben.email}`);
	await shot(ben.page, "invite-04-join");
	await card.getByRole("button", { name: "加入交付" }).click();
	await expect(roomTitle(ben.page, next.title)).toBeVisible();
});

test("an invite opened under another account names both emails and offers to sign out", async ({
	request,
	people,
}) => {
	const delivery = await createDelivery(request, "发给别人的邀请");
	const carol = uniqueEmail("Carol");
	const link = await inviteLink(request, delivery.id, carol);
	const page = await people.signedInAs(e2e.ana.email);

	await page.goto(link);
	const card = page.getByRole("region", { name: "这个邀请发给了另一个邮箱" });
	await expect(card).toContainText(`请退出后用 ${carol} 创建账号`);
	await expect(card).toContainText(`当前账号为 ${e2e.ana.email}`);
	await shot(page, "invite-05-wrong-account");

	await card.getByRole("button", { name: "退出登录" }).click();
	await expect(
		page.getByRole("region", { name: "加入「发给别人的邀请」" }),
	).toBeVisible();
	await expect(page.getByLabel("邮箱")).toHaveValue(carol);
	await expect(page.getByLabel("名字")).toBeVisible();
});

test("a broken invite link says it cannot be found", async ({ people }) => {
	const page = await people.open();
	await page.goto("/invite/inv_not-a-real-token");
	await expect(
		page.getByRole("heading", { level: 1, name: "找不到这个邀请" }),
	).toBeVisible();
	await expect(page.getByRole("link", { name: "回到首页" })).toBeVisible();
});
