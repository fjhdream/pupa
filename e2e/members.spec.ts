import { paths } from "../src/shared/api.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import {
	createDelivery,
	createRoomWithAgent,
	roomTitle,
	shot,
} from "./room.ts";

test("a member sees only the deliveries they belong to", async ({
	request,
	people,
}) => {
	const shared = await createDelivery(request, "大家一起的交付");
	const own = await createDelivery(request, "Ana 自己的交付");
	const ben = await people.join(shared, "Ben Okafor");

	const nav = ben.page.getByRole("navigation", { name: "交付" });
	await expect(nav.getByRole("link")).toHaveText([/大家一起的交付/]);

	await ben.page.goto(`/d/${own.id}`);
	await expect(
		ben.page.getByRole("heading", { level: 1, name: "找不到这个交付" }),
	).toBeVisible();
	await expect(roomTitle(ben.page, own.title)).toHaveCount(0);
	expect((await ben.page.request.get(paths.events(own.id))).status()).toBe(404);
	await shot(ben.page, "members-01-not-found");
});

test("only the owner invites people, and only an administrator places agents on the server", async ({
	page,
	request,
	people,
}) => {
	const delivery = await createRoomWithAgent(request, "谁能做什么");
	const ben = await people.join(delivery, "Ben Okafor");

	await expect(ben.page.locator(".room-header .path")).toHaveCount(0);
	await expect(ben.page.getByRole("button", { name: "邀请成员" })).toHaveCount(
		0,
	);
	await ben.page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const benDialog = ben.page.getByRole("dialog", { name: "添加 Agent" });
	const benPlaces = benDialog.getByRole("group", { name: "运行位置" });
	await expect(benPlaces).toContainText("只有管理员能把 Agent 放在服务器上");
	await expect(benPlaces.getByRole("radio")).toHaveCount(0);
	await expect(
		benDialog.getByRole("button", { name: "添加 Agent" }),
	).toBeDisabled();
	await shot(ben.page, "members-02-member-add-agent");
	await benPlaces.getByRole("button", { name: "打开我的机器" }).click();
	await expect(
		ben.page.getByRole("dialog", { name: "我的机器" }),
	).toBeVisible();
	await ben.page.keyboard.press("Escape");
	await expect(ben.page.getByRole("dialog", { name: "我的机器" })).toBeHidden();
	await ben.page.keyboard.press("Escape");
	await expect(benDialog).toBeHidden();

	await ben.page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const benNewDelivery = ben.page.getByRole("dialog", { name: "新建交付" });
	await expect(benNewDelivery.getByLabel("标题")).toBeVisible();
	await expect(benNewDelivery.getByLabel("工作目录")).toHaveCount(0);
	await benNewDelivery.getByLabel("标题").fill("Ben 自己的交付");
	await benNewDelivery.getByRole("button", { name: "创建交付" }).click();
	await expect(
		ben.page.getByRole("heading", { level: 1, name: "Ben 自己的交付" }),
	).toBeVisible();
	await expect(
		ben.page.getByRole("button", { name: "邀请成员" }),
	).toBeVisible();
	await ben.page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	await expect(
		benDialog.getByRole("group", { name: "运行位置" }).getByRole("radio"),
	).toHaveCount(0);
	await ben.page.keyboard.press("Escape");

	await page.goto(`/d/${delivery.id}`);
	await expect(page.locator(".room-header .path")).toHaveAttribute(
		"title",
		delivery.workspaceDir ?? "",
	);
	await expect(page.getByRole("button", { name: "邀请成员" })).toBeVisible();
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const anaDialog = page.getByRole("dialog", { name: "添加 Agent" });
	await expect(anaDialog.getByRole("radio", { name: "服务器" })).toBeChecked();
	await anaDialog.getByLabel("名称").fill("Reviewer");
	await shot(page, "members-03-owner-add-agent");
	await page.keyboard.press("Escape");

	await page.getByRole("button", { name: "成员（3）" }).click();
	const panel = page.getByRole("dialog", { name: "成员" });
	const row = (name: string) =>
		panel.getByRole("listitem").filter({ hasText: name });
	await expect(row(e2e.ana.displayName)).toContainText("所有者");
	await expect(row(e2e.ana.displayName)).toContainText("（你）");
	await expect(row("Ben Okafor")).not.toContainText("所有者");
	await expect(row("Claude")).toContainText("服务器");
	await expect(row("Claude")).toContainText("Haiku 5.5");
	await shot(page, "members-04-panel");
	await page.emulateMedia({ colorScheme: "dark" });
	await shot(page, "members-05-panel-dark");
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
});
