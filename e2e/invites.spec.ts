import { OrgList, paths } from "../packages/contract/src/web-api.ts";
import { e2e } from "./contract.ts";
import { expect, inviteLink, test, uniqueEmail } from "./people.ts";
import { addAgent, createDelivery, roomTitle, shot } from "./room.ts";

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
	await expect(card).toContainText("仅加入本交付，团队角色不变");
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

	await card.getByRole("button", { name: "退出登录并切换账号" }).click();
	await expect(
		page.getByRole("region", { name: "加入「发给别人的邀请」" }),
	).toBeVisible();
	await expect(page.getByText(/注册后还会成为所属团队的成员/)).toBeVisible();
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

for (const team of [false, true]) {
	test(`${team ? "team" : "delivery"} invites lock their target through Escape and focus copy and the next email`, async ({
		page,
		request,
		people,
	}) => {
		const delivery = await createDelivery(request, "核对邀请范围");
		const orgId = delivery.orgId;
		if (!orgId) throw new Error("Missing delivery team");
		if (team) {
			await page.route(paths.orgs, async (route) => {
				const response = await route.fetch();
				const list = OrgList.parse(await response.json());
				const org = list.orgs.find((item) => item.id === orgId);
				if (!org) throw new Error("Team missing from directory");
				org.capabilities = ["server_agents"];
				await route.fulfill({ response, json: list });
			});
		}
		await page.goto(`/d/${delivery.id}`);
		if (team) {
			await page
				.getByRole("region", { name: "当前团队" })
				.getByRole("button")
				.first()
				.click();
			await page.getByRole("button", { name: "团队成员" }).click();
			await page.getByRole("button", { name: "邀请加入团队" }).click();
		} else {
			await page.getByRole("button", { name: "邀请成员" }).click();
		}
		const dialog = page.getByRole("dialog", { name: /邀请/ });
		const email = dialog.getByLabel("邮箱");
		const role = dialog.getByRole("combobox", { name: "角色" });
		const address = uniqueEmail("Invite");
		await expect(email).toBeFocused();
		await email.fill(address.toUpperCase());
		if (team) {
			await expect(dialog).not.toContainText("添加服务器 Agent");
			for (const privileged of ["owner", "admin"]) {
				await role.selectOption(privileged);
				await expect(dialog).toContainText("在参与的交付中添加服务器 Agent");
			}
		}
		await expect(dialog).toContainText(
			team ? "管理员可查看团队成员" : "已有账号仅加入本交付",
		);
		const gate = Promise.withResolvers<void>();
		const path = team ? paths.orgInvites(orgId) : paths.invites(delivery.id);
		await page.route(path, async (route) => {
			await gate.promise;
			await route.continue();
		});
		const sent = page.waitForRequest(path);
		await dialog.getByRole("button", { name: "生成邀请链接" }).click();
		try {
			expect((await sent).postDataJSON()).toEqual(
				team ? { email: address, role: "admin" } : { email: address },
			);
			await page.keyboard.press("Escape");
			await expect(dialog).toHaveAttribute("aria-busy", "true");
			await expect(email).not.toBeEditable();
			await expect(email).toHaveValue(address);
			if (team) await expect(role).toBeDisabled();
			await expect(dialog.getByRole("button", { name: "取消" })).toBeDisabled();
		} finally {
			gate.resolve();
		}
		await expect(
			dialog.getByRole("button", { name: "复制邀请链接" }),
		).toBeFocused();
		await expect(dialog).toContainText(address);
		await expect(dialog).toContainText("切勿公开");
		if (team) {
			await expect(dialog).toContainText("加入后为管理员");
			await expect(dialog).toContainText("在参与的交付中添加服务器 Agent");
		}
		const link = await dialog
			.getByRole("textbox", { name: "邀请链接" })
			.inputValue();
		await dialog.getByRole("button", { name: "再邀请一位" }).click();
		await expect(email).toBeFocused();
		await expect(email).toHaveValue("");
		if (team) {
			await expect(role).toHaveValue("member");
			await expect(dialog).not.toContainText("添加服务器 Agent");
			const recipient = await people.open();
			await recipient.goto(link);
			await expect(
				recipient.getByRole("region", { name: /加入/ }),
			).toContainText("若团队已开通服务器 Agent");
		}
	});
}

test("a server agent invalidates an open owner invite and the recipient rechecks the link on return", async ({
	page,
	request,
	people,
}) => {
	const owner = await people.join(
		await createDelivery(request, "邀请权限"),
		"Li Wen",
	);
	const delivery = await createDelivery(owner.page.request, "外部权限改变");
	await page.goto(
		await inviteLink(owner.page.request, delivery.id, e2e.ana.email),
	);
	await page.getByRole("button", { name: "加入交付" }).click();
	await expect(roomTitle(page, delivery.title)).toBeVisible();
	await owner.page.goto(`/d/${delivery.id}`);
	await owner.page.getByRole("button", { name: "邀请成员" }).click();
	const dialog = owner.page.getByRole("dialog", { name: "邀请成员" });
	const address = uniqueEmail("Undo");
	await dialog.getByLabel("邮箱").fill(address);
	await dialog.getByRole("button", { name: "生成邀请链接" }).click();
	const recipient = await people.open();
	await recipient.goto(
		await dialog.getByRole("textbox", { name: "邀请链接" }).inputValue(),
	);
	await expect(recipient.getByLabel("邮箱")).toHaveValue(address);
	await addAgent(request, delivery.id);
	await expect(dialog).toHaveCount(0);
	await recipient.evaluate('window.dispatchEvent(new Event("focus"))');
	await expect(
		recipient.getByRole("heading", { name: "邀请已过期" }),
	).toBeVisible();
	await expect(recipient.locator("body")).not.toContainText(address);
	await expect(recipient.locator("body")).not.toContainText(delivery.title);
});
