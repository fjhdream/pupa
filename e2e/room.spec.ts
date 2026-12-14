import { expect, test } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { e2e } from "./contract.ts";
import {
	clickStop,
	composer,
	createDelivery,
	createRoomWithAgent,
	expandRunGroup,
	messageFrom,
	runCard,
	runGroup,
	send,
	timeline,
} from "./room.ts";

test("stopping a running run shows it as stopped", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "停止一个运行");
	await page.goto(`/d/${delivery.id}`);
	await send(page, "@claude 做一件要花点时间的事");

	const run = runCard(page);
	await expect(run).toHaveAttribute("data-state", "running");
	await clickStop(run.getByRole("button", { name: "停止" }));

	const group = runGroup(page);
	await expect(group).toHaveAttribute("data-state", "cancelled");
	await expect(group).toHaveAttribute("data-expanded", "false");
	await expandRunGroup(group);
	await expect(run).toHaveAttribute("data-state", "cancelled");
	await expect(run).toContainText("Claude 已停止");
	await expect(run.getByRole("button", { name: "停止" })).toHaveCount(0);
	await expect(
		timeline(page).locator('article[data-author="agent"]'),
	).toHaveCount(0);
});

test("a reload of the room link shows the same timeline", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "刷新后还在");
	await page.goto(`/d/${delivery.id}`);
	await send(page, "@claude 写个文件");
	const group = runGroup(page);
	await expect(group).toHaveAttribute("data-state", "succeeded");
	await expect(group).toHaveAttribute("data-expanded", "false");
	const before = await timeline(page).textContent();

	await page.reload();

	await expect(page).toHaveURL(`/d/${delivery.id}`);
	await expect(
		page.getByRole("heading", { level: 1, name: "刷新后还在" }),
	).toBeVisible();
	await expect(group).toHaveAttribute("data-state", "succeeded");
	await expect(group).toHaveAttribute("data-expanded", "false");
	expect(await timeline(page).textContent()).toBe(before);
	await expandRunGroup(group);
	await expect(runCard(page)).toHaveAttribute("data-state", "succeeded");
});

test("a runner failure shows its error without a click", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "让运行失败");
	await page.goto(`/d/${delivery.id}`);
	await send(page, `@claude ${e2e.failTrigger} 跑一下构建`);

	const group = runGroup(page);
	await expect(group).toHaveAttribute("data-state", "failed");
	await expect(group).toHaveAttribute("data-expanded", "true");
	const conclusion = timeline(page).locator(".run-conclusion");
	await expect(conclusion).toBeVisible();
	await expect(conclusion).toContainText("Claude 运行失败");
	await expect(conclusion).toContainText(
		"Agent 运行出错，下面是它报告的原因。",
	);
	await expect(conclusion).toContainText(e2e.failureText);
	await page.screenshot({
		path: "e2e/screenshots/scripted-13-runner-failure.png",
		fullPage: true,
	});

	const run = runCard(page);
	await expect(run).toHaveAttribute("data-state", "failed");
	await expect(run.locator(".step")).toHaveCount(0);
	await expect(run).toContainText("Claude 运行失败");
	await expect(run.locator(".run-error")).toHaveCount(0);
	await expect(conclusion).toBeVisible();

	await run.getByRole("button", { name: /^Claude 运行失败/ }).click();
	await expect(run.locator('.step[data-kind="tool"]')).toHaveAttribute(
		"data-state",
		"failed",
	);
	await expect(conclusion).toContainText(e2e.failureText);
});

