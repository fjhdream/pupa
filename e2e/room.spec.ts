import { expect, test } from "@playwright/test";
import fc from "fast-check";
import { pbtOptions } from "../packages/contract/src/pbt.ts";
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

test("message thumbnails release offscreen images and reopen the original", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "查看图片");
	await page.goto(`/d/${delivery.id}`);
	await page.locator('form.composer input[type="file"]').setInputFiles({
		name: "dot.gif",
		mimeType: "image/gif",
		buffer: Buffer.from(
			"R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
			"base64",
		),
	});
	await expect(page.locator('.thumb[data-status="ready"]')).toBeVisible();
	await send(page, "图片");
	const button = timeline(page).getByRole("button", { name: "dot.gif" });
	const thumbnail = button.getByRole("img");
	await expect(thumbnail).toHaveJSProperty("naturalWidth", 1);
	await send(page, "下一段\n\n".repeat(60));
	await expect(button).not.toBeInViewport();
	await expect(thumbnail).toHaveCount(0);
	await button.scrollIntoViewIfNeeded();
	await expect(thumbnail).toHaveJSProperty("naturalWidth", 1);
	await button.press("Enter");
	const dialog = page.getByRole("dialog", { name: "dot.gif" });
	await expect(dialog.getByRole("img")).toHaveJSProperty("naturalWidth", 1);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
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
	await expect(
		conclusion.getByText(e2e.failureText, { exact: true }),
	).toHaveCount(1);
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

test("archived steps share a page and retry without losing the failure summary", async ({
	page,
	request,
}) => {
	const { id } = await createRoomWithAgent(request, "历史步骤");
	let reads = 0;
	await page.route(`**${paths.stepPage(id)}?after=*`, async (route) => {
		reads++;
		if (reads === 1) await route.fulfill({ status: 503, body: "" });
		else await route.continue();
	});
	await page.goto(`/d/${id}`);
	await send(page, `@claude ${e2e.longStepsTrigger}`);
	const group = runGroup(page);
	await expect(group).toHaveAttribute("data-state", "succeeded");
	const run = runCard(page);
	const toggle = run.getByRole("button", { name: /66 步.*1 步失败/ });
	await toggle.click();
	await expect(run.locator(".step-summary")).toHaveText(e2e.longToolSummary);
	await page.reload();
	await expect(group).toContainText("1 步失败");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	expect(reads).toBe(0);
	await toggle.click();
	const retry = run.getByRole("button", { name: "步骤加载失败，重试" });
	await expect(retry).toHaveCount(2);
	expect(reads).toBe(1);
	await retry.first().click();
	await expect(run.locator(".step").first()).toHaveText(e2e.longNote);
	await expect(
		run.locator('.step[data-state="failed"] .step-summary'),
	).toHaveText(e2e.longToolSummary);
	await expect(run.locator(".step").last()).toHaveText("后续步骤 64");
	await expect(run.locator(".step")).toHaveCount(66);
	expect(reads).toBe(2);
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

test("wheel scrolling stays in the timeline with expanded tool steps", async ({
	page,
	request,
}) => {
	const { id } = await createRoomWithAgent(request, "长讨论里的运行步骤");
	await page.goto(`/d/${id}`);
	await send(page, `@claude ${e2e.deniedTrigger}\n\n${"前文\n\n".repeat(60)}`);
	const run = runCard(page);
	await run.getByRole("button", { name: /1 步失败/ }).click();
	await expect(run.getByText("rm -rf build")).toBeVisible();

	const log = timeline(page);
	function scrollTop() {
		return log.evaluate((el) => el.scrollTop);
	}
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				width: fc.integer({ min: 320, max: 1920 }),
				height: fc.integer({ min: 420, max: 1080 }),
			}),
			fc.integer({ min: -800, max: 800 }).filter((delta) => delta !== 0),
			async (viewport, delta) => {
				await page.setViewportSize(viewport);
				await log.press(delta < 0 ? "End" : "Home");
				await log.hover();
				const start = await scrollTop();
				await page.mouse.wheel(0, delta);
				if (delta < 0) {
					await expect.poll(scrollTop).toBeLessThan(start);
				} else {
					await expect.poll(scrollTop).toBeGreaterThan(start);
				}
				const overflow = await page
					.locator("html")
					.evaluate((el) => el.scrollHeight - el.clientHeight);
				expect(overflow).toBe(0);
			},
		),
		pbtOptions("room/timeline-wheel", {
			runs: 16,
			examples: [
				[{ width: 1276, height: 819 }, -240],
				[{ width: 320, height: 420 }, 240],
			],
		}),
	);
});

