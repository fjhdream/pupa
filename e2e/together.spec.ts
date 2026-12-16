import { CreatedInvite } from "../packages/contract/src/web-api.ts";
import { e2e } from "./contract.ts";
import { expect, signUpOnInvitePage, test, uniqueEmail } from "./people.ts";
import {
	expandRunGroup,
	messageFrom,
	roomTitle,
	runGroup,
	send,
	shot,
	timeline,
} from "./room.ts";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test("two people share a room and see each other's messages and the agent's reply live", async ({
	page,
	people,
}) => {
	const title = "一起写发布说明";
	await page.goto("/");
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const newDelivery = page.getByRole("dialog", { name: "新建交付" });
	await newDelivery.getByLabel("标题").fill(title);
	await newDelivery.getByRole("button", { name: "创建交付" }).click();
	await expect(roomTitle(page, title)).toBeVisible();

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await addAgent.getByLabel("模型").selectOption({ label: "Haiku 5.5" });
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toBeHidden();

	const benEmail = uniqueEmail("Ben Okafor");
	await page.getByRole("button", { name: "邀请成员" }).click();
	const invite = page.getByRole("dialog", { name: "邀请成员" });
	await invite.getByLabel("邮箱").fill(benEmail);
	const created = page.waitForResponse("**/invites");
	await invite.getByRole("button", { name: "生成邀请链接" }).click();
	const { expiresAt } = CreatedInvite.parse(await (await created).json());
	const linkField = invite.getByRole("textbox", { name: "邀请链接" });
	await expect(linkField).toHaveValue(
		/^http:\/\/127\.0\.0\.1:\d+\/invite\/inv_/,
	);
	await expect(invite).toContainText(`请转发给 ${benEmail}`);
	await expect(invite).toContainText("前使用一次");
	await expect(invite.locator("time")).toHaveAttribute("datetime", expiresAt);
	const link = await linkField.inputValue();
	const copy = invite.getByRole("button", { name: "复制邀请链接" });
	await copy.click();
	await expect(copy).toHaveText("已复制");
	expect(await page.evaluate("navigator.clipboard.readText()")).toBe(link);
	await shot(page, "together-01-invite-link");
	await invite.getByRole("button", { name: "完成" }).click();
	await expect(invite).toBeHidden();

	const benPage = await people.open();
	await benPage.goto(link);
	const card = benPage.getByRole("region", { name: `加入「${title}」` });
	await expect(card).toContainText(`${e2e.ana.displayName} 邀请你加入交付`);
	await expect(benPage.getByLabel("邮箱")).toHaveValue(benEmail);
	await expect(benPage.getByLabel("邮箱")).not.toBeEditable();
	await shot(benPage, "invite-01-sign-up");
	await signUpOnInvitePage(benPage, "Ben Okafor");

	await expect(roomTitle(benPage, title)).toBeVisible();
	await expect(benPage).toHaveURL(/\/d\/dlv_[0-9a-z]{16}$/);
	await expect(timeline(page).getByText("Ben Okafor 加入了交付")).toBeVisible();

	await send(page, "Ben，欢迎！发布说明放在 docs 目录里。");
	await expect(
		messageFrom(benPage, "Ben，欢迎！").getByText(e2e.ana.displayName, {
			exact: true,
		}),
	).toBeVisible();

	await send(benPage, "@claude 帮我起草这次的发布说明");
	await expect(
		messageFrom(page, "帮我起草这次的发布说明").getByText("Ben Okafor", {
			exact: true,
		}),
	).toBeVisible();

	for (const viewer of [page, benPage]) {
		const group = runGroup(viewer);
		await expect(group).toHaveAttribute("data-state", "succeeded", {
			timeout: 15_000,
		});
		await expandRunGroup(group);
		await expect(
			messageFrom(viewer, "共 13 个字节").getByText("Claude", {
				exact: true,
			}),
		).toBeVisible();
	}

	await page.mouse.move(0, 0);
	await benPage.mouse.move(0, 0);
	await shot(page, "together-02-ana");
	await shot(benPage, "together-03-ben");
	await benPage.emulateMedia({ colorScheme: "dark" });
	await shot(benPage, "together-04-ben-dark");
	await benPage.setViewportSize({ width: 390, height: 844 });
	await shot(benPage, "together-05-ben-dark-narrow");
});