test("a finished run with a failed step says so without a click", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "有一步被拒绝");
	await page.goto(`/d/${delivery.id}`);
	await send(page, `@claude ${e2e.deniedTrigger} 清理构建目录`);

	const group = runGroup(page);
	await expect(group).toHaveAttribute("data-state", "succeeded");
	await expect(group).toHaveAttribute("data-expanded", "true");
	await expect(group).toContainText("1 步失败");
	await expect(messageFrom(page, e2e.deniedReply)).toBeVisible();
	await expect(runCard(page)).toBeVisible();
	await page.screenshot({
		path: "e2e/screenshots/scripted-12-failed-step.png",
		fullPage: true,
	});

	await expandRunGroup(group);
	const run = runCard(page);
	await expect(run).toHaveAttribute("data-state", "succeeded");
	await expect(run).toContainText("1 步失败");
	await expect(run.locator("article")).toHaveCount(0);
	await expect(messageFrom(page, e2e.deniedReply)).toBeVisible();
});

test("each delivery keeps its own timeline", async ({ page, request }) => {
	const first = await createDelivery(request, "第一个交付");
	const second = await createDelivery(request, "第二个交付");
	await page.goto(`/d/${first.id}`);
	await send(page, "只属于第一个交付的消息");
	await expect(
		timeline(page).getByText("只属于第一个交付的消息"),
	).toBeVisible();

	await page.getByRole("link", { name: /第二个交付/ }).click();
	await expect(page).toHaveURL(`/d/${second.id}`);
	await expect(
		page.getByRole("heading", { level: 1, name: "第二个交付" }),
	).toBeVisible();
	await expect(
		timeline(page).getByText(`${e2e.ana.displayName} 创建了交付`),
	).toBeVisible();
	await expect(timeline(page).getByText("只属于第一个交付的消息")).toHaveCount(
		0,
	);
	await send(page, "只属于第二个交付的消息");
	await expect(
		timeline(page).getByText("只属于第二个交付的消息"),
	).toBeVisible();

	await page.goBack();
	await expect(page).toHaveURL(`/d/${first.id}`);
	await expect(
		timeline(page).getByText("只属于第一个交付的消息"),
	).toBeVisible();
	await expect(timeline(page).getByText("只属于第二个交付的消息")).toHaveCount(
		0,
	);
});

test("the room reconnects after the stream drops and folds without duplicates", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "断线重连");
	await page.goto(`/d/${delivery.id}`);
	await expect(
		timeline(page).getByText(`${e2e.ana.displayName} 创建了交付`),
	).toBeVisible();

	const entry = timeline(page).locator(".join").first();
	const top = (await entry.boundingBox())?.y;
	expect((await request.post(e2e.dropStreamsPath)).status()).toBe(204);
	const banner = page.getByRole("status");
	await expect(banner).toHaveText("连接已断开，正在重新连接…");
	expect((await entry.boundingBox())?.y).toBe(top);

	const posted = await request.post(paths.messages(delivery.id), {
		data: { body: "断线期间发出的消息" },
	});
	expect(posted.status()).toBe(201);

	await expect(banner).toBeHidden({ timeout: 15_000 });
	expect((await entry.boundingBox())?.y).toBe(top);
	await expect(timeline(page).getByText("断线期间发出的消息")).toHaveCount(1);
	await expect(
		timeline(page).getByText(`${e2e.ana.displayName} 创建了交付`),
	).toHaveCount(1);
});

test("dialogs explain what went wrong next to the field", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "对话框里的错误");
	await page.goto(`/d/${delivery.id}`);

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent.getByLabel("提及名")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	await expect(addAgent).toContainText("@claude 已经被这个交付的成员占用了");
	await addAgent.getByLabel("提及名").fill("BAD HANDLE");
	await expect(addAgent.getByLabel("提及名")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	await expect(addAgent).toContainText("提及名以小写字母或数字开头");
	await addAgent.getByLabel("提及名").fill("claude-2");
	await expect(addAgent.getByLabel("提及名")).toHaveAttribute(
		"aria-invalid",
		"false",
	);
	await page.keyboard.press("Escape");
	await expect(addAgent).toBeHidden();
});

