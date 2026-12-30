import type { Page } from "@playwright/test";
import { newId } from "../packages/contract/src/ids.ts";
import {
	MachinePullResponse,
	machinePaths,
} from "../packages/contract/src/machine-api.ts";
import { readyReport } from "../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../packages/contract/src/version.ts";
import { CreatedMachine, paths } from "../packages/contract/src/web-api.ts";
import { openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, inviteLink, test, uniqueEmail } from "./people.ts";
import {
	addAgent,
	createDelivery,
	createRoomWithAgent,
	messageFrom,
	roomTitle,
	send,
	shot,
} from "./room.ts";

const signIn = async (page: Page, email: string) => {
	await page.getByLabel("邮箱").fill(email);
	await page.getByLabel("密码").fill(e2e.password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
	await expect((await openAccountMenu(page)).getByText(email)).toBeVisible();
	await page.keyboard.press("Escape");
};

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
		ben.page.getByRole("heading", { level: 1, name: "找不到交付" }),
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
	await expect(benPlaces).toContainText("无权使用服务器");
	await expect(benPlaces.getByRole("radio")).toHaveCount(0);
	await expect(
		benDialog.getByRole("button", { name: "添加 Agent" }),
	).toBeDisabled();
	await shot(ben.page, "members-02-member-add-agent");
	await benPlaces.getByRole("button", { name: "我的机器" }).click();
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
	await expect(page.locator(".room-header .path")).toHaveCount(0);
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const anaNewDelivery = page.getByRole("dialog", { name: "新建交付" });
	await expect(anaNewDelivery.getByLabel("标题")).toBeVisible();
	await expect(anaNewDelivery.getByLabel("工作目录")).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(anaNewDelivery).toBeHidden();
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
	await expect(panel.getByRole("listitem")).toContainText([
		e2e.ana.displayName,
		"Claude",
		"Ben Okafor",
	]);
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

test("the next person to sign in on the same browser sees none of the first person's deliveries", async ({
	request,
	people,
}) => {
	const anaOnly = await createDelivery(request, "只有 Ana 在的交付");
	const shared = await createDelivery(request, "Ana 和 Ben 的交付");
	const ben = await people.join(shared, "Ben Okafor");
	const secret = "这句话只有 Ana 看得到";

	const page = await people.open();
	await page.goto("/");
	await signIn(page, e2e.ana.email);
	const nav = page.getByRole("navigation", { name: "交付" });
	await nav.getByRole("link", { name: anaOnly.title }).click();
	await send(page, secret);
	await expect(messageFrom(page, secret)).toBeVisible();
	await nav.getByRole("link", { name: shared.title }).click();
	await expect(roomTitle(page, shared.title)).toBeVisible();
	await openAccountMenu(page);
	await page
		.getByRole("region", { name: "当前账号" })
		.getByRole("button", { name: "退出登录" })
		.click();

	await signIn(page, ben.email);
	await expect(nav.getByRole("link")).toHaveText([/Ana 和 Ben 的交付/]);
	await page.goBack();
	await expect(page).toHaveURL(`/d/${anaOnly.id}`);
	const missing = page.getByRole("heading", {
		level: 1,
		name: "找不到交付",
	});
	await expect(missing).toBeVisible();
	await expect(page.locator("body")).not.toContainText(anaOnly.title);
	await expect(page.locator("body")).not.toContainText(secret);

	await page.goto(`/d/${anaOnly.id}`);
	await expect(missing).toBeVisible();
	await expect(page.locator("body")).not.toContainText(anaOnly.title);
	await expect(page.locator("body")).not.toContainText(secret);
});

test("a room left open in one tab stops showing when someone else signs in from another tab", async ({
	request,
	people,
}) => {
	const anaOnly = await createDelivery(request, "留在另一个标签页里的交付");
	const shared = await createDelivery(request, "两个人都在的交付");
	const ben = await people.join(shared, "Ben Okafor");
	const secret = "这句话 Ben 不该看到";

	const first = await people.open();
	await first.goto("/");
	await signIn(first, e2e.ana.email);
	await first.goto(`/d/${anaOnly.id}`);
	await send(first, secret);
	await expect(messageFrom(first, secret)).toBeVisible();

	const second = await first.context().newPage();
	await second.goto("/");
	await openAccountMenu(second);
	await second
		.getByRole("region", { name: "当前账号" })
		.getByRole("button", { name: "退出登录" })
		.click();
	await signIn(second, ben.email);

	await expect(first.locator("body")).not.toContainText(secret);
	await expect(first.locator("body")).not.toContainText(anaOnly.title);
	await expect(first.getByRole("region", { name: "当前账号" })).toContainText(
		"Ben Okafor",
	);
});

test("with an agent on the server, the owner who is not an administrator reads why they cannot invite, and the administrator invites", async ({
	page,
	request,
	people,
}) => {
	const ben = await people.join(
		await createDelivery(request, "Ben 的第一个交付"),
		"Ben Okafor",
	);
	const delivery = await createDelivery(ben.page.request, "Ben 建的交付");
	await page.goto(
		await inviteLink(ben.page.request, delivery.id, e2e.ana.email),
	);
	await page
		.getByRole("region", { name: `加入「${delivery.title}」` })
		.getByRole("button", { name: "加入交付" })
		.click();
	await expect(roomTitle(page, delivery.title)).toBeVisible();
	const pending = await inviteLink(
		ben.page.request,
		delivery.id,
		uniqueEmail("Carol"),
	);
	await ben.page.goto(`/d/${delivery.id}`);
	const benInvites = ben.page.getByRole("button", { name: "邀请成员" });
	const anaInvites = page.getByRole("button", { name: "邀请成员" });
	await expect(benInvites).toBeVisible();
	await expect(anaInvites).toHaveCount(0);

	await addAgent(request, delivery.id);
	await expect(benInvites).toHaveCount(0);
	await expect(anaInvites).toBeVisible();
	await ben.page.getByRole("button", { name: "成员（3）" }).click();
	await expect(ben.page.getByRole("dialog", { name: "成员" })).toContainText(
		"邀请须有服务器 Agent 运行权限，你未用的链接已失效。",
	);
	await shot(ben.page, "members-06-owner-cannot-invite");

	const carol = await people.open();
	await carol.goto(pending);
	await expect(
		carol.getByRole("heading", { level: 1, name: "邀请已过期" }),
	).toBeVisible();
	for (const named of [delivery.title, "Ben Okafor", ben.email]) {
		await expect(carol.locator("body")).not.toContainText(named);
	}

	await anaInvites.click();
	const dialog = page.getByRole("dialog", { name: "邀请加入" });
	await dialog.getByLabel("邮箱").fill(uniqueEmail("Dana"));
	await dialog.getByRole("button", { name: "生成链接" }).click();
	await expect(dialog.getByRole("textbox", { name: "邀请链接" })).toHaveValue(
		/\/invite\/inv_/,
	);
});

test("auto-sync stays quiet until a workspace sync error arrives, then surfaces recovery and clears on success", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "工作区异常恢复");
	const machineRes = await request.post(paths.machines, {
		data: { name: "同步验证机" },
	});
	expect(machineRes.status()).toBe(201);
	const { machine, token } = CreatedMachine.parse(await machineRes.json());
	const connectionId = newId.machineConnection();
	const machineHeaders = {
		[contractHeader]: contractVersion.machine,
		authorization: `Bearer ${token}`,
	};
	const hbRes = await request.post(machinePaths.heartbeat, {
		headers: machineHeaders,
		data: {
			connectionId,
			register: true,
			contractVersion: contractVersion.machine,
			programs: readyReport(),
			runs: [],
		},
	});
	expect(hbRes.status()).toBe(200);

	await addAgent(request, delivery.id, {
		handle: "sync-bot",
		displayName: "Sync Bot",
		host: {
			kind: "machine",
			machineId: machine.id,
			acceptsRoomCommands: true,
		},
	});

	await page.goto(`/d/${delivery.id}`);
	const membersButton = page.getByRole("button", { name: /^成员（2/ });
	await expect(membersButton).toHaveAttribute("aria-label", "成员（2）");
	await expect(membersButton.locator(".member-alert-dot")).toHaveCount(0);

	await membersButton.click();
	const panel = page.getByRole("dialog", { name: "成员" });
	const botRow = panel
		.getByRole("list", { name: "成员" })
		.getByRole("listitem")
		.filter({ hasText: "@sync-bot" });
	await expect(botRow.getByRole("button", { name: "拉取" })).toHaveCount(0);
	await expect(botRow.getByRole("button", { name: "推送" })).toHaveCount(0);
	await expect(botRow).not.toContainText("r0");

	const toggle = botRow.getByRole("button", {
		name: "工作区与同步（Sync Bot）",
	});
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(botRow).toContainText("远程工作桌");
	await expect(botRow).toContainText("自动同步");
	await expect(botRow).toContainText("尚未同步");

	await botRow.getByRole("button", { name: "推送" }).click();
	await expect(botRow.getByRole("status")).toContainText("推送排队中");
	await expect(
		botRow.getByRole("button", { name: "拉取" }),
	).toHaveAccessibleDescription(/覆盖未推送的修改.*outbox/);
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();

	const pullFail = await request.post(machinePaths.pull, {
		headers: machineHeaders,
		data: { connectionId, freeSlots: 0, waitMs: 5_000 },
	});
	expect(pullFail.status()).toBe(200);
	const failedSyncId = MachinePullResponse.parse(await pullFail.json())
		.syncTasks[0]?.syncId;
	expect(failedSyncId).toBeDefined();
	if (failedSyncId === undefined) {
		throw new Error("Expected queued sync task for failure case.");
	}
	const completeFail = await request.post(
		machinePaths.completeWorkspaceSync(failedSyncId),
		{
			headers: machineHeaders,
			data: { ok: false, error: "远端工作桌写入冲突" },
		},
	);
	expect(completeFail.status()).toBe(204);

	await expect(membersButton).toHaveAttribute(
		"aria-label",
		"成员（2，同步异常）",
	);
	await expect(membersButton.locator(".member-alert-dot")).toBeVisible();
	await membersButton.click();
	await expect(panel).toBeVisible();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(botRow).toContainText("同步异常");
	await expect(botRow.getByRole("alert")).toContainText("远端工作桌写入冲突");
	await expect(botRow.locator('button[data-diag-copy="inline"]')).toBeVisible();
	await expect(botRow.getByRole("button", { name: "拉取" })).toBeVisible();
	await expect(botRow.getByRole("button", { name: "推送" })).toBeVisible();

	await botRow.getByRole("button", { name: "推送" }).click();
	await expect(botRow.getByRole("status")).toContainText("推送排队中");
	await expect(botRow.getByRole("alert")).toHaveCount(0);
	const secondFailure = await request.post(machinePaths.pull, {
		headers: machineHeaders,
		data: { connectionId, freeSlots: 0, waitMs: 5000 },
	});
	const secondId = MachinePullResponse.parse(await secondFailure.json())
		.syncTasks[0]?.syncId;
	if (!secondId) throw new Error("expected a retry");
	const repeated = await request.post(
		machinePaths.completeWorkspaceSync(secondId),
		{
			headers: machineHeaders,
			data: { ok: false, error: "远端工作桌写入冲突" },
		},
	);
	expect(repeated.status()).toBe(204);
	await expect(botRow.getByRole("alert")).toContainText("远端工作桌写入冲突");
	await expect(botRow.getByRole("status")).toHaveCount(0);
	await botRow.getByRole("button", { name: "推送" }).click();
	const pullRecover = await request.post(machinePaths.pull, {
		headers: machineHeaders,
		data: { connectionId, freeSlots: 0, waitMs: 5_000 },
	});
	expect(pullRecover.status()).toBe(200);
	const recoverSyncId = MachinePullResponse.parse(await pullRecover.json())
		.syncTasks[0]?.syncId;
	expect(recoverSyncId).toBeDefined();
	if (recoverSyncId === undefined) {
		throw new Error("Expected queued sync task for recovery case.");
	}
	const completeRecover = await request.post(
		machinePaths.completeWorkspaceSync(recoverSyncId),
		{
			headers: machineHeaders,
			data: { ok: true, remoteRevision: 1 },
		},
	);
	expect(completeRecover.status()).toBe(204);

	await expect(botRow.getByRole("alert")).toHaveCount(0);
	await expect(botRow).not.toContainText("同步异常");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(botRow.getByRole("button", { name: "推送" })).toHaveCount(0);
	await expect(membersButton).toHaveAttribute("aria-label", "成员（2）");
	await expect(membersButton.locator(".member-alert-dot")).toHaveCount(0);
});