test("the timeline follows the latest message when rows grow before a pending scroll", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "跟随最新消息");
	await page.goto(`/d/${id}`);
	const log = timeline(page);
	await expect(log).toBeVisible();
	// Simulate paged content filling in between scrollTop assignment and scroll delivery.
	await page.evaluate(`document.querySelector(".timeline").addEventListener("scroll", () => {
		document.querySelector(".timeline-row:last-child").style.paddingTop = "900px";
	}, { capture: true, once: true })`);
	const result = await request.post(paths.messages(id), {
		data: { body: `${"长段落\n\n".repeat(60)}最后一行` },
	});
	expect(result.status()).toBe(201);
	await expect(log.locator(".timeline-row:last-child")).toHaveCSS(
		"padding-top",
		"900px",
	);
	await expect(log.getByText("最后一行", { exact: true })).toBeInViewport();
});

test("a hidden room resumes from the last applied event and keeps its draft", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "后台同步");
	await page.clock.install();
	await page.goto(`/d/${id}`);
	await send(page, "切换前");
	await expect(timeline(page).getByText("切换前")).toBeVisible();
	await send(page, "长段落\n\n".repeat(60));
	const log = timeline(page);
	await expect(log.getByText("切换前")).not.toBeInViewport();
	await composer(page).fill("还没发送");
	await log.evaluate((el) => {
		(el as { scrollTop: number }).scrollTop = 200;
	});
	await expect(log).toHaveJSProperty("scrollTop", 200);
	const hide = (hidden: boolean) =>
		page.evaluate(`(() => {
 Object.defineProperty(document, "hidden", {configurable:true,value:${hidden}});
 document.dispatchEvent(new Event("visibilitychange"));
 })()`);
	await hide(true);
	await page.clock.fastForward(30_000);
	await expect(log.getByText("切换前")).toHaveCount(1);
	await page.clock.fastForward(31_000);
	await expect(log.getByText("切换前")).toHaveCount(0);
	await expect(log).toHaveJSProperty("scrollTop", 200);
	const posted = await request.post(paths.messages(id), {
		data: { body: "后台收到" },
	});
	expect(posted.status()).toBe(201);
	const resume = page.waitForRequest(
		(req) => new URL(req.url()).pathname === paths.events(id),
	);
	await hide(false);
	expect(
		Number(new URL((await resume).url()).searchParams.get("after")),
	).toBeGreaterThan(0);
	await expect(timeline(page).getByText("后台收到")).toHaveCount(1);
	await expect(timeline(page).getByText("切换前")).toHaveCount(1);
	await expect(composer(page)).toHaveValue("还没发送");
	await expect(log).toHaveJSProperty("scrollTop", 200);
	await page.getByRole("button", { name: "新消息" }).press("Enter");
	await expect(
		log.locator(".timeline-row").filter({ hasText: "后台收到" }),
	).toBeFocused();
	await expect(log.getByText("后台收到")).toBeInViewport();
});

test("recent rooms resume while evicted and expired rooms replay their history", async ({
	page,
	request,
}) => {
	const a = await createDelivery(request, "缓存甲");
	const b = await createDelivery(request, "缓存乙");
	const c = await createDelivery(request, "缓存丙");
	const d = await createDelivery(request, "缓存丁");
	await page.clock.install();
	await page.goto(`/d/${a.id}`);
	await send(page, "第一条");
	await expect(timeline(page).getByText("第一条")).toBeVisible();
	const visit = async ({ id }: typeof a) => {
		const opened = page.waitForRequest(
			(req) => new URL(req.url()).pathname === paths.events(id),
		);
		await page.locator(`a[href="/d/${id}"]`).click();
		const url = new URL((await opened).url());
		await expect(
			timeline(page).getByText(`${e2e.ana.displayName} 创建了交付`),
		).toBeVisible();
		return Number(url.searchParams.get("after"));
	};
	await visit(b);
	await visit(c);
	expect(await visit(a)).toBeGreaterThan(0);
	await visit(b);
	await visit(c);
	await visit(d);
	expect(await visit(a)).toBe(0);
	await expect(timeline(page).getByText("第一条")).toHaveCount(1);
	await page.clock.fastForward(61_000);
	expect(await visit(d)).toBe(0);
});