test("at a narrow width the closed delivery list is out of sight and out of the keyboard's reach", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "窄屏下的列表");
	await page.setViewportSize({ width: 600, height: 820 });
	await page.goto(`/d/${delivery.id}`);
	const toggle = page.getByRole("button", { name: "打开交付列表" });
	const list = page.locator(".sidebar");
	await expect(toggle).toBeVisible();
	await expect(list).toBeHidden();

	await toggle.focus();
	await page.keyboard.press("Shift+Tab");
	expect(
		await page.evaluate(`document.activeElement.closest(".sidebar") === null`),
	).toBe(true);

	await toggle.click();
	await expect(list).toBeVisible();
	await expect(list.getByRole("link", { name: /窄屏下的列表/ })).toBeVisible();
	await page.mouse.click(590, 400);
	await expect(list).toBeHidden();
});

test("creating a delivery takes only title and optional brief, with no working directory field", async ({
	page,
}) => {
	await page.goto("/");
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const newDelivery = page.getByRole("dialog", { name: "新建交付" });
	await expect(newDelivery.getByLabel("标题")).toBeVisible();
	await expect(newDelivery.getByLabel("交付说明")).toBeVisible();
	await expect(newDelivery.getByLabel("工作目录")).toHaveCount(0);

	await newDelivery.getByLabel("标题").fill("无需目录的交付");
	await newDelivery.getByLabel("交付说明").fill("只需要标题和说明就能开工。");
	await expect(
		newDelivery.getByText("无需目录的交付。只需要标题和说明就能开工。"),
	).toBeVisible();
	await newDelivery.getByRole("button", { name: "创建交付" }).click();
	await expect(newDelivery).toBeHidden();

	await expect(
		page.getByRole("heading", { level: 1, name: "无需目录的交付" }),
	).toBeVisible();
	await expect(page.locator(".room-header .path")).toHaveCount(0);
	await expect(page.getByRole("region", { name: "房间产物" })).toBeVisible();
});

test("an unsent draft comes back after a reload and leaves after it is sent", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "草稿还在");
	await page.goto(`/d/${delivery.id}`);
	const field = composer(page);
	await field.fill("还没发出去");
	await page.reload();
	await expect(composer(page)).toHaveValue("还没发出去");

	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");
	await expect(timeline(page).getByText("还没发出去")).toBeVisible();
	await page.reload();
	await expect(composer(page)).toHaveValue("");
});

test("the room says the network is down, then drops that when it returns", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "网络断了");
	await page.goto(`/d/${delivery.id}`);
	await expect(composer(page)).toBeVisible();
	try {
		await page.context().setOffline(true);
		await page.evaluate(`window.dispatchEvent(new Event("offline"))`);
		await expect(page.locator(".banner")).toHaveText(
			"网络已断开，发送会失败。",
		);
		await page.context().setOffline(false);
		await expect(page.getByText("网络已断开，发送会失败。")).toHaveCount(0);
	} finally {
		await page.context().setOffline(false);
	}
});

test.describe("with motion on", () => {
	test.use({ reducedMotion: "no-preference" });

	test("the delivery list cannot take keyboard focus while it slides shut", async ({
		page,
		request,
	}) => {
		const delivery = await createDelivery(request, "滑出去的列表");
		await page.setViewportSize({ width: 600, height: 820 });
		await page.goto(`/d/${delivery.id}`);
		const toggle = page.getByRole("button", { name: "打开交付列表" });
		const list = page.locator(".sidebar");

		await toggle.click();
		await expect(list).toHaveCSS("transform", "none");
		await list.getByRole("link", { name: /滑出去的列表/ }).focus();
		await page.mouse.click(590, 400);
		expect(
			await page.evaluate(`(() => {
				const stillSliding = getComputedStyle(document.querySelector(".sidebar")).visibility === "visible";
				document.querySelector(".nav-toggle").focus();
				return stillSliding;
			})()`),
		).toBe(true);
		await page.keyboard.press("Shift+Tab");
		expect(
			await page.evaluate(
				`document.activeElement.closest(".sidebar") === null`,
			),
		).toBe(true);
		await expect(list).toBeHidden();
	});
});