test("a push goes on, and its result is kept, while the member list is closed", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "收起名册");
	await addAgent(request, delivery.id);
	const release = Promise.withResolvers<void>();
	let pushes = 0;
	await page.route("**/workspaces/*/sync", async (route) => {
		pushes += 1;
		await release.promise;
		await route.abort();
	});
	await page.goto(`/d/${delivery.id}`);
	const members = page.getByRole("button", { name: /^成员（2/ });
	const panel = page.getByRole("dialog", { name: "成员" });
	const toggle = panel.getByRole("button", { name: /^工作区与同步/ });
	const push = panel.getByRole("button", { name: "推送" });
	await members.click();
	await toggle.click();
	await push.click();
	await expect(panel.getByRole("status")).toHaveText("推送中…");

	await members.click();
	await expect(panel).toBeHidden();
	await members.click();
	await toggle.click();
	await expect(panel.getByRole("status")).toHaveText("推送中…");
	await expect(push).toHaveAttribute("aria-disabled", "true");
	await push.click({ force: true });

	await members.click();
	await expect(panel).toBeHidden();
	const failed = page.waitForEvent("requestfailed");
	release.resolve();
	await failed;
	await members.click();
	await expect(panel.getByRole("alert")).toBeVisible();
	await expect(push).toHaveAttribute("aria-disabled", "false");
	expect(pushes).toBe(1);
});