test("old messages share one page, retry together and stay readable across jumps", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "历史分页");
	for (let i = 0; i < 75; i++) {
		const result = await request.post(paths.messages(id), {
			data: { body: `历史消息 ${i}` },
		});
		expect(result.status()).toBe(201);
	}
	let reads = 0;
	await page.route(`**${paths.messagePage(id)}?after=0`, async (route) => {
		reads++;
		if (reads === 1) await route.fulfill({ status: 503, body: "" });
		else await route.continue();
	});
	await page.goto(`/d/${id}`);
	const log = timeline(page);
	const latest = log.getByText("历史消息 74", { exact: true });
	await expect(latest).toBeInViewport();
	expect(reads).toBe(0);
	await log.press("Home");
	await log.getByRole("button", { name: "消息加载失败，重试" }).first().click();
	await expect(log.getByText("历史消息 0", { exact: true })).toBeInViewport();
	await expect(log.getByText("历史消息 1", { exact: true })).toBeVisible();
	expect(reads).toBe(2);
	await log.press("End");
	await expect(latest).toBeInViewport();
	await send(page, "回到最新");
	await expect(log.getByText("回到最新")).toBeInViewport();
	await log.press("Home");
	await expect(log.getByText("历史消息 0", { exact: true })).toBeInViewport();
	expect(reads).toBe(3);
});

test("a message that nests too deep to lay out shows as written", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "深层嵌套");
	const deep = `${">".repeat(5_000)}最里面一层`;
	const posted = await request.post(paths.messages(id), {
		data: { body: deep },
	});
	expect(posted.status()).toBe(201);
	await page.goto(`/d/${id}`);
	await expect(timeline(page).getByText("最里面一层")).toBeVisible();
	await send(page, "后面的消息照常");
	await expect(timeline(page).getByText("后面的消息照常")).toBeVisible();
});

test("a delayed send response never pulls a reader back to the bottom", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "晚到的回执");
	await page.goto(`/d/${id}`);
	const log = timeline(page);
	const gate = Promise.withResolvers<void>();
	await page.route(`**${paths.messages(id)}`, async (route) => {
		const response = await route.fetch();
		await gate.promise;
		await route.fulfill({ response });
	});
	await composer(page).fill(`${"内容\n\n".repeat(60)}末段`);
	await composer(page).press("Enter");
	await expect(log.getByText("末段")).toBeInViewport();
	await log.press("Home");
	await expect(log).toHaveJSProperty("scrollTop", 0);
	gate.resolve();
	await expect(composer(page)).toHaveValue("");
	await expect(log).toHaveJSProperty("scrollTop", 0);
	await expect(log.getByText("末段")).not.toBeInViewport();
});

test("a late agent reply links to its original group outside the virtual window", async ({
	page,
	request,
}) => {
	const { id } = await createRoomWithAgent(request, "较早的交办");
	await page.addInitScript(`
		window.EventSource = class extends EventSource {
			constructor(...args) {
				super(...args);
				this.addEventListener("message", event => {
					if (!event.isTrusted || JSON.parse(event.data).kind !== "run.finished") return;
					event.stopImmediatePropagation();
					window.finishRun = () => this.dispatchEvent(new MessageEvent("message",{data:event.data}));
				});
			}
		};
	`);
	await page.goto(`/d/${id}`);
	await send(page, "@claude 请审阅");
	await expect(runGroup(page)).toHaveAttribute("data-state", "running");
	for (let i = 0; i < 36; i++) {
		const result = await request.post(paths.messages(id), {
			data: { body: `意见 ${i}` },
		});
		expect(result.status()).toBe(201);
	}
	const log = timeline(page);
	await expect(log.getByText("意见 35")).toBeInViewport();
	await expect(messageFrom(page, "意见 35").locator(".author")).toHaveText(
		e2e.ana.displayName,
	);
	await expect(messageFrom(page, "意见 35").locator("time")).toBeVisible();
	await page.setViewportSize({ width: 320, height: 640 });
	await log.evaluate((el) => {
		el.scrollTop = el.scrollHeight / 2;
	});
	await composer(page).focus();
	await page.waitForFunction("typeof window.finishRun === 'function'");
	const pill = page.getByRole("button", { name: "新消息" });
	await expect(pill).toBeVisible();
	const box = await pill.boundingBox();
	const logBox = await log.boundingBox();
	if (!box || !logBox) throw new Error("missing timeline controls");
	expect(box.height).toBeGreaterThanOrEqual(44);
	expect(box.y).toBeGreaterThanOrEqual(logBox.y + logBox.height);
	await page.evaluate("window.finishRun()");
	const jump = page.getByRole("button", { name: "查看运行结果" });
	await expect(jump).toBeVisible();
	await expect(composer(page)).toBeFocused();
	await jump.press("Enter");
	const reply = messageFrom(page, "共 13 个字节");
	await expect(reply).toBeInViewport();
	await expect(reply).toBeFocused();
	await expect(page.getByRole("button", { name: "新消息" })).toHaveCount(0);
});
